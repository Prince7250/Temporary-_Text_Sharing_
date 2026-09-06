import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createPaste, getPaste, unlockPaste, cleanupExpired } from '../services/paste-service';

// Mock D1 database
function createMockDB() {
  const storage = new Map<string, { id: string; content: string; created_at: number; expires_at: number | null; password_hash: string | null; password_salt: string | null; }>();

  const mockDB = {
    prepare: vi.fn((sql: string) => {
      return {
        bind: (...args: unknown[]) => ({
          first: async <T>(): Promise<T | null> => {
            if (sql.includes('FROM pastes WHERE id = ?')) {
              const id = args[0] as string;
              const row = storage.get(id);
              return (row || null) as T | null;
            }
            return null;
          },
          run: async () => {
            if (sql.includes('INSERT')) {
              const [id, content, created_at, expires_at, password_hash, password_salt] = args as [string, string, number, number | null, string | null, string | null];
              // Simulate INSERT OR IGNORE: if id exists, changes = 0
              if (storage.has(id)) {
                return { meta: { changes: 0 } };
              }
              storage.set(id, { id, content, created_at, expires_at, password_hash, password_salt });
              return { meta: { changes: 1 } };
            }
            if (sql.includes('DELETE FROM pastes')) {
              const now = args[0] as number;
              let deleted = 0;
              for (const [key, val] of storage.entries()) {
                if (val.expires_at !== null && val.expires_at < now) {
                  storage.delete(key);
                  deleted++;
                }
              }
              return { meta: { changes: deleted } };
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

  beforeEach(() => {
    db = createMockDB();
  });

  it('creates a paste with expiration', async () => {
    const result = await createPaste(db, 'Hello world', '1d');
    expect(result.id).toHaveLength(8);
    expect(result.expiresAt).not.toBeNull();
    expect(new Date(result.expiresAt!).getTime()).toBeGreaterThan(Date.now());
  });

  it('creates a paste with never expiration', async () => {
    const result = await createPaste(db, 'Hello world', 'never');
    expect(result.id).toHaveLength(8);
    expect(result.expiresAt).toBeNull();
  });

  it('stores HTML content as plain text', async () => {
    const htmlContent = '<script>alert("XSS")</script>';
    const result = await createPaste(db, htmlContent, '1h');
    expect(result.id).toHaveLength(8);

    // Verify the stored content is exactly the HTML string
    const stored = db._storage.get(result.id);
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
      prepare: vi.fn((sql: string) => ({
        bind: (...args: unknown[]) => ({
          first: async () => null,
          run: async () => {
            if (sql.includes('INSERT')) {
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

    const result = await createPaste(collisionDB, 'Retry content', '1d');
    expect(result.id).toHaveLength(8);
    expect(insertCount).toBe(2);
  });
});

describe('getPaste', () => {
  let db: ReturnType<typeof createMockDB>;

  beforeEach(() => {
    db = createMockDB();
  });

  it('retrieves an existing paste', async () => {
    const created = await createPaste(db, 'Test content', '1d');
    const result = await getPaste(db, created.id);

    expect('paste' in result).toBe(true);
    if ('paste' in result) {
      expect(result.paste.content).toBe('Test content');
      expect(result.paste.id).toBe(created.id);
    }
  });

  it('returns 404 for missing paste', async () => {
    const result = await getPaste(db, 'nonExist');
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect(result.status).toBe(404);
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
    });

    const result = await getPaste(db, 'expired1');
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect(result.status).toBe(410);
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
    });

    const result = await getPaste(db, 'expired2');
    expect('error' in result).toBe(true);
    if ('paste' in result) {
      // This should never happen
      throw new Error('Expired paste should not return content');
    }
  });

  it('returns content for never-expiring paste', async () => {
    const result = await createPaste(db, 'Forever content', 'never');
    const fetched = await getPaste(db, result.id);

    expect('paste' in fetched).toBe(true);
    if ('paste' in fetched) {
      expect(fetched.paste.content).toBe('Forever content');
      expect(fetched.paste.expiresAt).toBeNull();
    }
  });
});

describe('cleanupExpired', () => {
  let db: ReturnType<typeof createMockDB>;

  beforeEach(() => {
    db = createMockDB();
  });

  it('deletes expired pastes', async () => {
    const now = Math.floor(Date.now() / 1000);
    db._storage.set('old1', { id: 'old1', content: 'old', created_at: now - 200, expires_at: now - 100, password_hash: null, password_salt: null });
    db._storage.set('old2', { id: 'old2', content: 'old', created_at: now - 200, expires_at: now - 50, password_hash: null, password_salt: null });
    db._storage.set('active', { id: 'active', content: 'active', created_at: now, expires_at: now + 3600, password_hash: null, password_salt: null });
    db._storage.set('never', { id: 'never', content: 'never', created_at: now, expires_at: null, password_hash: null, password_salt: null });

    const deleted = await cleanupExpired(db);
    expect(deleted).toBe(2);
    expect(db._storage.has('active')).toBe(true);
    expect(db._storage.has('never')).toBe(true);
  });

  it('does not delete non-expired pastes', async () => {
    const now = Math.floor(Date.now() / 1000);
    db._storage.set('future', { id: 'future', content: 'future', created_at: now, expires_at: now + 99999, password_hash: null, password_salt: null });

    const deleted = await cleanupExpired(db);
    expect(deleted).toBe(0);
    expect(db._storage.has('future')).toBe(true);
  });
});

describe('password protection', () => {
  let db: ReturnType<typeof createMockDB>;

  beforeEach(() => {
    db = createMockDB();
  });

  it('creates protected paste and gets 401 without returning content', async () => {
    const result = await createPaste(db, 'Secret', '1d', 'password123');
    
    // getPaste should return 401
    const getRes = await getPaste(db, result.id);
    expect('error' in getRes).toBe(true);
    if ('error' in getRes) {
      expect(getRes.status).toBe(401);
      expect(getRes.error).toBe('PASSWORD_REQUIRED');
    }
  });

  it('unlocks protected paste with correct password', async () => {
    const result = await createPaste(db, 'Secret Content', '1d', 'password123');
    
    const unlockRes = await unlockPaste(db, result.id, 'password123');
    expect('paste' in unlockRes).toBe(true);
    if ('paste' in unlockRes) {
      expect(unlockRes.paste.content).toBe('Secret Content');
    }
  });

  it('fails to unlock with incorrect password', async () => {
    const result = await createPaste(db, 'Secret Content', '1d', 'password123');
    
    const unlockRes = await unlockPaste(db, result.id, 'wrongpassword');
    expect('error' in unlockRes).toBe(true);
    if ('error' in unlockRes) {
      expect(unlockRes.status).toBe(401);
    }
  });

  it('fails to unlock if not password protected', async () => {
    const result = await createPaste(db, 'Public Content', '1d');
    
    const unlockRes = await unlockPaste(db, result.id, 'password123');
    expect('error' in unlockRes).toBe(true);
    if ('error' in unlockRes) {
      expect(unlockRes.status).toBe(400);
    }
  });

  it('fails to unlock if expired', async () => {
    const result = await createPaste(db, 'Secret Content', '1d', 'password123');
    
    const row = db._storage.get(result.id)!;
    db._storage.set(result.id, { ...row, expires_at: Math.floor(Date.now() / 1000) - 100 });
    
    const unlockRes = await unlockPaste(db, result.id, 'password123');
    expect('error' in unlockRes).toBe(true);
    if ('error' in unlockRes) {
      expect(unlockRes.status).toBe(410);
    }
  });
});

