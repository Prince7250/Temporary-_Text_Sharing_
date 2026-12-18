import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  claims: [] as any[], ack: vi.fn(), abort: vi.fn(), apply: vi.fn(),
  authority: vi.fn(), owns: vi.fn(async () => true), claim: vi.fn()
}));
vi.mock('../db/d1', () => ({ D1Adapter: class {
  getAuthorityState = async () => ({ epoch: 5, status: 'PRIMARY' });
  acquireOutboxLeases = state.claim;
  ownsOutboxLease = state.owns;
  updateOutboxStatus = state.ack;
} }));
vi.mock('../db/postgres', () => ({ PostgresAdapter: class {
  getAuthorityState = state.authority;
  applyOutboxEvent = state.apply;
  abortActiveClients = state.abort;
} }));

import { processD1OutboxEvent, runOutboxSweeper } from '../services/outbox-sweeper';

const row = { sequence_id: 103, operation: 'CREATE', paste_id: 'synthetic',
  payload: '{}', epoch: 5, version: 1, created_at: 1, locked_at: 100, retry_count: 1 };
const env = { DB: {}, HYPERDRIVE: { connectionString: 'synthetic' }, ENVIRONMENT: 'staging' } as any;

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('bounded outbox execution', () => {
  it('claims one event and aborts a never-resolving authority request before the lease expires', async () => {
    vi.useFakeTimers();
    state.claim.mockResolvedValue([row]);
    state.authority.mockImplementation(() => new Promise(() => {}));
    const work = runOutboxSweeper(env);
    const rejection = expect(work).rejects.toThrow('Outbox sweep completed with 1 failures');
    await vi.advanceTimersByTimeAsync(25001);
    await rejection;
    expect(state.claim).toHaveBeenCalledWith(expect.any(Number), 30, 1);
    expect(state.abort).toHaveBeenCalledOnce();
    expect(state.ack).not.toHaveBeenCalled();
  });

  it('does not apply PostgreSQL SQL after the guarded D1 lease is lost', async () => {
    state.authority.mockResolvedValue({ epoch: 5, status: 'STANDBY' });
    await expect(processD1OutboxEvent({ ...row, pasteId: 'synthetic' }, env,
      {} as any, { getAuthorityState: state.authority, applyOutboxEvent: state.apply } as any,
      undefined, { lockedAt: 100, retryCount: 1 }, async () => false))
      .rejects.toThrow('Outbox lease lost');
    expect(state.apply).not.toHaveBeenCalled();
    expect(state.ack).not.toHaveBeenCalled();
  });
});
