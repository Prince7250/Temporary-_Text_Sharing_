import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import { processD1OutboxEvent } from '../services/outbox-sweeper';
import { emitOutboxDiagnostic, validatedSqlstate, type OutboxDiagnosticContext } from '../utils/outbox-diagnostics';
import worker from '../index';

const harness = vi.hoisted(() => ({ client: null as any }));
vi.mock('pg', () => ({ Client: vi.fn().mockImplementation(() => harness.client) }));

const secret = 'postgres://hidden-user:hidden-password@hidden-host/private';
const pasteContent = 'PRIVATE_PASTE_SENTINEL';
const baseEvent = {
  source: 'D1', sequence_id: 34, operation: 'CREATE', pasteId: 'secret-paste-id',
  payload: { id: 'secret-paste-id', content: pasteContent, created_at: 1, expires_at: null,
    password_hash: 'PRIVATE_HASH_SENTINEL', password_salt: 'PRIVATE_SALT_SENTINEL',
    max_views: null, views_remaining: null },
  epoch: 5, paste_version: 1, timestamp: 1000
};

function context(staging = true): OutboxDiagnosticContext {
  return { sequenceId: 34, operation: 'CREATE', retryCount: 5, staging };
}

function defaultQuery(sql: string) {
  if (sql.includes('SELECT * FROM system_state')) return { rows: [{ epoch: 5, status: 'STANDBY' }] };
  if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 5, status: 'STANDBY' }] };
  if (sql.includes('SELECT version')) return { rows: [] };
  return { rows: [], rowCount: 1 };
}

