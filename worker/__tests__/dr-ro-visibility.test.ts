import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { main, isPermissionDeniedError, sanitizeErrorMessage } from '../../scripts/dr/test-ro-visibility';
import { Client } from 'pg';

vi.mock('pg', () => {
  const mClient = {
    connect: vi.fn(),
    query: vi.fn(),
    end: vi.fn(),
  };
  return { Client: vi.fn(() => mClient) };
});

describe('test-ro-visibility helper functions', () => {
  it('isPermissionDeniedError recognizes code 42501 and permission denied message', () => {
    expect(isPermissionDeniedError({ code: '42501', message: 'error' })).toBe(true);
    expect(isPermissionDeniedError({ message: 'permission denied for table pastes' })).toBe(true);
    expect(isPermissionDeniedError({ message: 'PERMISSION DENIED' })).toBe(true);
    expect(isPermissionDeniedError({ code: '42P01', message: 'relation "pastes" does not exist' })).toBe(false);
    expect(isPermissionDeniedError({ message: 'connection timeout' })).toBe(false);
    expect(isPermissionDeniedError(null)).toBe(false);
  });

  it('sanitizeErrorMessage redacts connection URLs and passwords', () => {
    const raw = 'Failed to connect to postgresql://txtli_read_only:secretpass123@db.host.co:5432/postgres with password=secret123';
    const sanitized = sanitizeErrorMessage(raw);
    expect(sanitized).not.toContain('secretpass123');
    expect(sanitized).not.toContain('secret123');
    expect(sanitized).toContain('<REDACTED>');
  });
});

