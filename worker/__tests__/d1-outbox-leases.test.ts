import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';
import { runOutboxSweeper } from '../services/outbox-sweeper';
import worker from '../index';

type Row = {
  sequence_id: number;
  status: string;
  locked_at: number | null;
  retry_count: number;
  operation: string;
  paste_id: string;
  payload: string;
  epoch: number;
  version: number;
  created_at: number;
};

function row(sequenceId: number, status = 'PENDING', lockedAt: number | null = null): Row {
  return {
    sequence_id: sequenceId, status, locked_at: lockedAt, retry_count: 0,
    operation: 'CREATE', paste_id: `synthetic-${sequenceId}`, payload: '{}',
    epoch: 5, version: 1, created_at: 1
  };
}

/** Strict SQL-binding-aware double for the concrete D1Adapter, without a remote D1 call. */
function d1Double(rows: Row[], options: { ackFailure?: boolean } = {}) {
  const claims: Array<{ sql: string; bindings: unknown[] }> = [];
  const acknowledgments: Array<{ sql: string; bindings: unknown[]; changes: number }> = [];
  const db = {
    prepare(sql: string) {
      if (/SELECT \* FROM system_state WHERE id = 1/.test(sql)) {
        return { first: async () => ({ id: 1, epoch: 5, primary_db: 'D1', status: 'PRIMARY' }) };
      }
      if (/SELECT status, locked_at, retry_count FROM sync_outbox/.test(sql)) {
        return { bind: (sequenceId: number) => ({ first: async () => rows.find(r => r.sequence_id === sequenceId) ?? null }) };
      }
      if (/SELECT 1 AS owned FROM sync_outbox/.test(sql)) {
        return { bind: (sequenceId: number, lockedAt: number, retryCount: number, threshold: number) => ({
          first: async () => {
            const target = rows.find(r => r.sequence_id === sequenceId);
            return target?.status === 'PROCESSING' && target.locked_at === lockedAt &&
              target.retry_count === retryCount && lockedAt > threshold ? { owned: 1 } : null;
          }
        }) };
      }
      if (/UPDATE sync_outbox/.test(sql) && /RETURNING \*/.test(sql)) {
        // These assertions enforce the actual eligibility, limit, and mutation clauses.
        expect(sql).toMatch(/status = 'PENDING'/);
        expect(sql).toMatch(/candidate.status = 'PROCESSING' AND candidate.locked_at < \?/);
        expect(sql).toMatch(/NOT EXISTS[\s\S]*older.paste_id = candidate.paste_id/);
        expect(sql).toMatch(/ORDER BY sequence_id ASC\s+LIMIT \?/);
        expect(sql).toMatch(/retry_count = retry_count \+ 1/);
        expect(sql).toMatch(/SET status = 'PROCESSING', locked_at = \?/);
        return {
          bind(...bindings: unknown[]) {
            claims.push({ sql, bindings });
            return {
              async all() {
                expect(bindings).toHaveLength(3);
                const [now, expiryThreshold, limit] = bindings as number[];
                const eligible = rows
                  .filter(r => (r.status === 'PENDING' || (r.status === 'PROCESSING' && r.locked_at !== null && r.locked_at < expiryThreshold)) &&
                    !rows.some(older => older.paste_id === r.paste_id && older.sequence_id < r.sequence_id &&
                      (older.status === 'PENDING' || older.status === 'PROCESSING')))
                  .sort((a, b) => a.sequence_id - b.sequence_id)
                  .slice(0, limit);
                for (const selected of eligible) {
                  selected.status = 'PROCESSING';
                  selected.locked_at = now;
                  selected.retry_count += 1;
                }
                return { results: eligible.map(r => ({ ...r })) };
              }
            };
          }
        };
      }
      if (/UPDATE sync_outbox/.test(sql) && /SET status = \?, locked_at = NULL/.test(sql)) {
        expect(sql).toMatch(/WHERE sequence_id = \?/);
        const claimedLease = /status = 'PROCESSING' AND locked_at = \? AND retry_count = \?/.test(sql);
        if (!claimedLease) expect(sql).toMatch(/status = 'PENDING' AND locked_at IS NULL/);
        return {
          bind(...bindings: unknown[]) {
            return {
              async run() {
                if (options.ackFailure) throw new Error('synthetic D1 statement failure');
                const [status, sequenceId] = bindings as [string, number];
                const target = rows.find(r => r.sequence_id === sequenceId);
                const matches = target && (claimedLease
                  ? target.status === 'PROCESSING' && target.locked_at === bindings[2] && target.retry_count === bindings[3] &&
                    target.locked_at !== null && typeof bindings[4] === 'number' && target.locked_at > bindings[4]
                  : target.status === 'PENDING' && target.locked_at === null);
                if (matches) {
                  target.status = status;
                  target.locked_at = null;
                }
                const changes = matches ? 1 : 0;
                acknowledgments.push({ sql, bindings, changes });
                return { success: true, meta: { changes } };
              }
            };
          }
        };
      }
      throw new Error('Unexpected D1 SQL in isolated test');
    }
  };
  return { db: db as unknown as D1Database, rows, claims, acknowledgments };
}

