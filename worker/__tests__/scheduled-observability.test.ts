import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index';
import {
  createScheduledDiagnosticContext, emitScheduledDiagnostic,
  type ScheduledStatusReporter
} from '../utils/scheduled-diagnostics';

const calls = vi.hoisted(() => ({
  order: [] as string[],
  sweep: vi.fn(),
  paste: vi.fn(),
  reconcile: vi.fn(),
  chat: vi.fn()
}));
vi.mock('../services/outbox-sweeper', () => ({ runOutboxSweeper: calls.sweep }));
vi.mock('../services/paste-service', () => ({ cleanupExpired: calls.paste }));
vi.mock('../services/reconciliation-service', () => ({ runReconciliation: calls.reconcile }));
vi.mock('../chat/cleanup', () => ({ cleanupExpiredChatRooms: calls.chat }));

const secret = 'postgres://secret-user:secret-password@private-host/db';
const forbidden = [secret, 'PRIVATE_PASTE_ID', 'PRIVATE_R2_KEY', 'PRIVATE_CONTENT', 'PRIVATE_STACK'];
const env = (chat = true, environment: string | undefined = 'staging', enabled: string | undefined = environment === 'staging' ? 'true' : 'false') => ({
  ENVIRONMENT: environment, SCHEDULED_DIAGNOSTICS_ENABLED: enabled,
  PRIVATE_CHAT_ENABLED: chat ? 'true' : 'false'
}) as any;

