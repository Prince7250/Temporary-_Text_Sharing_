import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createPaste, getPaste, unlockPaste, cleanupExpired } from '../services/paste-service';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';

function createMockDB() {
  const storage = new Map<string, { id: string; content: string; created_at: number; expires_at: number | null; password_hash: string | null; password_salt: string | null; max_views: number | null; views_remaining: number | null; }>();

  const mockDB = {
    batch: vi.fn(async (statements: any[]) => {
      const results = [];
      for (const stmt of statements) {
        if (stmt.sql && (stmt.sql.includes('INSERT INTO sync_tombstones') || stmt.sql.includes('sync_outbox'))) {
          results.push({ meta: { changes: 1 }, results: [] });
          continue;
        }
        if (stmt.sql && (stmt.sql.includes('INSERT') || stmt.sql.includes('UPDATE') || stmt.sql.includes('DELETE')) && !stmt.sql.includes('RETURNING')) results.push(await stmt.run()); else if (stmt.all) results.push(await stmt.all());
        else if (stmt.run) results.push(await stmt.run());
        else results.push(null);
      }
      return results;
    }),
    prepare: vi.fn((sql: string) => {
      return {
        first: async () => { if (sql.includes('FROM system_state')) return { epoch: 1, status: 'PRIMARY', primary_db: 'D1' }; return null; }, bind: (...args: unknown[]) => ({
          sql,
          first: async <T>(): Promise<T | null> => {
            if (sql.includes('FROM system_state')) {
              return { epoch: 1, status: 'PRIMARY', primary_db: 'D1' } as unknown as T;
            }
            if (sql.includes('FROM pastes WHERE id = ?')) {
              const id = args[0] as string;
              const row = storage.get(id);
              return (row || null) as T | null;
            }
            return null;
          },
          all: async <T>(): Promise<{ results: T[] }> => {
            if (sql.includes('SELECT id FROM pastes WHERE expires_at IS NOT NULL')) {
              const now = args[0] as number;
              const deleted: any[] = [];
              for (const [key, val] of storage.entries()) {
                if (val.expires_at !== null && val.expires_at < now) {
                  
                  deleted.push({ id: key });
                }
              }
              return { results: deleted as unknown as T[] };
            }

            if (sql.includes('DELETE FROM pastes') && sql.includes('WHERE id IN (')) {
              for (const id of args) {
                if (typeof id === 'string') storage.delete(id);
              }
              return { results: args.filter(a => typeof a === 'string').map(id => ({ id })) as unknown as T[] };
            }

            if ((sql.includes('UPDATE pastes') || sql.includes('DELETE FROM pastes')) && sql.includes('RETURNING')) {
              const id = args[0] as string;
              const now = args[1] as number;
              const row = storage.get(id);
              if (!row) return { results: [] };
              if (row.password_hash !== null && sql.includes('password_hash IS NULL')) return { results: [] };
              if (row.expires_at !== null && now >= row.expires_at) return { results: [] };
              if (row.views_remaining !== null && row.views_remaining <= 0) return { results: [] };
              
              if (row.views_remaining !== null) {
                row.views_remaining -= 1;
              }
              if (sql.includes('DELETE FROM pastes') && sql.includes('views_remaining = 1')) {
                storage.delete(id);
              }
              return { results: [row as unknown as T] };
            }
            return { results: [] };
          },
          run: async () => {
            if (sql.includes('INSERT') && !sql.includes('INSERT INTO sync_outbox') && !sql.includes('INSERT INTO sync_tombstones')) {
              const [id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining] = args as [string, string, number, number | null, string | null, string | null, number | null, number | null];
              if (storage.has(id)) {
                return { meta: { changes: 0 } };
              }
              storage.set(id, { id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining });
              return { meta: { changes: 1 } };
            }
            if (sql.includes('DELETE FROM pastes WHERE id = ?')) {
              const id = args[0] as string;
              const has = storage.has(id);
              storage.delete(id);
              return { meta: { changes: has ? 1 : 0 } };
            }
            return { meta: { changes: 0 } };
          },
        }),
      };
    }),
    _storage: storage,
  };

  return mockDB as unknown as D1Database & { _storage: typeof storage };
}

