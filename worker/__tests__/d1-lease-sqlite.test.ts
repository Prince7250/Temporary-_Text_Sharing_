import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { D1Adapter } from '../db/d1';

function disposableD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sync_outbox (
    sequence_id INTEGER PRIMARY KEY, operation TEXT, paste_id TEXT, payload TEXT,
    epoch INTEGER, version INTEGER, created_at INTEGER, status TEXT,
    locked_at INTEGER, retry_count INTEGER
  )`);
  const d1 = { prepare(sql: string) {
    const statement = db.prepare(sql);
    return { bind(...args: unknown[]) {
      return {
        all: async () => ({ results: statement.all(...args as []) }),
        first: async () => statement.get(...args as []) ?? null,
        run: async () => ({ success: true, meta: { changes: Number(statement.run(...args as []).changes) } })
      };
    } };
  } };
  return { db, adapter: new D1Adapter(d1 as any) };
}

describe('actual SQLite outbox claim SQL', () => {
  it('claims one row near execution and preserves same-paste sequence order', async () => {
    const { db, adapter } = disposableD1();
    try {
      const now = Math.floor(Date.now() / 1000);
      const insert = db.prepare(`INSERT INTO sync_outbox VALUES (?, ?, ?, '{}', 5, 1, ?, 'PENDING', NULL, 0)`);
      insert.run(1, 'CREATE', 'paste-a', now);
      insert.run(2, 'DELETE', 'paste-a', now);
      insert.run(3, 'CREATE', 'paste-b', now);
      const first = await adapter.acquireOutboxLeases(now, 30, 1);
      expect(first.map(r => r.sequence_id)).toEqual([1]);
      const independent = await adapter.acquireOutboxLeases(now, 30, 1);
      expect(independent.map(r => r.sequence_id)).toEqual([3]);
      await adapter.updateOutboxStatus(1, 'DONE', { lockedAt: now, retryCount: 1 });
      const next = await adapter.acquireOutboxLeases(now, 30, 1);
      expect(next.map(r => r.sequence_id)).toEqual([2]);
    } finally { db.close(); }
  });

  it('rejects terminal acknowledgment after its own lease has expired', async () => {
    const { db, adapter } = disposableD1();
    try {
      const expired = Math.floor(Date.now() / 1000) - 31;
      db.prepare(`INSERT INTO sync_outbox VALUES (1, 'CREATE', 'paste-a', '{}', 5, 1, 1, 'PROCESSING', ?, 1)`).run(expired);
      await expect(adapter.updateOutboxStatus(1, 'DONE', { lockedAt: expired, retryCount: 1 }))
        .rejects.toThrow('Outbox acknowledgment conflict');
      expect(db.prepare('SELECT status FROM sync_outbox WHERE sequence_id = 1').get()).toMatchObject({ status: 'PROCESSING' });
    } finally { db.close(); }
  });
});
