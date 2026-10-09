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


  it('6. Password protection metadata replicates correctly', async () => {
    const pasteId = 'paste-pwd';
    const payloadObj = {
      id: pasteId,
      content: 'enc_content',
      created_at: 1000,
      password_hash: 'hash_123',
      password_salt: 'salt_123',
      version: 1
    };

    const d1Event = {
      version: 1,
      source: 'D1',
      sequence_id: 6,
      operation: 'CREATE',
      pasteId,
      payload: payloadObj,
      epoch: 1,
      paste_version: 1,
      timestamp: Date.now()
    };

    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    mockPgAdapter.applyOutboxEvent.mockResolvedValue('ACK');

    await processEvent(d1Event);

    const applyEvent = mockPgAdapter.applyOutboxEvent.mock.calls[0][0];
    expect(applyEvent.payload.password_hash).toBe('hash_123');
    expect(applyEvent.payload.password_salt).toBe('salt_123');
  });
  it('7. UPDATE_VIEWS uses a safe update path and does not overwrite content', async () => {
    const pasteId = 'paste-views';
    const payloadObj = {
      views_remaining: 5,
      version: 2
    };

    const d1Event = {
      version: 1,
      source: 'D1',
      sequence_id: 7,
      operation: 'UPDATE_VIEWS',
      pasteId,
      payload: payloadObj,
      epoch: 1,
      paste_version: 2,
      timestamp: Date.now()
    };

    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    mockPgAdapter.applyOutboxEvent.mockResolvedValue('ACK');

    await processEvent(d1Event);

    const applyEvent = mockPgAdapter.applyOutboxEvent.mock.calls[0][0];
    expect(applyEvent.operation).toBe('UPDATE_VIEWS');
    expect(applyEvent.payload.views_remaining).toBe(5);
    expect(applyEvent.payload.version).toBe(2);
    expect(applyEvent.payload.content).toBeUndefined();
  });
});
