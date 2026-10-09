import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker from '../index';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';

vi.mock('../db/d1');
vi.mock('../db/postgres');

describe('PG Queue Consumer (D1 -> PG)', () => {
  let mockAck: ReturnType<typeof vi.fn>;
  let mockRetry: ReturnType<typeof vi.fn>;
  let mockEnv: any;
  let mockD1Adapter: any;
  let mockPgAdapter: any;

  beforeEach(() => {
    mockAck = vi.fn();
    mockRetry = vi.fn();
    mockEnv = { DB: {}, HYPERDRIVE: { connectionString: 'mock' } };
    
    mockD1Adapter = {
      updateOutboxStatus: vi.fn().mockResolvedValue({}),
    };
    (D1Adapter as any).mockImplementation(() => mockD1Adapter);

    mockPgAdapter = {
      getAuthorityState: vi.fn(),
      applyOutboxEvent: vi.fn()
    };
    (PostgresAdapter as any).mockImplementation(() => mockPgAdapter);
  });

  async function processEvent(event: any) {
    const batch = {
      messages: [{ body: event, ack: mockAck, retry: mockRetry }]
    };
    await worker.queue(batch as any, mockEnv, {} as any);
  }

  const baseEvent = {
    version: 1,
    source: 'D1',
    sequence_id: 100,
    operation: 'CREATE',
    pasteId: 'test',
    payload: { id: 'test' },
    epoch: 1,
    paste_version: 1
  };

  it('1. Same epoch + STANDBY: target applies successfully', async () => {
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    mockPgAdapter.applyOutboxEvent.mockResolvedValue('ACK');

    await processEvent(baseEvent);

    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalledWith(baseEvent);
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'DONE');
    expect(mockAck).toHaveBeenCalled();
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it('2. Same epoch + STANDBY: target quarantines payload conflict', async () => {
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    mockPgAdapter.applyOutboxEvent.mockResolvedValue('QUARANTINE');

    await processEvent(baseEvent);

    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalledWith(baseEvent);
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'QUARANTINED');
    expect(mockAck).toHaveBeenCalled(); // acked from queue, handled in outbox
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it('3. Stale epoch (< target): quarantine without applying', async () => {
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 2, status: 'STANDBY' });

    await processEvent(baseEvent);

    expect(mockPgAdapter.applyOutboxEvent).not.toHaveBeenCalled();
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'QUARANTINED');
    expect(mockAck).toHaveBeenCalled();
  });

  it('4. Future epoch (> target): retry safely', async () => {
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });

    await processEvent({ ...baseEvent, epoch: 2 });

    expect(mockPgAdapter.applyOutboxEvent).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();
    expect(mockRetry).toHaveBeenCalled();
  });

  it('5. Target is PRIMARY: retry safely', async () => {
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'PRIMARY' });

    await processEvent(baseEvent);

    expect(mockPgAdapter.applyOutboxEvent).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();
    expect(mockRetry).toHaveBeenCalled();
  });

});
