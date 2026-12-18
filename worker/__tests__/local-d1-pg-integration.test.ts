import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { Client } from 'pg';
import { D1Adapter } from '../db/d1';
import { runOutboxSweeper } from '../services/outbox-sweeper';
import worker from '../index';

const localOnly = process.env.STAGE63_LOCAL_INTEGRATION === '1' ? describe : describe.skip;
const localConnection = 'postgresql://stage63_local@127.0.0.1:55463/postgres';
const makePayload = () => ({ content: 'synthetic-integration', created_at: 1, expires_at: null,
  password_hash: null, password_salt: null, max_views: null, views_remaining: 5 });
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

localOnly('disposable local D1 and PostgreSQL outbox path', () => {
  let mf: Miniflare;
  let db: D1Database;
  let pg: Client;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const env = () => ({ DB: db, HYPERDRIVE: { connectionString: localConnection }, ENVIRONMENT: 'staging' }) as any;
  const outbox = () => db.prepare(
    'SELECT sequence_id, status, locked_at, retry_count FROM sync_outbox WHERE sequence_id = 1'
  ).first<{ sequence_id: number; status: string; locked_at: number | null; retry_count: number }>();
  const paste = (id: string) => pg.query('SELECT version, content FROM pastes WHERE id = $1', [id]);

  beforeAll(async () => {
    pg = new Client({ connectionString: localConnection });
    await pg.connect();
    const identity = await pg.query(`SELECT current_database() AS db, current_user AS usr,
      host(inet_server_addr()) AS addr, inet_server_port() AS port`);
    expect(identity.rows[0]).toMatchObject({ db: 'postgres', usr: 'stage63_local', addr: '127.0.0.1', port: 55463 });
    await pg.query(`CREATE TABLE IF NOT EXISTS system_state (
      id integer PRIMARY KEY, epoch integer NOT NULL, primary_db text NOT NULL, status text NOT NULL)`);
    await pg.query(`CREATE TABLE IF NOT EXISTS pastes (
      id text PRIMARY KEY, content text, created_at bigint, expires_at bigint,
      password_hash text, password_salt text, max_views integer, views_remaining integer,
      version integer NOT NULL)`);
    await pg.query(`CREATE TABLE IF NOT EXISTS sync_tombstones (
      id text PRIMARY KEY, deleted_at bigint, epoch integer, version integer NOT NULL)`);
    await pg.query(`INSERT INTO system_state VALUES (1, 5, 'D1', 'STANDBY') ON CONFLICT (id) DO NOTHING`);
    mf = new Miniflare({ modules: true,
      script: 'export default { fetch() { return new Response("ok") } }',
      d1Databases: { DB: '00000000-0000-0000-0000-000000000064' }, cf: false });
    db = await mf.getD1Database('DB');
    await db.prepare(`CREATE TABLE system_state (
      id INTEGER PRIMARY KEY, epoch INTEGER, primary_db TEXT, status TEXT)`).run();
    await db.prepare(`CREATE TABLE sync_outbox (
      sequence_id INTEGER PRIMARY KEY, operation TEXT, paste_id TEXT, payload TEXT,
      epoch INTEGER, version INTEGER, created_at INTEGER, status TEXT DEFAULT 'PENDING',
      locked_at INTEGER, retry_count INTEGER DEFAULT 0)`).run();
    await db.prepare("INSERT INTO system_state VALUES (1, 5, 'D1', 'PRIMARY')").run();
  });
  beforeEach(async () => {
    await pg.query('TRUNCATE pastes, sync_tombstones');
    await pg.query("UPDATE system_state SET epoch = 5, primary_db = 'D1', status = 'STANDBY' WHERE id = 1");
    await db.prepare('DELETE FROM sync_outbox').run();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { if (mf) await mf.dispose(); if (pg) await pg.end(); });

  const seed = async (id: string) => {
    await db.prepare(`INSERT INTO sync_outbox
      (sequence_id, operation, paste_id, payload, epoch, version, created_at, status, locked_at, retry_count)
      VALUES (1, 'CREATE', ?, ?, 5, 1, 1, 'PENDING', NULL, 0)`)
      .bind(id, JSON.stringify(makePayload())).run();
  };

  it('claims, commits, and acknowledges one synthetic event in both real local engines', async () => {
    const id = 'synthetic-integration-success';
    await seed(id);
    await runOutboxSweeper(env());
    expect(await outbox()).toMatchObject({ status: 'DONE', locked_at: null, retry_count: 1 });
    expect((await paste(id)).rows).toEqual([{ version: 1, content: 'synthetic-integration' }]);
  });

  it('quarantines an unsupported operation in local D1 without applying it to local PostgreSQL', async () => {
    const id = 'synthetic-integration-unsupported';
    await db.prepare(`INSERT INTO sync_outbox
      (sequence_id, operation, paste_id, payload, epoch, version, created_at, status, locked_at, retry_count)
      VALUES (1, 'FUTURE_OPERATION', ?, '{}', 5, 1, 1, 'PENDING', NULL, 0)`).bind(id).run();
    await runOutboxSweeper(env());
    expect(await outbox()).toMatchObject({ status: 'QUARANTINED', locked_at: null, retry_count: 1 });
    expect((await pg.query('SELECT id FROM pastes WHERE id = $1', [id])).rowCount).toBe(0);
    expect((await pg.query('SELECT id FROM sync_tombstones WHERE id = $1', [id])).rowCount).toBe(0);

    const ack = vi.fn(); const retry = vi.fn();
    const message = { body: { version: 1, source: 'D1', sequence_id: 1,
      operation: 'FUTURE_OPERATION', pasteId: id, payload: {},
      epoch: 5, paste_version: 1, timestamp: 1000 }, ack, retry };
    await worker.queue({ messages: [message] } as any, env(), {} as any);
    expect(ack).toHaveBeenCalledOnce(); // Already quarantined poison; not replication success.
    expect(retry).not.toHaveBeenCalled();
    expect((await outbox())?.status).toBe('QUARANTINED');
    expect((await pg.query('SELECT id FROM pastes WHERE id = $1', [id])).rowCount).toBe(0);
  });

  it('retries naturally after an ambiguous client-side COMMIT error with a real server commit', async () => {
    const id = 'synthetic-integration-ambiguous';
    await seed(id);
    let clock = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const original = Client.prototype.query as any;
    let injected = false;
    (Client.prototype as any).query = function (...args: any[]) {
      const result = original.apply(this, args);
      if (!injected && args[0] === 'COMMIT') {
        injected = true;
        return Promise.resolve(result).then(() => { throw new Error('synthetic post-commit transport failure'); });
      }
      return result;
    };
    try {
      await expect(runOutboxSweeper(env())).rejects.toThrow('Outbox sweep completed with 1 failures.');
    } finally { (Client.prototype as any).query = original; }
    expect(await outbox()).toMatchObject({ status: 'PROCESSING', locked_at: 100, retry_count: 1 });
    expect((await paste(id)).rows).toEqual([{ version: 1, content: 'synthetic-integration' }]);
    clock = 131_000;
    await runOutboxSweeper(env());
    expect(await outbox()).toMatchObject({ status: 'DONE', locked_at: null, retry_count: 2 });
    expect((await paste(id)).rows).toEqual([{ version: 1, content: 'synthetic-integration' }]);
  });

  it('preserves the final state when a lease is reclaimed during an open real PostgreSQL transaction', async () => {
    const id = 'synthetic-integration-reclaim';
    await seed(id);
    let clock = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const original = Client.prototype.query as any;
    const entered = gate(); const release = gate(); let paused = false;
    (Client.prototype as any).query = function (...args: any[]) {
      const result = original.apply(this, args);
      if (!paused && typeof args[0] === 'string' && args[0].includes('SELECT version FROM sync_tombstones')) {
        paused = true;
        return Promise.resolve(result).then(async (value: unknown) => {
          entered.resolve(); await release.promise; return value;
        });
      }
      return result;
    };
    try {
      const oldSweep = runOutboxSweeper(env());
      await entered.promise;
      clock = 131_000;
      const newSweep = runOutboxSweeper(env());
      await vi.waitFor(async () => expect((await outbox())?.retry_count).toBe(2));
      release.resolve();
      const outcomes = await Promise.allSettled([oldSweep, newSweep]);
      expect(outcomes[1].status).toBe('fulfilled');
      expect(await outbox()).toMatchObject({ status: 'DONE', locked_at: null, retry_count: 2 });
      expect((await paste(id)).rows).toEqual([{ version: 1, content: 'synthetic-integration' }]);
    } finally { release.resolve(); (Client.prototype as any).query = original; }
  });

  it('direct Queue delivery retries during a scheduled lease, then acknowledges after the scheduled commit', async () => {
    const id = 'synthetic-integration-queue';
    await seed(id);
    vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const original = Client.prototype.query as any;
    const entered = gate(); const release = gate(); let paused = false;
    (Client.prototype as any).query = function (...args: any[]) {
      const result = original.apply(this, args);
      if (!paused && args[0] === 'BEGIN') {
        paused = true;
        return Promise.resolve(result).then(async (value: unknown) => {
          entered.resolve(); await release.promise; return value;
        });
      }
      return result;
    };
    const ack = vi.fn(); const retry = vi.fn();
    const message = { body: { version: 1, source: 'D1', sequence_id: 1,
      operation: 'CREATE', pasteId: id, payload: makePayload(),
      epoch: 5, paste_version: 1, timestamp: 1000 }, ack, retry };
    try {
      const sweep = runOutboxSweeper(env());
      await entered.promise;
      await worker.queue({ messages: [message] } as any, env(), {} as any);
      expect(retry).toHaveBeenCalledTimes(1);
      expect(ack).not.toHaveBeenCalled();
      expect((await outbox())?.status).toBe('PROCESSING');
      release.resolve();
      await sweep;
      await worker.queue({ messages: [message] } as any, env(), {} as any);
      expect(ack).toHaveBeenCalledTimes(1);
      expect(await outbox()).toMatchObject({ status: 'DONE', locked_at: null, retry_count: 1 });
      expect((await paste(id)).rows).toEqual([{ version: 1, content: 'synthetic-integration' }]);
    } finally { release.resolve(); (Client.prototype as any).query = original; }
  });
});
