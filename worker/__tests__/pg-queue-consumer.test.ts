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

    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalledWith(baseEvent, expect.objectContaining({ sequenceId: 100, operation: 'CREATE' }));
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'DONE');
    expect(mockAck).toHaveBeenCalled();
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it('2. Same epoch + STANDBY: target quarantines payload conflict', async () => {
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    mockPgAdapter.applyOutboxEvent.mockResolvedValue('QUARANTINE');

    await processEvent(baseEvent);

    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalledWith(baseEvent, expect.objectContaining({ sequenceId: 100, operation: 'CREATE' }));
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'QUARANTINED');
    expect(mockAck).toHaveBeenCalled(); // acked from queue, handled in outbox
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it('unsupported D1 operation is quarantined, and Queue ACK is poison disposition only', async () => {
    mockEnv.ENVIRONMENT = 'staging';
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    const event = { ...baseEvent, operation: 'PRIVATE_PASTE_ID',
      pasteId: 'PRIVATE_PASTE_ID', payload: { content: 'PRIVATE_CONTENT' } };
    const output: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(value => { output.push(String(value)); });
    const log = vi.spyOn(console, 'log').mockImplementation(value => { output.push(String(value)); });
    try {
      await processEvent(event);
      await processEvent(event);
      expect(mockPgAdapter.applyOutboxEvent).not.toHaveBeenCalled();
      expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledTimes(2);
      expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'QUARANTINED');
      expect(mockD1Adapter.updateOutboxStatus.mock.calls.every((call: unknown[]) => call[1] !== 'DONE')).toBe(true);
      expect(mockAck).toHaveBeenCalledTimes(2);
      expect(mockRetry).not.toHaveBeenCalled();
      expect(output.join(' ')).toContain('unsupported_operation');
      expect(output.join(' ')).not.toMatch(/PRIVATE_PASTE_ID|PRIVATE_CONTENT|password|connectionString|SELECT /);
    } finally { warn.mockRestore(); log.mockRestore(); }
  });

  it('unsupported D1 operation retries Queue when quarantine acknowledgment fails', async () => {
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    mockD1Adapter.updateOutboxStatus.mockRejectedValue(new Error('synthetic D1 failure'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await processEvent({ ...baseEvent, operation: 'UNKNOWN' });
      expect(mockPgAdapter.applyOutboxEvent).not.toHaveBeenCalled();
      expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'QUARANTINED');
      expect(mockAck).not.toHaveBeenCalled();
      expect(mockRetry).toHaveBeenCalledOnce();
    } finally { warn.mockRestore(); }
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

  it('5a. Queue failure retains retry behavior without logging raw errors or payloads', async () => {
    const sensitive = 'postgres://private-user:private-password@host/private';
    mockPgAdapter.getAuthorityState.mockRejectedValue(new Error(sensitive));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await processEvent({ ...baseEvent, payload: { content: 'PRIVATE_CONTENT_SENTINEL' } });
    expect(mockRetry).toHaveBeenCalledTimes(1);
    expect(mockAck).not.toHaveBeenCalled();
    const serialized = JSON.stringify(errorSpy.mock.calls);
    expect(serialized).toContain('queue_event_failed');
    expect(serialized).toContain('pg_authority_error');
    expect(serialized).not.toContain(sensitive);
    expect(serialized).not.toContain('PRIVATE_CONTENT_SENTINEL');
    errorSpy.mockRestore();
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
