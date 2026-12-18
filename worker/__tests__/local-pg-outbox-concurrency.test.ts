import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { PostgresAdapter } from '../db/postgres';

// Explicit opt-in: this file only runs against the disposable loopback Stage 63 cluster.
const localOnly = process.env.STAGE63_LOCAL_PG === '1' ? describe : describe.skip;
const localConnection = 'postgresql://stage63_local@127.0.0.1:55463/postgres';

type Event = { epoch: number; pasteId: string; operation: string; paste_version: number; payload: any; timestamp: number };
const create = (id: string, version = 1): Event => ({
  epoch: 5, pasteId: id, operation: 'CREATE', paste_version: version, timestamp: 1000,
  payload: { content: 'synthetic-only', created_at: 1, expires_at: null,
    password_hash: null, password_salt: null, max_views: null, views_remaining: 5 }
});
const deletion = (id: string, version: number): Event => ({
  epoch: 5, pasteId: id, operation: 'DELETE', paste_version: version, timestamp: 2000, payload: {}
});
const view = (id: string, version: number, remaining: number): Event => ({
  epoch: 5, pasteId: id, operation: 'UPDATE_VIEWS', paste_version: version,
  timestamp: 1500, payload: { views_remaining: remaining }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

localOnly('real local PostgreSQL outbox transaction concurrency', () => {
  let control: Client;
  beforeAll(async () => {
    control = new Client({ connectionString: localConnection });
    await control.connect();
    const identity = await control.query(`SELECT current_database() AS db, current_user AS usr,
      host(inet_server_addr()) AS addr, inet_server_port() AS port`);
    expect(identity.rows[0]).toMatchObject({ db: 'postgres', usr: 'stage63_local', addr: '127.0.0.1', port: 55463 });
    await control.query(`CREATE TABLE IF NOT EXISTS system_state (
      id integer PRIMARY KEY, epoch integer NOT NULL, primary_db text NOT NULL, status text NOT NULL)`);
    await control.query(`CREATE TABLE IF NOT EXISTS pastes (
      id text PRIMARY KEY, content text, created_at bigint, expires_at bigint,
      password_hash text, password_salt text, max_views integer, views_remaining integer,
      version integer NOT NULL)`);
    await control.query(`CREATE TABLE IF NOT EXISTS sync_tombstones (
      id text PRIMARY KEY, deleted_at bigint, epoch integer, version integer NOT NULL)`);
    await control.query(`INSERT INTO system_state (id, epoch, primary_db, status)
      VALUES (1, 5, 'D1', 'STANDBY') ON CONFLICT (id) DO NOTHING`);
    await control.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stage63_limited') THEN
        CREATE ROLE stage63_limited LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      END IF;
    END $$`);
    await control.query('GRANT CONNECT ON DATABASE postgres TO stage63_limited');
    await control.query('GRANT USAGE ON SCHEMA public TO stage63_limited');
    await control.query('GRANT SELECT, UPDATE ON system_state TO stage63_limited');
    await control.query('GRANT SELECT, INSERT, UPDATE, DELETE ON pastes, sync_tombstones TO stage63_limited');
  });
  beforeEach(async () => {
    await control.query('TRUNCATE pastes, sync_tombstones');
    await control.query(`UPDATE system_state SET epoch = 5, primary_db = 'D1', status = 'STANDBY' WHERE id = 1`);
  });
  afterAll(async () => { if (control) await control.end(); });

  it('serial duplicate CREATE, UPDATE_VIEWS, and DELETE attempts preserve final version', async () => {
    const adapter = new PostgresAdapter(localConnection);
    const id = 'synthetic-serial';
    for (const item of [create(id), create(id), view(id, 2, 4), view(id, 2, 4), deletion(id, 3), deletion(id, 3)]) {
      expect(await adapter.applyOutboxEvent(item)).toBe('ACK');
    }
    expect((await control.query('SELECT id FROM pastes WHERE id = $1', [id])).rowCount).toBe(0);
    expect((await control.query('SELECT epoch, version FROM sync_tombstones WHERE id = $1', [id])).rows)
      .toEqual([{ epoch: 5, version: 3 }]);
    expect(await adapter.applyOutboxEvent(create(id))).toBe('ACK');
    expect((await control.query('SELECT id FROM pastes WHERE id = $1', [id])).rowCount).toBe(0);
  });

  it('rejects an unsupported operation without creating a paste or tombstone', async () => {
    const id = 'synthetic-unsupported';
    const adapter = new PostgresAdapter(localConnection);
    expect(await adapter.applyOutboxEvent({ ...create(id), operation: 'FUTURE_OPERATION' }))
      .toBe('QUARANTINE');
    expect((await control.query('SELECT id FROM pastes WHERE id = $1', [id])).rowCount).toBe(0);
    expect((await control.query('SELECT id FROM sync_tombstones WHERE id = $1', [id])).rowCount).toBe(0);
  });

  it('concurrent same-version CREATE is idempotent across separate connections', async () => {
    const id = 'synthetic-overlap';
    const a = new PostgresAdapter(localConnection);
    const b = new PostgresAdapter(localConnection);
    const results = await Promise.all([a.applyOutboxEvent(create(id)), b.applyOutboxEvent(create(id))]);
    expect(results).toEqual(['ACK', 'ACK']);
    expect((await control.query('SELECT version, content FROM pastes WHERE id = $1', [id])).rows)
      .toEqual([{ version: 1, content: 'synthetic-only' }]);
  });

  it('uses the per-paste transaction lock with a non-privileged local application role', async () => {
    const limited = new PostgresAdapter('postgresql://stage63_limited@127.0.0.1:55463/postgres');
    expect(await limited.applyOutboxEvent(create('synthetic-limited'))).toBe('ACK');
    expect((await control.query('SELECT version FROM pastes WHERE id = $1', ['synthetic-limited'])).rows)
      .toEqual([{ version: 1 }]);
    const privileges = await control.query(`SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
      FROM pg_roles WHERE rolname = 'stage63_limited'`);
    expect(privileges.rows[0]).toEqual({
      rolsuper: false, rolcreatedb: false, rolcreaterole: false,
      rolreplication: false, rolbypassrls: false
    });
  });

  it('preflight-to-fence authority change prevents an invalid apply', async () => {
    const original = Client.prototype.query as any;
    let changed = false;
    (Client.prototype as any).query = function (...args: any[]) {
      const result = original.apply(this, args);
      if (!changed && args[0] === 'BEGIN') {
        changed = true;
        return Promise.resolve(result).then(async (value: unknown) => {
          await control.query(`UPDATE system_state SET status = 'PRIMARY' WHERE id = 1`);
          return value;
        });
      }
      return result;
    };
    try {
      await expect(new PostgresAdapter(localConnection).applyOutboxEvent(create('synthetic-fence')))
        .rejects.toThrow(/Epoch mismatch or database is not STANDBY/);
      expect((await control.query("SELECT id FROM pastes WHERE id = 'synthetic-fence'")).rowCount).toBe(0);
    } finally { (Client.prototype as any).query = original; }
  });

  it('older CREATE cannot undo a concurrent newer DELETE tombstone', async () => {
    const id = 'synthetic-order';
    const first = new PostgresAdapter(localConnection);
    const second = new PostgresAdapter(localConnection);
    const original = Client.prototype.query as any;
    const reached = deferred();
    const release = deferred();
    let paused = false;
    (Client.prototype as any).query = function (...args: any[]) {
      const result = original.apply(this, args);
      if (!paused && typeof args[0] === 'string' && args[0].includes('SELECT version FROM sync_tombstones')) {
        paused = true;
        return Promise.resolve(result).then(async (value: unknown) => {
          reached.resolve();
          await release.promise;
          return value;
        });
      }
      return result;
    };
    try {
      const older = first.applyOutboxEvent(create(id));
      await reached.promise;
      let newerCompleted = false;
      const newer = second.applyOutboxEvent(deletion(id, 2)).then(result => {
        newerCompleted = true;
        return result;
      });
      await new Promise(resolve => setTimeout(resolve, 200));
      const completedBeforeOlderResumed = newerCompleted;
      release.resolve();
      expect(await older).toBe('ACK');
      expect(await newer).toBe('ACK');
      expect(completedBeforeOlderResumed).toBe(false);
      expect((await control.query('SELECT version FROM pastes WHERE id = $1', [id])).rowCount).toBe(0);
      expect((await control.query('SELECT version FROM sync_tombstones WHERE id = $1', [id])).rows)
        .toEqual([{ version: 2 }]);
    } finally {
      release.resolve();
      (Client.prototype as any).query = original;
    }
  });

  it('newer UPDATE_VIEWS waits for an in-flight CREATE and applies version 2', async () => {
    const id = 'synthetic-create-update';
    const first = new PostgresAdapter(localConnection);
    const second = new PostgresAdapter(localConnection);
    const original = Client.prototype.query as any;
    const reached = deferred(); const release = deferred(); let paused = false;
    (Client.prototype as any).query = function (...args: any[]) {
      const result = original.apply(this, args);
      if (!paused && typeof args[0] === 'string' && args[0].includes('SELECT version FROM sync_tombstones')) {
        paused = true;
        return Promise.resolve(result).then(async (value: unknown) => {
          reached.resolve(); await release.promise; return value;
        });
      }
      return result;
    };
    try {
      const creating = first.applyOutboxEvent(create(id));
      await reached.promise;
      let updateFinished = false;
      const updating = second.applyOutboxEvent(view(id, 2, 4)).then(result => {
        updateFinished = true; return result;
      });
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(updateFinished).toBe(false);
      release.resolve();
      expect(await creating).toBe('ACK');
      expect(await updating).toBe('ACK');
      expect((await control.query('SELECT version, views_remaining FROM pastes WHERE id = $1', [id])).rows)
        .toEqual([{ version: 2, views_remaining: 4 }]);
    } finally { release.resolve(); (Client.prototype as any).query = original; }
  });
});
