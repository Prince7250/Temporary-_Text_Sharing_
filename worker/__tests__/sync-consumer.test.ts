import { describe, it, expect, vi, beforeEach } from 'vitest';
import { D1Adapter } from '../db/d1';
import type { PasteRow } from '../types';

describe('D1 Sync Consumer Idempotency', () => {
  let dbMock: any;
  let d1Adapter: D1Adapter;

  beforeEach(() => {
    // Mock the D1 Database binding
    const statements: string[] = [];
    dbMock = {
      _statements: statements,
      prepare: vi.fn((sql: string) => {
        return {
          bind: (...args: any[]) => {
            return {
              run: async () => {
                statements.push(sql);
                return { meta: { changes: 1 } };
              }
            };
          }
        };
      })
    };
    d1Adapter = new D1Adapter(dbMock);
  });

  it('syncCreatePaste uses tombstones to prevent resurrecting deleted pastes', async () => {
    const paste: PasteRow = {
      id: 'abc', content: 'test', created_at: 123, expires_at: null,
      password_hash: null, password_salt: null, max_views: null, views_remaining: null
    };
    
    await d1Adapter.syncCreatePaste(paste, 1);
    
    expect(dbMock.prepare).toHaveBeenCalled();
    const query = dbMock._statements[0];
    expect(query).toContain('INSERT OR IGNORE INTO pastes');
    expect(query).toContain('WHERE NOT EXISTS (SELECT 1 FROM sync_tombstones WHERE id = ?)');
  });

  it('syncUpdateViews enforces monotonic decrement using views_remaining', async () => {
    await d1Adapter.syncUpdateViews('abc', 4, 1);
    
    expect(dbMock.prepare).toHaveBeenCalled();
    const query = dbMock._statements[0];
    expect(query).toContain('UPDATE pastes');
    expect(query).toContain('WHERE id = ? AND (views_remaining IS NULL OR views_remaining > ?)');
  });

  it('syncDeletePaste inserts into tombstone before deleting', async () => {
    await d1Adapter.syncDeletePaste('abc', 123456, 1);
    
    expect(dbMock._statements.length).toBe(2);
    expect(dbMock._statements[0]).toContain('INSERT OR IGNORE INTO sync_tombstones');
    expect(dbMock._statements[1]).toContain('DELETE FROM pastes WHERE id = ?');
  });
});
