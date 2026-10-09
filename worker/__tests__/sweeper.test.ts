import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runOutboxSweeper } from '../services/outbox-sweeper';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';

vi.mock('../db/d1');
vi.mock('../db/postgres');

describe('Outbox Sweeper', () => {
  let mockEnv: any;
  let mockD1Adapter: any;
  let mockPgAdapter: any;

  beforeEach(() => {
    mockEnv = { DB: {}, HYPERDRIVE: { connectionString: 'mock' } };
    
    mockD1Adapter = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 1, status: 'PRIMARY' }),
      acquireOutboxLeases: vi.fn().mockResolvedValue([]),
      updateOutboxStatus: vi.fn().mockResolvedValue({})
    };
    (D1Adapter as any).mockImplementation(() => mockD1Adapter);

    mockPgAdapter = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 1, status: 'STANDBY' }),
      applyOutboxEvent: vi.fn().mockResolvedValue('ACK')
    };
    (PostgresAdapter as any).mockImplementation(() => mockPgAdapter);
  });

  const makeEvent = (seq: number) => ({
    sequence_id: seq, operation: 'CREATE', paste_id: 'p1', payload: '{}', epoch: 1, version: 1, created_at: 1000
  });

  it('1. Revalidates D1 source authority and exits if not PRIMARY', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    await runOutboxSweeper(mockEnv);
    expect(mockD1Adapter.acquireOutboxLeases).not.toHaveBeenCalled();
  });

  it('2. Bounded batch processing and backlog progress', async () => {
    const batch = [makeEvent(1), makeEvent(2)];
    mockD1Adapter.acquireOutboxLeases.mockResolvedValue(batch);

    await runOutboxSweeper(mockEnv);

    expect(mockD1Adapter.acquireOutboxLeases).toHaveBeenCalledWith(expect.any(Number), 30, 50);
    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalledTimes(2);
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(1, 'DONE');
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(2, 'DONE');
  });

  it('3. Queue publication failure / Worker crash followed by scheduled recovery', async () => {
    // Simulates picking up a PENDING event (worker crashed before queue pub, or queue failed)
    mockD1Adapter.acquireOutboxLeases.mockResolvedValue([makeEvent(10)]);
    await runOutboxSweeper(mockEnv);
    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalled();
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(10, 'DONE');
  });

  it('4. Expired lease reclamation after a Worker crash', async () => {
    // Simulates picking up a PROCESSING event whose lease expired
    mockD1Adapter.acquireOutboxLeases.mockResolvedValue([makeEvent(11)]);
    await runOutboxSweeper(mockEnv);
    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalled();
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(11, 'DONE');
  });

  it('5. PostgreSQL outage followed by successful recovery', async () => {
    // First run: PG fails
    mockD1Adapter.acquireOutboxLeases.mockResolvedValue([makeEvent(12)]);
    mockPgAdapter.applyOutboxEvent.mockRejectedValue(new Error('PG down'));
    await expect(async () => {
      await runOutboxSweeper(mockEnv);
    }).rejects.toThrow('Outbox sweep completed with 1 failures.');
    
    // Status is NOT updated, remains PROCESSING (will expire and be retried)
    expect(mockD1Adapter.updateOutboxStatus).not.toHaveBeenCalled();

    // Second run: PG recovers
    mockPgAdapter.applyOutboxEvent.mockResolvedValue('ACK');
    await runOutboxSweeper(mockEnv);
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(12, 'DONE');
  });

  it('6. Target commit followed by source acknowledgement failure', async () => {
    mockD1Adapter.acquireOutboxLeases.mockResolvedValue([makeEvent(13)]);
    mockPgAdapter.applyOutboxEvent.mockResolvedValue('ACK');
    mockD1Adapter.updateOutboxStatus.mockRejectedValue(new Error('D1 down'));
    
    await expect(async () => {
      await runOutboxSweeper(mockEnv);
    }).rejects.toThrow('Outbox sweep completed with 1 failures.');

    // Pg was applied, D1 update threw an error, so it was caught by the try/catch in the loop
    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalled();
    // In a future run, it will re-acquire the lease, re-apply idemptotently (ACK), and update D1.
  });

  it('7. Malformed events and operator-visible quarantine', async () => {
    const malformed = makeEvent(14);
    malformed.payload = '{ invalid json';
    mockD1Adapter.acquireOutboxLeases.mockResolvedValue([malformed]);

    // JSON.parse throws
    await runOutboxSweeper(mockEnv);
    // Sweeper catches the JSON error and leaves it in PROCESSING for manual intervention or retry
    expect(mockPgAdapter.applyOutboxEvent).not.toHaveBeenCalled();
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(14, 'QUARANTINED');
  });
});