describe('createPaste', () => {
  let db: ReturnType<typeof createMockDB>;
  let env: import('../types').Env;

  beforeEach(() => {
    db = createMockDB();
    env = { DB: db, APP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' } as unknown as import('../types').Env;
  });

  it('creates a paste with expiration', async () => {
    const result = await createPaste(env, 'Hello world', '1d');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    expect((result as any).id).toHaveLength(8);
    expect((result as any).expiresAt).not.toBeNull();
    expect(new Date((result as any).expiresAt!).getTime()).toBeGreaterThan(Date.now());
  });

  it('creates a paste with never expiration', async () => {
    const result = await createPaste(env, 'Hello world', 'never');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    expect((result as any).id).toHaveLength(8);
    expect((result as any).expiresAt).toBeNull();
  });

  it('stores HTML content as plain text', async () => {
    const htmlContent = '<script>alert("XSS")</script>';
    const result = await createPaste(env, htmlContent, '1h');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    expect((result as any).id).toHaveLength(8);

    // Verify the stored content is exactly the HTML string
    const stored = db._storage.get((result as any).id);
    expect(stored?.content).toBe(htmlContent);
  });

  it('retries on ID collision and succeeds', async () => {
    // Manually insert an item into the DB to create a collision
    // Since we don't know what ID will be generated, we will temporarily mock generateId
    // to return a known ID, and then a second known ID.
    // However, vitest vi.mock is hoisted, so doing it inline is tricky.
    // Instead, let's just create a custom mock DB that rejects the first INSERT.
    let insertCount = 0;
    const collisionDB = {
        batch: vi.fn(async (statements: any[]) => { insertCount++; if (insertCount === 1) return [{ meta: { changes: 0 } }, { meta: { changes: 0 } }]; return [{ meta: { changes: 1 } }, { meta: { changes: 1 } }]; }),
      prepare: vi.fn((sql: string) => ({
        first: async () => ({ epoch: 1, status: 'PRIMARY', primary_db: 'D1' }),
        bind: (...args: unknown[]) => ({
          first: async () => null,
          run: async () => {
            if (sql.includes('INSERT') && !sql.includes('INSERT INTO sync_outbox') && !sql.includes('INSERT INTO sync_tombstones')) {
              insertCount++;
              if (insertCount === 1) {
                return { meta: { changes: 0 } }; // Simulate collision on first try
              }
              return { meta: { changes: 1 } }; // Succeed on second try
            }
            return { meta: { changes: 0 } };
          }
        })
      }))
    } as unknown as D1Database;

    const result = await createPaste({ DB: collisionDB } as any, 'Retry content', '1d');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    expect((result as any).id).toHaveLength(8);
    expect(insertCount).toBe(2);
  });
});

describe('getPaste', () => {
  let db: ReturnType<typeof createMockDB>;
  let env: import('../types').Env;

  beforeEach(() => {
    db = createMockDB();
    env = { DB: db, APP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' } as unknown as import('../types').Env;
  });

  it('retrieves an existing paste', async () => {
    const created = await createPaste(env, 'Test content', '1d');
    if ('error' in created) throw new Error("Creation failed: " + created.error);
    const result = await getPaste(env, created.id);

    expect('paste' in result).toBe(true);
    if ('paste' in result) {
      expect((result as any).paste.content).toBe('Test content');
      expect((result as any).paste.id).toBe(created.id);
    }
  });

  it('returns 404 for missing paste', async () => {
    const result = await getPaste(env, 'nonExist');
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect((result as any).status).toBe(404);
    }
  });

  it('returns 410 for expired paste', async () => {
    // Create a paste that expires in -1 seconds (already expired)
    const now = Math.floor(Date.now() / 1000);
    db._storage.set('expired1', {
      id: 'expired1',
      content: 'Expired content',
      created_at: now - 100,
      expires_at: now - 1,
      password_hash: null,
      password_salt: null,
      max_views: null,
      views_remaining: null,
    });

    const result = await getPaste(env, 'expired1');
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect((result as any).status).toBe(410);
    }
  });

  it('does NOT return content for expired paste', async () => {
    const now = Math.floor(Date.now() / 1000);
    db._storage.set('expired2', {
      id: 'expired2',
      content: 'Secret expired content',
      created_at: now - 100,
      expires_at: now - 1,
      password_hash: null,
      password_salt: null,
      max_views: null,
      views_remaining: null,
    });

    const result = await getPaste(env, 'expired2');
    expect('error' in result).toBe(true);
    if ('paste' in result) {
      // This should never happen
      throw new Error('Expired paste should not return content');
    }
  });

  it('returns content for never-expiring paste', async () => {
    const result = await createPaste(env, 'Forever content', 'never');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    const fetched = await getPaste(env, (result as any).id);

    expect('paste' in fetched).toBe(true);
    if ('paste' in fetched) {
      expect(fetched.paste.content).toBe('Forever content');
      expect(fetched.paste.expiresAt).toBeNull();
    }
  });
});