describe('scheduled handler diagnostic contract', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let emitted: string[];
  beforeEach(() => {
    emitted = [];
    calls.order.length = 0;
    calls.sweep.mockReset().mockImplementation(async () => { calls.order.push('sweep'); });
    calls.paste.mockReset().mockImplementation(async () => { calls.order.push('paste'); return 0; });
    calls.reconcile.mockReset().mockImplementation(async () => { calls.order.push('reconcile'); return { errors: 0 }; });
    calls.chat.mockReset().mockImplementation(async () => { calls.order.push('chat'); return { deletedRooms: 0, deletedAudioKeys: 0 }; });
    logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => { emitted.push(String(args[0])); });
    errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => { emitted.push(String(args[0])); });
  });
  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });
  const records = () => emitted
    .map(line => JSON.parse(line) as Record<string, any>)
    .filter(record => record.component === 'scheduled-handler');
  const assertPrivate = () => {
    const all = JSON.stringify([...logSpy.mock.calls, ...errorSpy.mock.calls]);
    for (const value of forbidden) expect(all).not.toContain(value);
  };

  it('emits ordered correlated stages and a validated scheduled timestamp', async () => {
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 29, 10) } as any, env(), {} as any);
    expect(calls.order).toEqual(['sweep', 'paste', 'reconcile', 'chat']);
    expect(records().map(r => [r.event, r.stage, r.outcome])).toEqual([
      ['scheduled_started', undefined, undefined],
      ['scheduled_stage_started', 'outbox_sweep', undefined],
      ['scheduled_stage_completed', 'outbox_sweep', 'success'],
      ['scheduled_stage_started', 'paste_cleanup', undefined],
      ['scheduled_stage_completed', 'paste_cleanup', 'success'],
      ['scheduled_stage_started', 'reconciliation', undefined],
      ['scheduled_stage_completed', 'reconciliation', 'success'],
      ['scheduled_stage_started', 'chat_cleanup', undefined],
      ['scheduled_stage_completed', 'chat_cleanup', 'success'],
      ['scheduled_completed', undefined, 'success']
    ]);
    expect(new Set(records().map(r => r.invocation_id)).size).toBe(1);
    expect(records()[0].scheduled_time).toBe('2026-11-29T10:00:00.000Z');
  });

  it('marks feature-disabled Chat skipped without calling it', async () => {
    await worker.scheduled({ scheduledTime: 'PRIVATE_PASTE_ID' } as any, env(false), {} as any);
    expect(calls.order).toEqual(['sweep', 'paste', 'reconcile']);
    expect(records()).toContainEqual(expect.objectContaining({
      event: 'scheduled_stage_completed', stage: 'chat_cleanup', outcome: 'skipped'
    }));
    expect(records().at(-1)).toMatchObject({ event: 'scheduled_completed', outcome: 'success', skip_count: 1 });
    expect(records()[0]).not.toHaveProperty('scheduled_time');
  });

  it.each([
    ['sweep', 'outbox_sweep', 'outbox_processing_error'],
    ['paste', 'paste_cleanup', 'paste_cleanup_error'],
    ['reconcile', 'reconciliation', 'reconciliation_error'],
    ['chat', 'chat_cleanup', 'unexpected_error']
  ] as const)('continues after %s rejection and marks degraded', async (method, stage, category) => {
    const failure = Object.assign(new Error(secret), {
      stack: 'PRIVATE_STACK', cause: new Error('PRIVATE_CONTENT')
    });
    Object.defineProperty(failure, 'code', { get() { throw new Error('PRIVATE_PASTE_ID'); } });
    calls[method].mockImplementation(async () => {
      calls.order.push(method);
      throw failure;
    });
    await worker.scheduled({} as any, env(), {} as any);
    expect(calls.order).toEqual(method === 'sweep'
      ? ['sweep', 'paste', 'chat'] : ['sweep', 'paste', 'reconcile', 'chat']);
    if (method === 'sweep') expect(records()).toContainEqual(expect.objectContaining({
      event: 'scheduled_stage_completed', stage: 'reconciliation', outcome: 'skipped',
      error_category: 'dependency_unavailable'
    }));
    expect(records()).toContainEqual(expect.objectContaining({
      event: 'scheduled_stage_failed', stage, error_category: category
    }));
    expect(records().at(-1)).toMatchObject({ event: 'scheduled_completed', outcome: 'degraded', failure_count: 1 });
    assertPrivate();
  });

  it('marks internally reported failure and skip without changing return flow', async () => {
    calls.paste.mockImplementation(async (_env: unknown, report: ScheduledStatusReporter) => {
      calls.order.push('paste');
      report('partial_failure', 'queue_publish_error');
      return 1;
    });
    calls.reconcile.mockImplementation(async (_env: unknown, report: ScheduledStatusReporter) => {
      calls.order.push('reconcile');
      report('skipped', 'reconciliation_authority_skip');
      return { errors: 0 };
    });
    await worker.scheduled({} as any, env(false), {} as any);
    expect(records()).toContainEqual(expect.objectContaining({
      event: 'scheduled_stage_completed', stage: 'paste_cleanup', outcome: 'partial_failure',
      error_category: 'queue_publish_error'
    }));
    expect(records()).toContainEqual(expect.objectContaining({
      event: 'scheduled_stage_completed', stage: 'reconciliation', outcome: 'skipped',
      error_category: 'reconciliation_authority_skip'
    }));
    expect(records().at(-1)).toMatchObject({ event: 'scheduled_completed', outcome: 'degraded', failure_count: 1, skip_count: 2 });
  });

  it('preserves an unexpected original exception and emits aborted', async () => {
    const original = new Error(secret);
    const target = env();
    Object.defineProperty(target, 'PRIVATE_CHAT_ENABLED', { get() { throw original; } });
    await expect(worker.scheduled({} as any, target, {} as any)).rejects.toBe(original);
    expect(calls.order).toEqual(['sweep', 'paste', 'reconcile']);
    expect(records().at(-1)).toMatchObject({ event: 'scheduled_completed', outcome: 'aborted' });
    assertPrivate();
  });

  it('does not let throwing loggers affect any stage or exception identity', async () => {
    logSpy.mockImplementation(() => { throw new Error(secret); });
    errorSpy.mockImplementation(() => { throw new Error(secret); });
    await expect(worker.scheduled({} as any, env(), {} as any)).resolves.toBeUndefined();
    expect(calls.order).toEqual(['sweep', 'paste', 'reconcile', 'chat']);
    const original = new Error('PRIVATE_CONTENT');
    const target = env();
    Object.defineProperty(target, 'PRIVATE_CHAT_ENABLED', { get() { throw original; } });
    await expect(worker.scheduled({} as any, target, {} as any)).rejects.toBe(original);
  });

  it('never emits new scheduled records in production', async () => {
    calls.paste.mockImplementation(async () => {
      calls.order.push('paste');
      throw new Error(secret);
    });
    await worker.scheduled({} as any, env(true, 'production'), {} as any);
    expect(calls.order).toEqual(['sweep', 'paste', 'reconcile', 'chat']);
    expect(records()).toEqual([]);
    assertPrivate();
  });

  it.each([
    ['staging', 'false'],
    ['production', 'true'],
    ['production', 'false'],
    [null, 'true'],
    ['unexpected', 'true'],
    ['staging', null],
    ['staging', 'TRUE']
  ])('fails closed for environment=%s diagnostics=%s', async (environment, enabled) => {
    await worker.scheduled({} as any, env(true, environment as any, enabled as any), {} as any);
    expect(calls.order).toEqual(['sweep', 'paste', 'reconcile', 'chat']);
    expect(records()).toEqual([]);
  });

  it('fails closed when either gate value is missing', async () => {
    const missingEnvironment = env();
    delete missingEnvironment.ENVIRONMENT;
    await worker.scheduled({} as any, missingEnvironment, {} as any);
    expect(records()).toEqual([]);
    calls.order.length = 0;
    const missingFlag = env();
    delete missingFlag.SCHEDULED_DIAGNOSTICS_ENABLED;
    await worker.scheduled({} as any, missingFlag, {} as any);
    expect(calls.order).toEqual(['sweep', 'paste', 'reconcile', 'chat']);
    expect(records()).toEqual([]);
  });

  it('continues normal stages when diagnostic context initialization fails', async () => {
    const random = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => { throw new Error(secret); });
    const now = vi.spyOn(Date, 'now').mockImplementation(() => { throw new Error('PRIVATE_STACK'); });
    try {
      await expect(worker.scheduled({} as any, env(), {} as any)).resolves.toBeUndefined();
      expect(calls.order).toEqual(['sweep', 'paste', 'reconcile', 'chat']);
      expect(records()).toEqual([]);
    } finally {
      random.mockRestore();
      now.mockRestore();
    }
  });

  it('rejects malformed fields and throwing controller properties', () => {
    const controller = { get scheduledTime() { throw new Error(secret); } };
    const context = createScheduledDiagnosticContext(true, controller);
    emitScheduledDiagnostic('scheduled_stage_failed', context, {
      stage: 'PRIVATE_PASTE_ID' as any,
      errorCategory: 'PRIVATE_CONTENT' as any,
      outcome: 'PRIVATE_STACK' as any
    });
    expect(records()[0]).not.toHaveProperty('stage');
    expect(records()[0]).not.toHaveProperty('error_category');
    expect(records()[0]).not.toHaveProperty('outcome');
    expect(records()[0]).not.toHaveProperty('scheduled_time');
    assertPrivate();
  });
});
