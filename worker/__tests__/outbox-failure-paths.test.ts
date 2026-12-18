import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import { processD1OutboxEvent } from '../services/outbox-sweeper';
import type { OutboxDiagnosticContext } from '../utils/outbox-diagnostics';

const harness = vi.hoisted(() => ({ client: null as any }));
vi.mock('pg', () => ({ Client: vi.fn().mockImplementation(() => harness.client) }));

const event = {
  version: 1, source: 'D1', sequence_id: 73, operation: 'CREATE', pasteId: 'synthetic-only',
  payload: { content: 'synthetic-payload', created_at: 1, expires_at: null,
    password_hash: null, password_salt: null, max_views: null, views_remaining: null },
  epoch: 5, paste_version: 1, timestamp: 1000
};

type Paste = { version: number; content: string; views_remaining: number | null } | null;

function pgMemory(options: { commitFailure?: 'before' | 'after'; disconnectFailureOn?: number; fenceFailure?: boolean } = {}) {
  const state: { paste: Paste; tombstone: number | null; pendingPaste: Paste; pendingTombstone: number | null; order: string[] } = {
    paste: null, tombstone: null, pendingPaste: null, pendingTombstone: null, order: []
  };
  let disconnectCount = 0;
  harness.client = {
    connect: vi.fn(async () => { state.order.push('PG_CONNECT'); }),
    end: vi.fn(async () => {
      state.order.push('PG_DISCONNECT');
      disconnectCount++;
      if (options.disconnectFailureOn === disconnectCount) throw new Error('synthetic disconnect failure');
    }),
    query: vi.fn(async (sql: string, args?: any[]) => {
      state.order.push(sql);
      if (sql === 'BEGIN') {
        state.pendingPaste = state.paste ? { ...state.paste } : null;
        state.pendingTombstone = state.tombstone;
        return { rows: [] };
      }
      if (sql === 'COMMIT') {
        if (options.commitFailure === 'before') throw new Error('synthetic COMMIT rejection');
        state.paste = state.pendingPaste;
        state.tombstone = state.pendingTombstone;
        if (options.commitFailure === 'after') throw new Error('synthetic ambiguous COMMIT');
        return { rows: [] };
      }
      if (sql === 'ROLLBACK') return { rows: [] };
      if (sql.startsWith('SET LOCAL ')) return { rows: [] };
      if (sql.includes('SELECT * FROM system_state')) return { rows: [{ epoch: 5, status: 'STANDBY' }] };
      if (sql.includes('SELECT 1 FROM system_state')) return { rows: options.fenceFailure ? [] : [{}] };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [{}] };
      if (sql.includes('SELECT version, content, views_remaining FROM pastes')) {
        return { rows: state.pendingPaste ? [{ ...state.pendingPaste }] : [] };
      }
      if (sql.includes('SELECT version FROM sync_tombstones')) {
        return { rows: state.pendingTombstone === null ? [] : [{ version: state.pendingTombstone }] };
      }
      if (sql.includes('INSERT INTO pastes')) {
        state.pendingPaste = { version: args![8], content: args![1], views_remaining: args![7] };
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('DELETE FROM sync_tombstones')) { state.pendingTombstone = null; return { rows: [], rowCount: 1 }; }
      if (sql.includes('UPDATE pastes')) {
        if (!state.pendingPaste) return { rows: [], rowCount: 0 };
        state.pendingPaste = { ...state.pendingPaste, views_remaining: args![0], version: args![1] };
        return { rows: [{ id: args![2] }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO sync_tombstones')) { state.pendingTombstone = args![3]; return { rows: [], rowCount: 1 }; }
      if (sql.includes('DELETE FROM pastes')) { state.pendingPaste = null; return { rows: [], rowCount: 1 }; }
      throw new Error('Unexpected synthetic PG SQL');
    })
  };
  return state;
}

function d1Memory(order: string[], options: { fail?: boolean } = {}) {
  const row = { status: 'PROCESSING', locked_at: 100 as number | null, retry_count: 1 };
  const calls: string[] = [];
  const adapter = {
    async updateOutboxStatus(sequenceId: number, status: string) {
      order.push('D1_ACK');
      calls.push(`${sequenceId}:${status}`);
      if (options.fail) throw new Error('synthetic D1 statement failure');
      row.status = status; row.locked_at = null;
    }
  };
  return { row, calls, adapter };
}

const env = { ENVIRONMENT: 'staging' } as any;
const context = (): OutboxDiagnosticContext => ({ sequenceId: 73, operation: 'CREATE', retryCount: 1, staging: true });

describe('PostgreSQL transaction and D1 terminal boundary', () => {
  let logs: string[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logs = [];
    logSpy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    errorSpy = vi.spyOn(console, 'error').mockImplementation((line: unknown) => { logs.push(String(line)); });
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { logSpy.mockRestore(); errorSpy.mockRestore(); warnSpy.mockRestore(); });
  const markers = (logs: string[]) => logs.map(line => JSON.parse(line).event);

  it('COMMIT then D1 DONE clears the lease in the expected order', async () => {
    const pg = pgMemory();
    const d1 = d1Memory(pg.order);
    expect(await processD1OutboxEvent(event, env, d1.adapter as any, new PostgresAdapter('synthetic'), context())).toBe('DONE');
    expect(pg.order.indexOf('D1_ACK')).toBeGreaterThan(pg.order.indexOf('COMMIT'));
    expect(d1.row).toMatchObject({ status: 'DONE', locked_at: null });
    expect(pg.paste).toMatchObject({ version: 1, content: 'synthetic-payload' });
    expect(markers(logs)).toContain('pg_commit_succeeded');
    expect(markers(logs)).toContain('d1_ack_succeeded');
  });

  it('COMMIT success plus failed D1 statement remains PROCESSING and retries idempotently', async () => {
    const pg = pgMemory();
    const options = { fail: true };
    const d1 = d1Memory(pg.order, options);
    const adapter = new PostgresAdapter('synthetic');
    const first = context();
    await expect(processD1OutboxEvent(event, env, d1.adapter as any, adapter, first)).rejects.toThrow('synthetic D1 statement failure');
    expect(first.stage).toBe('d1_ack');
    expect(pg.paste?.version).toBe(1);
    expect(d1.row).toMatchObject({ status: 'PROCESSING', locked_at: 100 });
    expect(markers(logs)).toContain('pg_commit_succeeded');
    expect(markers(logs)).not.toContain('d1_ack_succeeded');
    options.fail = false;
    expect(await processD1OutboxEvent(event, env, d1.adapter as any, adapter, context())).toBe('DONE');
    expect(d1.row).toMatchObject({ status: 'DONE', locked_at: null });
    expect(pg.order.filter(item => item.includes('INSERT INTO pastes'))).toHaveLength(1);
  });

  it('ambiguous COMMIT cannot be called uncommitted, and retry accepts an already committed version', async () => {
    const options: { commitFailure?: 'before' | 'after' } = { commitFailure: 'after' };
    const pg = pgMemory(options);
    const d1 = d1Memory(pg.order);
    const adapter = new PostgresAdapter('synthetic');
    const first = context();
    await expect(processD1OutboxEvent(event, env, d1.adapter as any, adapter, first)).rejects.toThrow('synthetic ambiguous COMMIT');
    expect(first.stage).toBe('pg_commit');
    expect(d1.row.status).toBe('PROCESSING');
    expect(pg.paste?.version).toBe(1); // Simulated server commit before transport rejection.
    expect(markers(logs)).not.toContain('pg_commit_succeeded');
    options.commitFailure = undefined;
    expect(await processD1OutboxEvent(event, env, d1.adapter as any, adapter, context())).toBe('DONE');
    expect(pg.order.filter(item => item.includes('INSERT INTO pastes'))).toHaveLength(1);
  });

  it('a post-COMMIT close error is classified as disconnect and currently prevents D1 ACK', async () => {
    const options: { disconnectFailureOn?: number } = { disconnectFailureOn: 2 };
    const pg = pgMemory(options);
    const d1 = d1Memory(pg.order);
    const adapter = new PostgresAdapter('synthetic');
    const first = context();
    await expect(processD1OutboxEvent(event, env, d1.adapter as any, adapter, first)).rejects.toThrow('synthetic disconnect failure');
    expect(first.stage).toBe('pg_disconnect');
    expect(pg.order.indexOf('COMMIT')).toBeGreaterThan(-1);
    expect(pg.paste?.version).toBe(1);
    expect(markers(logs)).toContain('pg_commit_succeeded');
    expect(d1.calls).toEqual([]);
    options.disconnectFailureOn = undefined;
    expect(await processD1OutboxEvent(event, env, d1.adapter as any, adapter, context())).toBe('DONE');
    expect(pg.order.filter(item => item.includes('INSERT INTO pastes'))).toHaveLength(1);
  });

  it('rejects a zero-row D1 acknowledgment when the exact row is still PROCESSING', async () => {
    pgMemory();
    const statement = {
      bind: vi.fn().mockReturnThis(),
      run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } }),
      first: vi.fn().mockResolvedValue({ status: 'PROCESSING', locked_at: 100, retry_count: 1 })
    };
    const db = { prepare: vi.fn().mockReturnValue(statement) } as any;
    await expect(processD1OutboxEvent(event, env, new D1Adapter(db), new PostgresAdapter('synthetic'), context()))
      .rejects.toThrow('Outbox acknowledgment conflict or missing row');
    expect(statement.run).toHaveBeenCalledTimes(1);
    expect(statement.first).toHaveBeenCalledTimes(1);
    expect(markers(logs)).not.toContain('d1_ack_succeeded');
  });

  it('rejects a fence change after successful preflight without applying SQL or acknowledging D1', async () => {
    const pg = pgMemory({ fenceFailure: true });
    const d1 = d1Memory(pg.order);
    const ctx = context();
    await expect(processD1OutboxEvent(event, env, d1.adapter as any, new PostgresAdapter('synthetic'), ctx))
      .rejects.toThrow(/Epoch mismatch or database is not STANDBY/);
    expect(ctx.stage).toBe('pg_authority');
    expect(pg.order).toContain('ROLLBACK');
    expect(pg.order).not.toContain('COMMIT');
    expect(pg.order.some(item => item.includes('INSERT INTO pastes'))).toBe(false);
    expect(d1.calls).toEqual([]);
    expect(d1.row.status).toBe('PROCESSING');
  });

  it('sequential duplicate CREATE, UPDATE_VIEWS, and DELETE deliveries are idempotent', async () => {
    const pg = pgMemory();
    const d1 = d1Memory(pg.order);
    const adapter = new PostgresAdapter('synthetic');
    const update = { ...event, sequence_id: 74, operation: 'UPDATE_VIEWS', paste_version: 2,
      payload: { views_remaining: 4 } };
    const deletion = { ...event, sequence_id: 75, operation: 'DELETE', paste_version: 3, payload: {} };
    for (const item of [event, event, update, update, deletion, deletion]) {
      expect(await processD1OutboxEvent(item, env, d1.adapter as any, adapter, context())).toBe('DONE');
    }
    expect(pg.order.filter(item => item.includes('INSERT INTO pastes'))).toHaveLength(1);
    expect(pg.order.filter(item => item.includes('UPDATE pastes'))).toHaveLength(1);
    expect(pg.order.filter(item => item.includes('INSERT INTO sync_tombstones'))).toHaveLength(1);
    expect(pg.paste).toBeNull();
    expect(pg.tombstone).toBe(3);
  });
});