describe('cleanupExpired', () => {
  let db: ReturnType<typeof createMockDB>;
  let env: import('../types').Env;

  beforeEach(() => {
    db = createMockDB();
    env = { DB: db, APP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' } as unknown as import('../types').Env;
  });

  it('deletes expired pastes', async () => {
    const now = Math.floor(Date.now() / 1000);
    db._storage.set('old1', { id: 'old1', content: 'old', created_at: now - 200, expires_at: now - 100, password_hash: null, password_salt: null, max_views: null, views_remaining: null });
    db._storage.set('old2', { id: 'old2', content: 'old', created_at: now - 200, expires_at: now - 50, password_hash: null, password_salt: null, max_views: null, views_remaining: null });
    db._storage.set('active', { id: 'active', content: 'active', created_at: now, expires_at: now + 3600, password_hash: null, password_salt: null, max_views: null, views_remaining: null });
    db._storage.set('never', { id: 'never', content: 'never', created_at: now, expires_at: null, password_hash: null, password_salt: null, max_views: null, views_remaining: null });

    const deleted = await cleanupExpired(env);
    expect(deleted).toBe(2);
    expect(db._storage.has('active')).toBe(true);
    expect(db._storage.has('never')).toBe(true);
  });

  it('does not delete non-expired pastes', async () => {
    const now = Math.floor(Date.now() / 1000);
    db._storage.set('future', { id: 'future', content: 'future', created_at: now, expires_at: now + 99999, password_hash: null, password_salt: null, max_views: null, views_remaining: null });

    const deleted = await cleanupExpired(env);
    expect(deleted).toBe(0);
    expect(db._storage.has('future')).toBe(true);
  });

  it('reports an authority skip without deleting anything or changing the zero return', async () => {
    const authority = vi.spyOn(D1Adapter.prototype, 'getAuthorityState')
      .mockResolvedValue({ id: 1, epoch: 5, primary_db: 'D1', status: 'STANDBY', updated_at: 0 });
    const report = vi.fn();
    try {
      expect(await cleanupExpired(env, report)).toBe(0);
      expect(report).toHaveBeenCalledWith('skipped', 'paste_authority_skip');
      expect(db.batch).not.toHaveBeenCalled();
      await expect(cleanupExpired(env, () => { throw new Error('PRIVATE_SECRET'); })).resolves.toBe(0);
    } finally {
      authority.mockRestore();
    }
  });

  it('reports a failed Queue notification after deletion without leaking fixture data', async () => {
    const now = Math.floor(Date.now() / 1000);
    db._storage.set('PRIVATE_PASTE_ID', { id: 'PRIVATE_PASTE_ID', content: 'PRIVATE_CONTENT',
      created_at: now - 200, expires_at: now - 100, password_hash: null, password_salt: null,
      max_views: null, views_remaining: null });
    const send = vi.fn().mockRejectedValue(new Error('PRIVATE_SECRET'));
    env.DB_SYNC_QUEUE = { send } as any;
    const report = vi.fn();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cleanupExpired(env, report)).toBe(1);
      expect(db._storage.has('PRIVATE_PASTE_ID')).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith('partial_failure', 'queue_publish_error');
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('PRIVATE_PASTE_ID');
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('PRIVATE_SECRET');
    } finally {
      errorLog.mockRestore();
    }
  });
});

