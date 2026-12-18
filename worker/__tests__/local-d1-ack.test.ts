import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { D1Adapter } from '../db/d1';

// Existing Miniflare dependency, local D1 only, no remote binding.
const localOnly = process.env.STAGE63_LOCAL_D1 === '1' ? describe : describe.skip;

localOnly('local Miniflare D1 acknowledgment metadata and state', () => {
  let mf: Miniflare;
  let db: D1Database;
  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok") } }',
      d1Databases: { DB: '00000000-0000-0000-0000-000000000063' },
      cf: false
    });
    db = await mf.getD1Database('DB');
    await db.prepare(`CREATE TABLE sync_outbox (
      sequence_id INTEGER PRIMARY KEY, status TEXT NOT NULL,
      locked_at INTEGER, retry_count INTEGER NOT NULL DEFAULT 0)`).run();
  });
  beforeEach(async () => { await db.exec('DELETE FROM sync_outbox'); });
  afterAll(async () => { if (mf) await mf.dispose(); });

  const put = async (db: D1Database, status: string, lock: number | null, retries: number) => {
    await db.prepare(`INSERT INTO sync_outbox (sequence_id, status, locked_at, retry_count)
      VALUES (1, ?, ?, ?)`).bind(status, lock, retries).run();
  };
  const state = async (db: D1Database) => db.prepare(
    'SELECT status, locked_at, retry_count FROM sync_outbox WHERE sequence_id = 1'
  ).first<{ status: string; locked_at: number | null; retry_count: number }>();

  it('D1 run metadata reports zero for missing and one for matched rows, even an unchanged terminal status', async () => {
    const missing = await db.prepare('UPDATE sync_outbox SET status = ? WHERE sequence_id = ?').bind('DONE', 1).run();
    expect(missing.success).toBe(true);
    expect(missing.meta.changes).toBe(0);
    await put(db, 'DONE', null, 1);
    const unchanged = await db.prepare('UPDATE sync_outbox SET status = ? WHERE sequence_id = ?').bind('DONE', 1).run();
    expect(unchanged.success).toBe(true);
    expect(unchanged.meta.changes).toBe(1);
    await db.prepare("UPDATE sync_outbox SET status = 'QUARANTINED' WHERE sequence_id = 1").run();
    const overwritten = await db.prepare('UPDATE sync_outbox SET status = ? WHERE sequence_id = ?').bind('DONE', 1).run();
    expect(overwritten.meta.changes).toBe(1);
    expect((await state(db))?.status).toBe('DONE');
  });

  it('accepts a PENDING direct Queue event once and treats identical terminal retry as idempotent', async () => {
    await put(db, 'PENDING', null, 0);
    const adapter = new D1Adapter(db);
    await adapter.updateOutboxStatus(1, 'DONE');
    expect(await state(db)).toMatchObject({ status: 'DONE', locked_at: null });
    await adapter.updateOutboxStatus(1, 'DONE');
    expect(await state(db)).toMatchObject({ status: 'DONE', locked_at: null });
  });

  it('accepts a zero-row matching terminal acknowledgment without changing its state', async () => {
    await put(db, 'QUARANTINED', null, 2);
    const adapter = new D1Adapter(db);
    await adapter.updateOutboxStatus(1, 'QUARANTINED', { lockedAt: 100, retryCount: 1 });
    expect(await state(db)).toMatchObject({ status: 'QUARANTINED', locked_at: null, retry_count: 2 });
  });

  it('rejects a zero-row opposite terminal acknowledgment', async () => {
    await put(db, 'QUARANTINED', null, 2);
    await expect(new D1Adapter(db).updateOutboxStatus(1, 'DONE', { lockedAt: 100, retryCount: 1 }))
      .rejects.toThrow('Outbox acknowledgment conflict or missing row');
    expect((await state(db))?.status).toBe('QUARANTINED');
  });

  it('rejects a zero-row missing record', async () => {
    await expect(new D1Adapter(db).updateOutboxStatus(1, 'DONE'))
      .rejects.toThrow('Outbox acknowledgment conflict or missing row');
  });

  it('rejects a zero-row stale claim while a newer lease remains PROCESSING', async () => {
    await put(db, 'PROCESSING', 131, 2);
    await expect(new D1Adapter(db).updateOutboxStatus(1, 'DONE', { lockedAt: 100, retryCount: 1 }))
      .rejects.toThrow('Outbox acknowledgment conflict or missing row');
    expect(await state(db)).toMatchObject({ status: 'PROCESSING', locked_at: 131, retry_count: 2 });
  });

  it('rejects an opposite terminal status and a missing record without changing either', async () => {
    const adapter = new D1Adapter(db);
    await put(db, 'QUARANTINED', null, 1);
    await expect(adapter.updateOutboxStatus(1, 'DONE')).rejects.toThrow();
    expect((await state(db))?.status).toBe('QUARANTINED');
    await expect(adapter.updateOutboxStatus(999, 'DONE')).rejects.toThrow();
  });

  it('accepts the current lease but rejects a stale claimant after a new lease was issued', async () => {
    const adapter = new D1Adapter(db);
    await put(db, 'PROCESSING', 100, 1);
    await adapter.updateOutboxStatus(1, 'DONE', { lockedAt: 100, retryCount: 1 });
    expect(await state(db)).toMatchObject({ status: 'DONE', locked_at: null });
    await db.prepare('UPDATE sync_outbox SET status = ?, locked_at = ?, retry_count = ? WHERE sequence_id = 1')
      .bind('PROCESSING', 131, 2).run();
    await expect(adapter.updateOutboxStatus(1, 'DONE', { lockedAt: 100, retryCount: 1 })).rejects.toThrow();
    expect(await state(db)).toMatchObject({ status: 'PROCESSING', locked_at: 131, retry_count: 2 });
  });

  it('a late DONE acknowledgment cannot replace a newer QUARANTINED outcome', async () => {
    const adapter = new D1Adapter(db);
    await put(db, 'PENDING', null, 0);
    const first = await adapter.acquireOutboxLeases(100, 30, 50);
    const second = await adapter.acquireOutboxLeases(131, 30, 50);
    expect(first[0]).toMatchObject({ locked_at: 100, retry_count: 1 });
    expect(second[0]).toMatchObject({ locked_at: 131, retry_count: 2 });
    await adapter.updateOutboxStatus(1, 'QUARANTINED', { lockedAt: 131, retryCount: 2 });
    await expect(adapter.updateOutboxStatus(1, 'DONE', { lockedAt: 100, retryCount: 1 })).rejects.toThrow();
    expect(await state(db)).toMatchObject({ status: 'QUARANTINED', locked_at: null, retry_count: 2 });
    await adapter.updateOutboxStatus(1, 'QUARANTINED', { lockedAt: 100, retryCount: 1 });
    expect((await state(db))?.status).toBe('QUARANTINED');
  });
});
