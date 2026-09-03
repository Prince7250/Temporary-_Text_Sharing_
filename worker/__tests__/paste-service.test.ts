import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createPaste, getPaste, cleanupExpired } from '../services/paste-service';

// Mock D1 database
function createMockDB() {
  const storage = new Map<string, { id: string; content: string; created_at: number; expires_at: number | null }>();

  const mockDB = {
    prepare: vi.fn((sql: string) => {
      return {
        bind: (...args: unknown[]) => ({
          first: async <T>(): Promise<T | null> => {
            if (sql.includes('SELECT id FROM pastes WHERE id = ?')) {
              const id = args[0] as string;
              const row = storage.get(id);
              return (row ? { id: row.id } : null) as T | null;
            }
            if (sql.includes('SELECT id, content, created_at, expires_at FROM pastes WHERE id = ?')) {
              const id = args[0] as string;
              const row = storage.get(id);
              return (row || null) as T | null;
            }
            return null;
          },
          run: async () => {
            if (sql.includes('INSERT INTO pastes')) {
              const [id, content, created_at, expires_at] = args as [string, string, number, number | null];
              storage.set(id, { id, content, created_at, expires_at });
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
    expect(result.id).toHaveLength(12);
    expect(result.expiresAt).not.toBeNull();
    expect(new Date(result.expiresAt!).getTime()).toBeGreaterThan(Date.now());
  });

  it('creates a paste with never expiration', async () => {
    const result = await createPaste(db, 'Hello world', 'never');
    expect(result.id).toHaveLength(12);
    expect(result.expiresAt).toBeNull();
  });

  it('stores HTML content as plain text', async () => {
    const htmlContent = '<script>alert("XSS")</script>';
    const result = await createPaste(db, htmlContent, '1h');
    expect(result.id).toHaveLength(12);

    // Verify the stored content is exactly the HTML string
    const stored = db._storage.get(result.id);
    expect(stored?.content).toBe(htmlContent);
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
    db._storage.set('old1', { id: 'old1', content: 'old', created_at: now - 200, expires_at: now - 100 });
    db._storage.set('old2', { id: 'old2', content: 'old', created_at: now - 200, expires_at: now - 50 });
    db._storage.set('active', { id: 'active', content: 'active', created_at: now, expires_at: now + 3600 });
    db._storage.set('never', { id: 'never', content: 'never', created_at: now, expires_at: null });

    const deleted = await cleanupExpired(db);
    expect(deleted).toBe(2);
    expect(db._storage.has('active')).toBe(true);
    expect(db._storage.has('never')).toBe(true);
  });

  it('does not delete non-expired pastes', async () => {
    const now = Math.floor(Date.now() / 1000);
    db._storage.set('future', { id: 'future', content: 'future', created_at: now, expires_at: now + 99999 });

    const deleted = await cleanupExpired(db);
    expect(deleted).toBe(0);
    expect(db._storage.has('future')).toBe(true);
  });
});