describe('password protection', () => {
  let db: ReturnType<typeof createMockDB>;
  let env: import('../types').Env;

  beforeEach(() => {
    db = createMockDB();
    env = { DB: db, APP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' } as unknown as import('../types').Env;
  });

  it('creates protected paste and gets 401 without returning content', async () => {
    const result = await createPaste(env, 'Secret', '1d', 'password123');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    
    // getPaste should return 401
    const getRes = await getPaste(env, (result as any).id);
    expect('error' in getRes).toBe(true);
    if ('error' in getRes) {
      expect(getRes.status).toBe(401);
      expect(getRes.error).toBe('PASSWORD_REQUIRED');
    }
  });

  it('unlocks protected paste with correct password', async () => {
    const result = await createPaste(env, 'Secret Content', '1d', 'password123');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    
    const unlockRes = await unlockPaste(env, (result as any).id, 'password123');
    expect('paste' in unlockRes).toBe(true);
    if ('paste' in unlockRes) {
      expect(unlockRes.paste.content).toBe('Secret Content');
    }
  });

  it('fails to unlock with incorrect password', async () => {
    const result = await createPaste(env, 'Secret Content', '1d', 'password123');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    
    const unlockRes = await unlockPaste(env, (result as any).id, 'wrongpassword');
    expect('error' in unlockRes).toBe(true);
    if ('error' in unlockRes) {
      expect(unlockRes.status).toBe(401);
    }
  });

  it('fails to unlock if not password protected', async () => {
    const result = await createPaste(env, 'Public Content', '1d');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    
    const unlockRes = await unlockPaste(env, (result as any).id, 'password123');
    expect('error' in unlockRes).toBe(true);
    if ('error' in unlockRes) {
      expect(unlockRes.status).toBe(400);
    }
  });

  it('fails to unlock if expired', async () => {
    const result = await createPaste(env, 'Secret Content', '1d', 'password123');
    if ('error' in result) throw new Error("Creation failed: " + result.error);
    
    const row = db._storage.get((result as any).id)!;
    db._storage.set((result as any).id, { ...row, expires_at: Math.floor(Date.now() / 1000) - 100 });
    
    const unlockRes = await unlockPaste(env, (result as any).id, 'password123');
    expect('error' in unlockRes).toBe(true);
    if ('error' in unlockRes) {
      expect(unlockRes.status).toBe(410);
    }
  });
});


describe('view limits and concurrency', () => {
  let db: ReturnType<typeof createMockDB>;
  let env: import('../types').Env;

  beforeEach(() => {
    db = createMockDB();
    env = { DB: db, APP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' } as unknown as import('../types').Env;
  });

  it('reports the exact five-view remaining sequence', async () => {
    const paste = await createPaste(env, 'Synthetic', '1d', undefined, 5);
    if ('error' in paste) throw new Error(paste.error);
    const remaining: number[] = [];
    for (let i = 0; i < 5; i++) {
      const result = await getPaste(env, paste.id);
      if (!('paste' in result)) throw new Error('A permitted read was rejected');
      remaining.push(result.paste.viewsRemaining!);
    }
    expect(remaining).toEqual([4, 3, 2, 1, 0]);
    const exhausted = await getPaste(env, paste.id);
    expect('error' in exhausted && exhausted.status).toBe(404);
  });

  it('reports one then zero for two views and rejects the third read', async () => {
    const paste = await createPaste(env, 'Synthetic', '1d', undefined, 2);
    if ('error' in paste) throw new Error(paste.error);
    const first = await getPaste(env, paste.id);
    const final = await getPaste(env, paste.id);
    expect('paste' in first && first.paste.viewsRemaining).toBe(1);
    expect('paste' in final && final.paste.viewsRemaining).toBe(0);
    expect('error' in await getPaste(env, paste.id)).toBe(true);
  });

  it('reports zero after a burn and null for unlimited views', async () => {
    const burn = await createPaste(env, 'Burn', '1d', undefined, 1);
    const unlimited = await createPaste(env, 'Unlimited', '1d');
    if ('error' in burn || 'error' in unlimited) throw new Error('Creation failed');
    const final = await getPaste(env, burn.id);
    const ordinary = await getPaste(env, unlimited.id);
    expect('paste' in final && final.paste.viewsRemaining).toBe(0);
    expect('paste' in ordinary && ordinary.paste.viewsRemaining).toBeNull();
    expect('error' in await getPaste(env, burn.id)).toBe(true);
  });

  it('does not consume wrong-password views and reports the correct unlock sequence', async () => {
    const paste = await createPaste(env, 'Protected', '1d', 'password123', 5);
    if ('error' in paste) throw new Error(paste.error);
    const wrong = await unlockPaste(env, paste.id, 'wrongpassword');
    expect('error' in wrong && wrong.status).toBe(401);
    expect(db._storage.get(paste.id)?.views_remaining).toBe(5);
    const remaining: number[] = [];
    for (let i = 0; i < 5; i++) {
      const result = await unlockPaste(env, paste.id, 'password123');
      if (!('paste' in result)) throw new Error('A permitted unlock was rejected');
      remaining.push(result.paste.viewsRemaining!);
    }
    expect(remaining).toEqual([4, 3, 2, 1, 0]);
    expect('error' in await unlockPaste(env, paste.id, 'password123')).toBe(true);
  });

  it('uses explicit final-view response semantics with a PostgreSQL primary', async () => {
    const now = Math.floor(Date.now() / 1000);
    let row: any = { id: 'pgview01', content: 'Synthetic', created_at: now,
      expires_at: null, password_hash: null, password_salt: null,
      max_views: 2, views_remaining: 2, version: 1 };
    const authority = vi.spyOn(D1Adapter.prototype, 'getAuthorityState')
      .mockResolvedValue({ id: 1, epoch: 5, primary_db: 'POSTGRES', status: 'STANDBY', updated_at: 0 });
    const get = vi.spyOn(PostgresAdapter.prototype, 'getPaste')
      .mockImplementation(async () => row ? { ...row } : null);
    const decrement = vi.spyOn(PostgresAdapter.prototype, 'decrementViewLimitGet')
      .mockImplementation(async () => { row = { ...row, views_remaining: 1, version: 2 }; return { ...row }; });
    const remove = vi.spyOn(PostgresAdapter.prototype, 'deleteAndReturnGet')
      .mockImplementation(async () => { const old = { ...row }; row = null; return old; });
    try {
      env.HYPERDRIVE = { connectionString: 'synthetic' } as any;
      const first = await getPaste(env, 'pgview01');
      const final = await getPaste(env, 'pgview01');
      expect('paste' in first && first.paste.viewsRemaining).toBe(1);
      expect('paste' in final && final.paste.viewsRemaining).toBe(0);
      expect('error' in await getPaste(env, 'pgview01')).toBe(true);
      expect(decrement).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
    } finally {
      authority.mockRestore(); get.mockRestore(); decrement.mockRestore(); remove.mockRestore();
    }
  });

  it('burn after reading (limit=1) prevents second access', async () => {
    const paste = await createPaste(env, 'Secret', '1d', undefined, 1);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    const first = await getPaste(env, paste.id);
    expect('paste' in first).toBe(true);

    const second = await getPaste(env, paste.id);
    expect('error' in second).toBe(true);
    if ('error' in second) {
      expect(second.status).toBe(404);
      expect(second.error).toContain('not found');
    }
  });

  it('allows exactly 5 views for limit=5', async () => {
    const paste = await createPaste(env, 'Secret', '1d', undefined, 5);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    for (let i = 0; i < 5; i++) {
      const res = await getPaste(env, paste.id);
      expect('paste' in res).toBe(true);
    }

    const failed = await getPaste(env, paste.id);
    expect('error' in failed).toBe(true);
    if ('error' in failed) {
      expect(failed.status).toBe(404);
    }
  });

  it('allows exactly 10 views for limit=10', async () => {
    const paste = await createPaste(env, 'Secret', '1d', undefined, 10);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    for (let i = 0; i < 10; i++) {
      const res = await getPaste(env, paste.id);
      expect('paste' in res).toBe(true);
    }

    const failed = await getPaste(env, paste.id);
    expect('error' in failed).toBe(true);
    if ('error' in failed) {
      expect(failed.status).toBe(404);
    }
  });

  it('allows exactly 25 views for limit=25', async () => {
    const paste = await createPaste(env, 'Secret', '1d', undefined, 25);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    for (let i = 0; i < 25; i++) {
      const res = await getPaste(env, paste.id);
      expect('paste' in res).toBe(true);
    }

    const failed = await getPaste(env, paste.id);
    expect('error' in failed).toBe(true);
    if ('error' in failed) {
      expect(failed.status).toBe(404);
    }
  });

  it('allows exactly 50 views for limit=50', async () => {
    const paste = await createPaste(env, 'Secret', '1d', undefined, 50);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    for (let i = 0; i < 50; i++) {
      const res = await getPaste(env, paste.id);
      expect('paste' in res).toBe(true);
    }

    const failed = await getPaste(env, paste.id);
    expect('error' in failed).toBe(true);
    if ('error' in failed) {
      expect(failed.status).toBe(404);
    }
  });

  it('allows exactly 100 views for limit=100', async () => {
    const paste = await createPaste(env, 'Secret', '1d', undefined, 100);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    for (let i = 0; i < 100; i++) {
      const res = await getPaste(env, paste.id);
      expect('paste' in res).toBe(true);
    }

    const failed = await getPaste(env, paste.id);
    expect('error' in failed).toBe(true);
    if ('error' in failed) {
      expect(failed.status).toBe(404);
    }
  });

  it('creates unlimited paste with null view limit', async () => {
    const paste = await createPaste(env, 'Public', '1h', undefined, null);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    expect(paste.maxViews).toBeNull();

    const stored = db._storage.get(paste.id);
    expect(stored?.max_views).toBeNull();
    expect(stored?.views_remaining).toBeNull();
  });

  it('creates unlimited paste when view limit is omitted', async () => {
    const paste = await createPaste(env, 'Public', '1h');
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    expect(paste.maxViews).toBeNull();

    const stored = db._storage.get(paste.id);
    expect(stored?.max_views).toBeNull();
    expect(stored?.views_remaining).toBeNull();
  });

  it('creates burn-after-reading paste correctly', async () => {
    const paste = await createPaste(env, 'Secret', '1h', undefined, 1);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    expect(paste.maxViews).toBe(1);

    const stored = db._storage.get(paste.id);
    expect(stored?.max_views).toBe(1);
    expect(stored?.views_remaining).toBe(1);
  });

  it('password + burn-after-reading works correctly', async () => {
    const paste = await createPaste(env, 'Secret', '1d', 'password123', 1);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    // getPaste should return 401 (password required), not consume a view
    const getRes = await getPaste(env, paste.id);
    expect('error' in getRes).toBe(true);
    if ('error' in getRes) {
      expect(getRes.status).toBe(401);
    }

    // Wrong password should not consume a view
    const wrongRes = await unlockPaste(env, paste.id, 'wrongpassword');
    expect('error' in wrongRes).toBe(true);
    if ('error' in wrongRes) {
      expect(wrongRes.status).toBe(401);
    }

    // Correct password should work and consume the view
    const successRes = await unlockPaste(env, paste.id, 'password123');
    expect('paste' in successRes).toBe(true);

    // Second correct password should fail (view exhausted)
    const exhaustedRes = await unlockPaste(env, paste.id, 'password123');
    expect('error' in exhaustedRes).toBe(true);
    if ('error' in exhaustedRes) {
      expect(exhaustedRes.status).toBe(404);
    }
  });

  it('password + view limit=5 works correctly', async () => {
    const paste = await createPaste(env, 'Secret', '1d', 'password123', 5);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    for (let i = 0; i < 5; i++) {
      const res = await unlockPaste(env, paste.id, 'password123');
      expect('paste' in res).toBe(true);
    }

    const exhaustedRes = await unlockPaste(env, paste.id, 'password123');
    expect('error' in exhaustedRes).toBe(true);
    if ('error' in exhaustedRes) {
      expect(exhaustedRes.status).toBe(404);
    }
  });

  it('expiration + view limit combination', async () => {
    const paste = await createPaste(env, 'Combo', '1d', undefined, 5);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    // Should be accessible
    const first = await getPaste(env, paste.id);
    expect('paste' in first).toBe(true);

    // Force expiration
    const row = db._storage.get(paste.id)!;
    db._storage.set(paste.id, { ...row, expires_at: Math.floor(Date.now() / 1000) - 100 });

    // Should be expired
    const expired = await getPaste(env, paste.id);
    expect('error' in expired).toBe(true);
    if ('error' in expired) {
      expect(expired.status).toBe(410);
    }
  });

  it('incorrect password does not consume a view', async () => {
    const paste = await createPaste(env, 'Secret', '1d', 'password123', 1);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    const failRes = await unlockPaste(env, paste.id, 'wrongpassword');
    expect('error' in failRes).toBe(true);
    if ('error' in failRes) {
      expect(failRes.status).toBe(401);
    }

    const successRes = await unlockPaste(env, paste.id, 'password123');
    expect('paste' in successRes).toBe(true);

    const failRes2 = await unlockPaste(env, paste.id, 'password123');
    expect('error' in failRes2).toBe(true);
    if ('error' in failRes2) {
      expect(failRes2.status).toBe(404);
    }
  });

  it('handles concurrent access safely (mock simulation)', async () => {
    const paste = await createPaste(env, 'Concurrent', '1d', undefined, 2);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    const requests = Array(5).fill(0).map(() => getPaste(env, paste.id));
    const results = await Promise.all(requests);
    
    let successCount = 0;
    let limitCount = 0;
    
    for (const res of results) {
      if ('paste' in res) successCount++;
      else if ('error' in res && res.status === 410) limitCount++;
    }
    
    expect(successCount).toBe(2);
    expect(limitCount).toBe(3);
    
    const dbRow = db._storage.get(paste.id);
    expect(dbRow).toBeUndefined();
  });
});



describe('Encryption Boundaries', () => {
  let db: any;
  let env: import('../types').Env;

  beforeEach(() => {
    db = createMockDB();
    env = { 
      DB: db, 
      APP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' 
    } as unknown as import('../types').Env;
  });

  it('1 MiB plaintext creation and decryption succeeds', async () => {
    const hugeContent = 'a'.repeat(1048576);
    const paste = await createPaste(env, hugeContent, '1d', undefined, 1);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    
    // Check DB raw content
    const rawRow = db._storage.get(paste.id);
    expect(rawRow.content.startsWith('$v1$')).toBe(true);
    expect(rawRow.content.length).toBeGreaterThan(1048576);

    const retrieved = (await getPaste(env, paste.id)) as any;
    expect('paste' in retrieved).toBe(true);
    expect(retrieved.paste.content).toBe(hugeContent);
  });

  it('Tampered ciphertext returns 500 server error', async () => {
    const paste = await createPaste(env, 'Secret', '1d', undefined, 5);
    if ('error' in paste) throw new Error("Creation failed: " + paste.error);
    const rawRow = db._storage.get(paste.id);
    
    // Tamper with ciphertext by modifying the base64 string
    const parts = rawRow.content.split('$');
    parts[3] = parts[3].substring(0, parts[3].length - 4) + 'AAAA';
    rawRow.content = parts.join('$');

    const retrieved = (await getPaste(env, paste.id)) as any;
    expect('error' in retrieved).toBe(true);
    expect(retrieved.status).toBe(500);
    expect(retrieved.error).toContain('Failed to decrypt');
  });

  it('Legacy plaintext reads correctly and is not re-encrypted', async () => {
    db._storage.set('legacy12', {
      id: 'legacy12',
      content: 'This is an old plaintext paste',
      created_at: Math.floor(Date.now() / 1000),
      expires_at: null,
      password_hash: null,
      password_salt: null,
      max_views: null,
      views_remaining: null
    });

    const retrieved = (await getPaste(env, 'legacy12')) as any;
    expect('paste' in retrieved).toBe(true);
    expect(retrieved.paste.content).toBe('This is an old plaintext paste');
    
    const rawRowAfter = db._storage.get('legacy12');
    expect(rawRowAfter.content.startsWith('$v1$')).toBe(false);
  });
});