describe('concrete D1 outbox lease contract', () => {
  const createAuthoritySpy = () => vi.spyOn(PostgresAdapter.prototype, 'getAuthorityState').mockResolvedValue({
    id: 1, epoch: 5, primary_db: 'D1', status: 'STANDBY', updated_at: 1
  });
  const createApplySpy = () => vi.spyOn(PostgresAdapter.prototype, 'applyOutboxEvent').mockResolvedValue('ACK');
  let authority: ReturnType<typeof createAuthoritySpy>;
  let apply: ReturnType<typeof createApplySpy>;
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    authority = createAuthoritySpy();
    apply = createApplySpy();
  });
  afterEach(() => { authority.mockRestore(); apply.mockRestore(); vi.restoreAllMocks(); });

  it('passes the sweeper 30-second threshold and one-row limit to concrete SQL', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const double = d1Double([row(1)]);
    await runOutboxSweeper({ DB: double.db, HYPERDRIVE: { connectionString: 'synthetic' }, ENVIRONMENT: 'staging' } as any);
    expect(double.claims[0].bindings).toEqual([100, 70, 1]);
    expect(double.rows[0]).toMatchObject({ status: 'DONE', locked_at: null, retry_count: 1 });
    expect(double.acknowledgments[0]).toMatchObject({ bindings: ['DONE', 1, 100, 1, 70], changes: 1 });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('claims PENDING and strictly expired PROCESSING rows, excluding current leases and terminal states', async () => {
    const double = d1Double([
      row(6, 'QUARANTINED'), row(5, 'DONE'), row(4, 'PROCESSING', 71),
      row(3, 'PROCESSING', 70), row(2, 'PROCESSING', 69), row(1)
    ]);
    const adapter = new D1Adapter(double.db);
    expect((await adapter.acquireOutboxLeases(100, 30, 50)).map(r => r.sequence_id)).toEqual([1, 2]);
    expect(double.claims[0].bindings).toEqual([100, 70, 50]);
    expect(double.rows.find(r => r.sequence_id === 1)).toMatchObject({ status: 'PROCESSING', locked_at: 100, retry_count: 1 });
    expect(double.rows.find(r => r.sequence_id === 2)).toMatchObject({ status: 'PROCESSING', locked_at: 100, retry_count: 1 });
    expect(double.rows.filter(r => r.retry_count > 0).map(r => r.sequence_id)).toEqual([2, 1]);
    expect((await adapter.acquireOutboxLeases(129, 30, 50)).map(r => r.sequence_id)).toEqual([3, 4]);
    expect(double.rows.find(r => r.sequence_id === 1)?.retry_count).toBe(1);
    expect((await adapter.acquireOutboxLeases(131, 30, 50)).map(r => r.sequence_id)).toEqual([1, 2]);
    expect(double.rows.find(r => r.sequence_id === 1)).toMatchObject({ locked_at: 131, retry_count: 2 });
  });

  it('caps a sorted eligible batch at 50', async () => {
    const double = d1Double(Array.from({ length: 65 }, (_, index) => row(65 - index)));
    const claimed = await new D1Adapter(double.db).acquireOutboxLeases(100, 30, 50);
    expect(claimed).toHaveLength(50);
    expect(claimed.map(r => r.sequence_id)).toEqual(Array.from({ length: 50 }, (_, index) => index + 1));
    expect(double.rows.filter(r => r.status === 'PROCESSING')).toHaveLength(50);
    expect(double.rows.filter(r => r.status === 'PENDING')).toHaveLength(15);
  });

  it('handles empty results without a status change', async () => {
    const double = d1Double([row(1, 'DONE')]);
    expect(await new D1Adapter(double.db).acquireOutboxLeases(100, 30, 50)).toEqual([]);
    expect(double.acknowledgments).toEqual([]);
  });

  it('surfaces a failed terminal statement and leaves an expired lease recoverable', async () => {
    const double = d1Double([row(1)], { ackFailure: true });
    const adapter = new D1Adapter(double.db);
    await adapter.acquireOutboxLeases(100, 30, 50);
    await expect(adapter.updateOutboxStatus(1, 'DONE')).rejects.toThrow('synthetic D1 statement failure');
    expect(double.rows[0]).toMatchObject({ status: 'PROCESSING', locked_at: 100 });
    expect((await adapter.acquireOutboxLeases(131, 30, 50)).map(r => r.sequence_id)).toEqual([1]);
  });

  it('reclaims through the sweeper after a successful apply but failed concrete D1 ACK', async () => {
    let clock = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const options = { ackFailure: true };
    const double = d1Double([row(1)], options);
    await expect(runOutboxSweeper(envFor(double.db))).rejects.toThrow('Outbox sweep completed with 1 failures.');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(double.rows[0]).toMatchObject({ status: 'PROCESSING', locked_at: 100, retry_count: 1 });
    clock = 131_000;
    options.ackFailure = false;
    await runOutboxSweeper(envFor(double.db));
    expect(apply).toHaveBeenCalledTimes(2);
    expect(double.rows[0]).toMatchObject({ status: 'DONE', locked_at: null, retry_count: 2 });
  });

  it('rejects a missing zero-row acknowledgment without inventing a terminal classification', async () => {
    const double = d1Double([]);
    await expect(new D1Adapter(double.db).updateOutboxStatus(999, 'DONE')).rejects.toThrow(/conflict or missing row/);
    expect(double.acknowledgments[0].changes).toBe(0);
    expect(double.rows).toEqual([]);
  });

  it('rejects ambiguous D1 result metadata instead of reporting a terminal state', async () => {
    for (const result of [{ success: true, meta: {} }, { success: false, meta: { changes: 1 } }]) {
      const db = { prepare: () => ({ bind: () => ({ run: async () => result }) }) } as unknown as D1Database;
      await expect(new D1Adapter(db).updateOutboxStatus(1, 'DONE')).rejects.toThrow(/outcome unknown/);
    }
  });

  const queueEvent = {
    version: 1, source: 'D1', sequence_id: 1, operation: 'CREATE',
    pasteId: 'synthetic-1', payload: {}, epoch: 5, paste_version: 1, timestamp: 1000
  };
  const envFor = (db: D1Database) => ({
    DB: db, HYPERDRIVE: { connectionString: 'synthetic' }, ENVIRONMENT: 'staging'
  }) as any;
  const gate = () => {
    let resolve!: (result: 'ACK') => void;
    const promise = new Promise<'ACK'>(r => { resolve = r; });
    return { promise, resolve: () => resolve('ACK') };
  };

  it('direct Queue processing retries while a scheduled claim owns the event, then ACKs the terminal retry', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const double = d1Double([row(1)]);
    const first = gate();
    apply.mockImplementationOnce(async () => first.promise).mockResolvedValue('ACK');
    const sweep = runOutboxSweeper(envFor(double.db));
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(double.rows[0].status).toBe('PROCESSING');
    const ack = vi.fn(); const retry = vi.fn();
    await worker.queue({ messages: [{ body: queueEvent, ack, retry }] } as any, envFor(double.db), {} as any);
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(double.rows[0].status).toBe('PROCESSING');
    first.resolve();
    await sweep;
    expect(apply).toHaveBeenCalledTimes(2);
    expect(double.acknowledgments).toHaveLength(2);
    expect(double.rows[0]).toMatchObject({ status: 'DONE', locked_at: null, retry_count: 1 });
    await worker.queue({ messages: [{ body: queueEvent, ack, retry }] } as any, envFor(double.db), {} as any);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(3);
  });

  it('a scheduled sweep can finish before the direct Queue delivery of the same event', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const double = d1Double([row(1)]);
    await runOutboxSweeper(envFor(double.db));
    expect(double.rows[0].status).toBe('DONE');
    const ack = vi.fn(); const retry = vi.fn();
    await worker.queue({ messages: [{ body: queueEvent, ack, retry }] } as any, envFor(double.db), {} as any);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(double.acknowledgments).toHaveLength(2);
    expect(double.rows[0].retry_count).toBe(1);
  });

  it('an expired lease can be reclaimed while the earlier PostgreSQL attempt is pending', async () => {
    let clock = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const double = d1Double([row(1)]);
    const first = gate();
    apply.mockImplementationOnce(async () => first.promise).mockResolvedValue('ACK');
    const oldSweep = runOutboxSweeper(envFor(double.db));
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    clock = 131_000;
    await runOutboxSweeper(envFor(double.db));
    expect(double.claims.filter(c => c.bindings[0] === 100)[0].bindings).toEqual([100, 70, 1]);
    expect(double.claims.filter(c => c.bindings[0] === 131)[0].bindings).toEqual([131, 101, 1]);
    expect(double.rows[0]).toMatchObject({ status: 'DONE', retry_count: 2, locked_at: null });
    first.resolve();
    await expect(oldSweep).rejects.toThrow('Outbox sweep completed with 1 failures.');
    expect(apply).toHaveBeenCalledTimes(2);
    expect(double.acknowledgments).toHaveLength(1); // Superseded claimant never writes a terminal status.
  });
});