describe('outbox diagnostics are isolated from processing', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let adapter: PostgresAdapter;

  beforeEach(() => {
    harness.client = {
      connect: vi.fn().mockResolvedValue(undefined),
      query: vi.fn(async (sql: string) => defaultQuery(sql)),
      end: vi.fn().mockResolvedValue(undefined)
    };
    adapter = new PostgresAdapter(secret);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  function records() {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls]
      .map(call => JSON.parse(String(call[0])) as Record<string, unknown>);
  }

  function assertNoSecrets() {
    const serialized = JSON.stringify([...logSpy.mock.calls, ...errorSpy.mock.calls, ...warnSpy.mock.calls]);
    for (const forbidden of [secret, pasteContent, 'PRIVATE_HASH_SENTINEL', 'PRIVATE_SALT_SENTINEL', 'secret-paste-id']) {
      expect(serialized).not.toContain(forbidden);
    }
  }

  it('marks a connection failure before authority or BEGIN', async () => {
    const ctx = context();
    const failure = Object.assign(new Error(secret), { code: '08006' });
    harness.client.connect.mockRejectedValue(failure);
    await expect(adapter.getAuthorityState(ctx)).rejects.toBe(failure);
    expect(ctx.stage).toBe('pg_connect');
    expect(ctx.connectionPhase).toBe('preflight');
    expect(harness.client.query).not.toHaveBeenCalled();
    emitOutboxDiagnostic('outbox_event_failed', ctx, failure);
    expect(records().map(r => r.event)).toEqual(['pg_connect_started', 'outbox_event_failed']);
    expect(records().at(-1)).toMatchObject({ error_category: 'pg_connection_error', sqlstate: '08006' });
    assertNoSecrets();
  });

  it('distinguishes preliminary authority and fenced authority failures', async () => {
    const preflight = context();
    const failure = Object.assign(new Error(secret), { code: '42501' });
    harness.client.query.mockRejectedValueOnce(failure);
    await expect(adapter.getAuthorityState(preflight)).rejects.toBe(failure);
    expect(preflight).toMatchObject({ stage: 'pg_authority', connectionPhase: 'preflight' });
    expect(records().some(r => r.event === 'pg_authority_succeeded')).toBe(false);

    harness.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT 1 FROM system_state')) throw failure;
      return defaultQuery(sql);
    });
    const fence = context();
    await expect(adapter.applyOutboxEvent(baseEvent, fence)).rejects.toBe(failure);
    expect(fence).toMatchObject({ stage: 'pg_authority', connectionPhase: 'fence' });
    expect(harness.client.query.mock.calls.map((c: any[]) => c[0])).toContain('ROLLBACK');
    assertNoSecrets();
  });

  it('marks BEGIN failure without an event write or rollback', async () => {
    const failure = new Error(secret);
    harness.client.query.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN') throw failure;
      return defaultQuery(sql);
    });
    const ctx = context();
    await expect(adapter.applyOutboxEvent(baseEvent, ctx)).rejects.toBe(failure);
    expect(ctx.stage).toBe('pg_begin');
    expect(harness.client.query.mock.calls.map((c: any[]) => c[0])).toEqual(['BEGIN']);
    assertNoSecrets();
  });

  it('rolls back event SQL failure and preserves the apply stage', async () => {
    const failure = Object.assign(new Error(secret), { code: '23505' });
    harness.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO pastes')) throw failure;
      return defaultQuery(sql);
    });
    const ctx = context();
    await expect(adapter.applyOutboxEvent(baseEvent, ctx)).rejects.toBe(failure);
    expect(ctx.stage).toBe('pg_apply');
    const queries = harness.client.query.mock.calls.map((c: any[]) => c[0]);
    expect(queries.at(-1)).toBe('ROLLBACK');
    expect(queries).not.toContain('COMMIT');
    assertNoSecrets();
  });

  it('reports COMMIT failure as unknown and never emits commit success', async () => {
    const failure = Object.assign(new Error(secret), { code: '08006' });
    harness.client.query.mockImplementation(async (sql: string) => {
      if (sql === 'COMMIT') throw failure;
      return defaultQuery(sql);
    });
    const ctx = context();
    await expect(adapter.applyOutboxEvent(baseEvent, ctx)).rejects.toBe(failure);
    expect(ctx.stage).toBe('pg_commit');
    emitOutboxDiagnostic('outbox_event_failed', ctx, failure);
    expect(records()).toContainEqual(expect.objectContaining({ event: 'outbox_event_failed', outcome: 'unknown', error_category: 'pg_commit_outcome_unknown' }));
    expect(records().some(r => r.event === 'pg_commit_succeeded')).toBe(false);
    expect(harness.client.query.mock.calls.map((c: any[]) => c[0]).at(-1)).toBe('COMMIT');
    assertNoSecrets();
  });

  it('preserves the original failure when rollback and disconnect also fail', async () => {
    const original = Object.assign(new Error(secret), { code: '23505' });
    const rollback = Object.assign(new Error('PRIVATE_ROLLBACK_SENTINEL'), { code: '42501' });
    harness.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO pastes')) throw original;
      if (sql === 'ROLLBACK') throw rollback;
      return defaultQuery(sql);
    });
    harness.client.end.mockRejectedValue(new Error('PRIVATE_CLOSE_SENTINEL'));
    const ctx = context();
    await expect(adapter.applyOutboxEvent(baseEvent, ctx)).rejects.toBe(original);
    expect(ctx.stage).toBe('pg_apply');
    emitOutboxDiagnostic('outbox_event_failed', ctx, original);
    expect(records()).toContainEqual(expect.objectContaining({ event: 'pg_rollback_failed', original_failure_stage: 'pg_apply', sqlstate: '42501' }));
    expect(records()).toContainEqual(expect.objectContaining({ event: 'outbox_event_failed', stage: 'pg_apply', sqlstate: '23505' }));
    const serialized = JSON.stringify([...logSpy.mock.calls, ...errorSpy.mock.calls]);
    for (const forbidden of ['PRIVATE_ROLLBACK_SENTINEL', 'PRIVATE_CLOSE_SENTINEL']) expect(serialized).not.toContain(forbidden);
    assertNoSecrets();
  });

  it('marks D1 acknowledgement failure after the actual PostgreSQL COMMIT', async () => {
    const order: string[] = [];
    harness.client.query.mockImplementation(async (sql: string) => {
      order.push(sql);
      return defaultQuery(sql);
    });
    const d1 = { updateOutboxStatus: vi.fn(async () => { order.push('D1_ACK'); throw new Error(secret); }) };
    const ctx = context();
    await expect(processD1OutboxEvent(baseEvent, { ENVIRONMENT: 'staging' } as any, d1 as any, adapter, ctx)).rejects.toThrow();
    expect(order.indexOf('COMMIT')).toBeGreaterThan(-1);
    expect(order.indexOf('D1_ACK')).toBeGreaterThan(order.indexOf('COMMIT'));
    expect(d1.updateOutboxStatus).toHaveBeenCalledWith(34, 'DONE');
    expect(ctx.stage).toBe('d1_ack');
    expect(records().map(r => r.event)).toContain('pg_commit_succeeded');
    expect(records().map(r => r.event)).toContain('d1_ack_started');
    expect(records().map(r => r.event)).not.toContain('d1_ack_succeeded');
    assertNoSecrets();
  });

  it('rejects arbitrary codes and raw errors, and suppresses verbose events in production', () => {
    expect(validatedSqlstate({ code: '42501' })).toBe('42501');
    expect(validatedSqlstate({ code: 'EPIPE' })).toBeUndefined();
    expect(validatedSqlstate({ code: 'ECONNRESET' })).toBeUndefined();
    expect(validatedSqlstate({ code: '42p01' })).toBeUndefined();
    expect(validatedSqlstate({ get code() { throw new Error(secret); } })).toBeUndefined();
    const ctx = context(false);
    emitOutboxDiagnostic('pg_connect_started', ctx);
    emitOutboxDiagnostic('pg_connect_succeeded', ctx);
    expect(logSpy).not.toHaveBeenCalled();
    ctx.stage = 'pg_connect';
    emitOutboxDiagnostic('outbox_event_failed', ctx, Object.assign(new Error(secret), { code: 'EPIPE' }));
    expect(records()).toContainEqual(expect.objectContaining({ event: 'outbox_event_failed', error_category: 'pg_connection_error' }));
    expect(records().at(-1)).not.toHaveProperty('sqlstate');
    assertNoSecrets();
  });

  it('does not let a throwing logger alter a successful transaction', async () => {
    logSpy.mockImplementation(() => { throw new Error(secret); });
    const result = await adapter.applyOutboxEvent(baseEvent, context());
    expect(result).toBe('ACK');
    expect(harness.client.query.mock.calls.map((c: any[]) => c[0])).toContain('COMMIT');
  });

  it('does not echo an unrecognized operation or paste identifier', async () => {
    const result = await adapter.applyOutboxEvent({ ...baseEvent, operation: 'PRIVATE_OPERATION_SENTINEL' }, context());
    expect(result).toBe('QUARANTINE');
    expect(harness.client.query).not.toHaveBeenCalled();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('PRIVATE_OPERATION_SENTINEL');
    assertNoSecrets();
  });

  it('sanitizes scheduled sweep errors and continues scheduled handling', async () => {
    const authoritySpy = vi.spyOn(D1Adapter.prototype, 'getAuthorityState')
      .mockRejectedValueOnce(new Error(secret))
      .mockResolvedValue({ id: 1, epoch: 5, primary_db: 'D1', status: 'PRIMARY', updated_at: 1 });
    try {
      await worker.scheduled({} as any, {
        DB: {}, HYPERDRIVE: { connectionString: secret },
        ENVIRONMENT: 'staging', SCHEDULED_DIAGNOSTICS_ENABLED: 'true',
        PRIVATE_CHAT_ENABLED: 'false'
      } as any, {} as any);
      const scheduled = errorSpy.mock.calls.map(call => String(call[0]))
        .find(line => line.includes('scheduled_sweep_failed'));
      expect(scheduled).toBeDefined();
      expect(JSON.parse(scheduled!)).toMatchObject({ event: 'scheduled_sweep_failed', error_category: 'outbox_processing_error' });
      expect(scheduled).not.toContain(secret);
      expect(records()).toContainEqual(expect.objectContaining({
        component: 'scheduled-handler', event: 'scheduled_stage_completed', stage: 'reconciliation'
      }));
    } finally {
      authoritySpy.mockRestore();
    }
  });
});