describe('test-ro-visibility script', () => {
  let mClient: any;
  let originalEnv: NodeJS.ProcessEnv;
  let exitMock: MockInstance<typeof process.exit>;
  let consoleErrorMock: ReturnType<typeof vi.spyOn>;
  let consoleLogMock: ReturnType<typeof vi.spyOn>;
  let consoleWarnMock: ReturnType<typeof vi.spyOn>;

  const defaultMockQuery = (query: string) => {
    if (query.includes('current_user')) return Promise.resolve({ rows: [{ current_user: 'txtli_read_only' }] });
    if (query.includes('pg_roles')) return Promise.resolve({ rows: [{ rolsuper: false, rolbypassrls: false }] });
    if (query.includes('count(*) FROM pastes_metadata_vw')) return Promise.resolve({ rows: [{ count: '5' }] });
    if (query.includes('count(*) FROM system_state')) return Promise.resolve({ rows: [{ count: '1' }] });
    if (query.includes('count(*) FROM sync_tombstones')) return Promise.resolve({ rows: [{ count: '10' }] });
    if (query.includes('SELECT id, version, views_remaining')) {
      return Promise.resolve({
        rows: [{ id: 'test1', version: 1, views_remaining: 5, expires_at: 1000, has_password: false }],
        fields: [{ name: 'id' }, { name: 'version' }, { name: 'views_remaining' }, { name: 'expires_at' }, { name: 'has_password' }]
      });
    }
    if (query.includes('FROM sync_tombstones LIMIT 1')) {
      return Promise.resolve({
        rows: [{ id: 'tomb1', version: 1 }],
        fields: [{ name: 'id' }, { name: 'version' }]
      });
    }
    if (query.includes('FROM system_state LIMIT 1')) {
      return Promise.resolve({
        rows: [{ id: 'state1', epoch: 1, primary_db: 'D1', status: 'STANDBY' }],
        fields: [{ name: 'id' }, { name: 'epoch' }, { name: 'primary_db' }, { name: 'status' }]
      });
    }
    if (query.includes('FROM pastes')) {
      return Promise.reject(new Error('permission denied for table pastes'));
    }
    return Promise.resolve({ rows: [] });
  };

  beforeEach(() => {
    originalEnv = { ...process.env };
    mClient = new Client();
    mClient.connect.mockReset();
    mClient.query.mockReset();
    mClient.end.mockReset();

    exitMock = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    consoleErrorMock = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleLogMock = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleWarnMock = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it('fails if PG_RO_URL is missing', async () => {
    delete process.env.PG_RO_URL;
    
    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('PG_RO_URL environment variable is missing'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if PG_RO_URL is not a valid URL', async () => {
    process.env.PG_RO_URL = 'invalid-not-a-url';
    
    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('must be a valid PostgreSQL connection URL'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if PG_RO_URL matches DATABASE_URL (no reuse of write connection)', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/postgres';
    process.env.DATABASE_URL = 'postgresql://txtli_read_only:pass@host:5432/postgres';
    
    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('PG_RO_URL matches DATABASE_URL'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if PG_RO_URL matches HYPERDRIVE_URL (no reuse of hyperdrive connection)', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/postgres';
    process.env.HYPERDRIVE_URL = 'postgresql://txtli_read_only:pass@host:5432/postgres';
    
    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('PG_RO_URL matches HYPERDRIVE_URL'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if connection string authenticates as postgres instead of txtli_read_only', async () => {
    process.env.PG_RO_URL = 'postgresql://postgres:password@host:5432/db';
    
    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("authenticates as 'postgres' instead of 'txtli_read_only'"));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if authenticated role is not txtli_read_only', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    mClient.query.mockResolvedValueOnce({ rows: [{ current_user: 'some_other_role' }] });
    
    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('but expected \'txtli_read_only\''));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if role has superuser or BYPASSRLS', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('current_user')) return Promise.resolve({ rows: [{ current_user: 'txtli_read_only' }] });
      if (query.includes('pg_roles')) return Promise.resolve({ rows: [{ rolsuper: false, rolbypassrls: true }] });
      return Promise.resolve({ rows: [] });
    });

    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('critical security violation'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if metadata view schema is missing expected columns', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('current_user')) return Promise.resolve({ rows: [{ current_user: 'txtli_read_only' }] });
      if (query.includes('pg_roles')) return Promise.resolve({ rows: [{ rolsuper: false, rolbypassrls: false }] });
      if (query.includes('count(*) FROM pastes_metadata_vw')) return Promise.resolve({ rows: [{ count: '0' }] });
      if (query.includes('count(*) FROM system_state')) return Promise.resolve({ rows: [{ count: '1' }] });
      if (query.includes('count(*) FROM sync_tombstones')) return Promise.resolve({ rows: [{ count: '10' }] });
      if (query.includes('SELECT id, version, views_remaining')) {
        // Missing 'has_password'
        return Promise.resolve({
          rows: [],
          fields: [{ name: 'id' }, { name: 'version' }, { name: 'views_remaining' }, { name: 'expires_at' }]
        });
      }
      return Promise.resolve({ rows: [] });
    });

    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('Metadata view schema mismatch'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if sync_tombstones schema is missing required columns', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('current_user')) return Promise.resolve({ rows: [{ current_user: 'txtli_read_only' }] });
      if (query.includes('pg_roles')) return Promise.resolve({ rows: [{ rolsuper: false, rolbypassrls: false }] });
      if (query.includes('count(*) FROM pastes_metadata_vw')) return Promise.resolve({ rows: [{ count: '0' }] });
      if (query.includes('count(*) FROM system_state')) return Promise.resolve({ rows: [{ count: '1' }] });
      if (query.includes('count(*) FROM sync_tombstones')) return Promise.resolve({ rows: [{ count: '10' }] });
      if (query.includes('SELECT id, version, views_remaining')) {
        return Promise.resolve({
          rows: [],
          fields: [{ name: 'id' }, { name: 'version' }, { name: 'views_remaining' }, { name: 'expires_at' }, { name: 'has_password' }]
        });
      }
      if (query.includes('FROM sync_tombstones LIMIT 1')) {
        return Promise.resolve({
          rows: [],
          fields: [{ name: 'id' }] // missing 'version'
        });
      }
      return Promise.resolve({ rows: [] });
    });

    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('sync_tombstones schema mismatch'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('handles empty database (0 rows) gracefully while verifying schema and negative access', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('count(*) FROM pastes_metadata_vw')) return Promise.resolve({ rows: [{ count: '0' }] });
      return defaultMockQuery(query);
    });

    await main();
    expect(consoleWarnMock).toHaveBeenCalledWith(expect.stringContaining('NOTICE: `pastes_metadata_vw` contains 0 rows (empty database)'));
    expect(exitMock).not.toHaveBeenCalled();
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('All security assertions PASSED.'));
  });

  it('succeeds for correct identity, counts, valid schemas, and denied sensitive access', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    mClient.query.mockImplementation(defaultMockQuery);

    await main();
    expect(exitMock).not.toHaveBeenCalled();
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Verified SELECT on all 5 metadata fields'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Verified synchronization table access'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Direct table SELECT access on `pastes` was correctly denied'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Direct access to `content` was correctly denied'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Direct access to `password_hash` was correctly denied'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Direct access to `password_salt` was correctly denied'));
    expect(mClient.end).toHaveBeenCalled();
  });

  it('fails if direct table query on pastes unexpectedly succeeds', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('SELECT id FROM pastes')) {
        return Promise.resolve({ rows: [{ id: 'paste_1' }] });
      }
      return defaultMockQuery(query);
    });

    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('FATAL EXPOSURE: The read-only role successfully queried `pastes` directly'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if sensitive column query unexpectedly succeeds', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('SELECT id FROM pastes')) {
        return Promise.reject(new Error('permission denied for table pastes'));
      }
      if (query.includes('SELECT content')) {
        return Promise.resolve({ rows: [{ content: 'secret payload' }] });
      }
      return defaultMockQuery(query);
    });

    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('FATAL EXPOSURE'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails on unexpected database errors during negative testing and redacts error output', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('SELECT id FROM pastes')) {
        return Promise.reject(new Error('relation "pastes" does not exist at postgresql://txtli_read_only:secret123@host:5432/db'));
      }
      return defaultMockQuery(query);
    });

    await main();
    const hasUnexpectedError = consoleErrorMock.mock.calls.some(call => 
      typeof call[0] === 'string' && call[0].includes('UNEXPECTED ERROR during negative testing')
    );
    expect(hasUnexpectedError).toBe(true);
    // Verify password/secret was redacted
    const errorStr = consoleErrorMock.mock.calls.map(c => c.join(' ')).join(' ');
    expect(errorStr).not.toContain('secret123');
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if system_state schema is missing required columns', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('FROM system_state LIMIT 1')) {
        return Promise.resolve({
          rows: [],
          fields: [{ name: 'id' }, { name: 'epoch' }] // missing primary_db and status
        });
      }
      return defaultMockQuery(query);
    });

    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('system_state schema mismatch'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if password_hash query unexpectedly succeeds', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('SELECT id FROM pastes')) {
        return Promise.reject(new Error('permission denied for table pastes'));
      }
      if (query.includes('SELECT content FROM pastes')) {
        return Promise.reject(new Error('permission denied for column content'));
      }
      if (query.includes('SELECT password_hash FROM pastes')) {
        return Promise.resolve({ rows: [{ password_hash: 'leaked_hash_data' }] });
      }
      return defaultMockQuery(query);
    });

    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('FATAL EXPOSURE: The read-only role successfully queried `password_hash`'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('fails if password_salt query unexpectedly succeeds', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('SELECT id FROM pastes')) {
        return Promise.reject(new Error('permission denied for table pastes'));
      }
      if (query.includes('SELECT content FROM pastes')) {
        return Promise.reject(new Error('permission denied for column content'));
      }
      if (query.includes('SELECT password_hash FROM pastes')) {
        return Promise.reject(new Error('permission denied for column password_hash'));
      }
      if (query.includes('SELECT password_salt FROM pastes')) {
        return Promise.resolve({ rows: [{ password_salt: 'leaked_salt_data' }] });
      }
      return defaultMockQuery(query);
    });

    await main();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining('FATAL EXPOSURE: The read-only role successfully queried `password_salt`'));
    expect(exitMock).toHaveBeenCalledWith(1);
  });

  it('succeeds when negative tests fail with PostgreSQL error code 42501 (ERRCODE_INSUFFICIENT_PRIVILEGE)', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@host:5432/db';
    
    mClient.query.mockImplementation((query: string) => {
      if (!query.includes('pastes_metadata_vw') && query.includes('FROM pastes')) {
        const err: any = new Error('insufficient privilege');
        err.code = '42501';
        return Promise.reject(err);
      }
      return defaultMockQuery(query);
    });

    await main();
    expect(exitMock).not.toHaveBeenCalled();
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Direct table SELECT access on `pastes` was correctly denied'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Direct access to `content` was correctly denied'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Direct access to `password_hash` was correctly denied'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Direct access to `password_salt` was correctly denied'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('All security assertions PASSED.'));
  });

  it('verifies simulated production environment where txtli_read_only has metadata access but zero sensitive exposure', async () => {
    process.env.PG_RO_URL = 'postgresql://txtli_read_only:pass@db.prod.supabase.co:5432/postgres';
    
    mClient.query.mockImplementation((query: string) => {
      if (query.includes('current_user')) return Promise.resolve({ rows: [{ current_user: 'txtli_read_only' }] });
      if (query.includes('pg_roles')) return Promise.resolve({ rows: [{ rolsuper: false, rolbypassrls: false }] });
      if (query.includes('count(*) FROM pastes_metadata_vw')) return Promise.resolve({ rows: [{ count: '42' }] });
      if (query.includes('count(*) FROM system_state')) return Promise.resolve({ rows: [{ count: '1' }] });
      if (query.includes('count(*) FROM sync_tombstones')) return Promise.resolve({ rows: [{ count: '0' }] });
      if (query.includes('SELECT id, version, views_remaining, expires_at, has_password FROM pastes_metadata_vw')) {
        return Promise.resolve({
          rows: [{ id: 'p1', version: 1, views_remaining: 3, expires_at: 1735689600, has_password: true }],
          fields: [{ name: 'id' }, { name: 'version' }, { name: 'views_remaining' }, { name: 'expires_at' }, { name: 'has_password' }]
        });
      }
      if (query.includes('FROM sync_tombstones LIMIT 1')) {
        return Promise.resolve({ rows: [], fields: [{ name: 'id' }, { name: 'version' }] });
      }
      if (query.includes('FROM system_state LIMIT 1')) {
        return Promise.resolve({
          rows: [{ id: 'state1', epoch: 1, primary_db: 'D1', status: 'STANDBY' }],
          fields: [{ name: 'id' }, { name: 'epoch' }, { name: 'primary_db' }, { name: 'status' }]
        });
      }
      if (query.includes('FROM pastes')) {
        const err: any = new Error('permission denied for table pastes');
        err.code = '42501';
        return Promise.reject(err);
      }
      return Promise.resolve({ rows: [] });
    });

    await main();
    expect(exitMock).not.toHaveBeenCalled();
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('Identity verified: txtli_read_only (Superuser: false, BYPASSRLS: false)'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Verified SELECT on all 5 metadata fields'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('SUCCESS: Direct table SELECT access on `pastes` was correctly denied'));
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining('All security assertions PASSED.'));
  });
});

