import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker from '../index';
import { D1Adapter } from '../db/d1';

vi.mock('../db/d1');

describe('Queue Consumer Safety', () => {
  let mockAck: ReturnType<typeof vi.fn>;
  let mockRetry: ReturnType<typeof vi.fn>;
  let mockEnv: any;
  let mockD1Adapter: any;

  beforeEach(() => {
    mockAck = vi.fn();
    mockRetry = vi.fn();
    mockEnv = { DB: {} };
    
    mockD1Adapter = {
      getAuthorityState: vi.fn(),
      syncCreatePaste: vi.fn(),
      syncUpdateViews: vi.fn(),
      syncDeletePaste: vi.fn()
    };
    (D1Adapter as any).mockImplementation(() => mockD1Adapter);
  });

  async function processEvent(event: any) {
    const batch = {
      messages: [{ body: event, ack: mockAck, retry: mockRetry }]
    };
    await worker.queue(batch as any, mockEnv, {} as any);
  }

  it('1. Same epoch + STANDBY: replica CREATE succeeds', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    await processEvent({ version: 1, epoch: 1, operation: 'CREATE', payload: { id: 'test' } });
    expect(mockD1Adapter.syncCreatePaste).toHaveBeenCalled();
    expect(mockAck).toHaveBeenCalled();
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it('2. Same epoch + STANDBY: replica UPDATE_VIEWS succeeds', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    await processEvent({ version: 1, epoch: 1, operation: 'UPDATE_VIEWS', pasteId: 'test', payload: { views_remaining: 5 } });
    expect(mockD1Adapter.syncUpdateViews).toHaveBeenCalled();
    expect(mockAck).toHaveBeenCalled();
  });

  it('3. Same epoch + STANDBY: replica DELETE succeeds', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    await processEvent({ version: 1, epoch: 1, operation: 'DELETE', pasteId: 'test', timestamp: 123 });
    expect(mockD1Adapter.syncDeletePaste).toHaveBeenCalled();
    expect(mockAck).toHaveBeenCalled();
  });

  it('4. Same epoch + PRIMARY: replica event is NOT ACKed', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'PRIMARY' });
    await processEvent({ version: 1, epoch: 1, operation: 'CREATE', payload: { id: 'test' } });
    expect(mockD1Adapter.syncCreatePaste).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();
    expect(mockRetry).toHaveBeenCalled();
  });

  it('5. Same epoch + READONLY: replica event is NOT ACKed', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'READONLY' });
    await processEvent({ version: 1, epoch: 1, operation: 'CREATE', payload: { id: 'test' } });
    expect(mockD1Adapter.syncCreatePaste).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();
    expect(mockRetry).toHaveBeenCalled();
  });

  it('6. event epoch < local epoch: stale event is ACKed and dropped', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 2, status: 'PRIMARY' });
    await processEvent({ version: 1, epoch: 1, operation: 'CREATE', payload: { id: 'test' } });
    expect(mockD1Adapter.syncCreatePaste).not.toHaveBeenCalled();
    expect(mockAck).toHaveBeenCalled(); // Dropped legitimately
    expect(mockRetry).not.toHaveBeenCalled();
  });

  it('7. event epoch > local epoch: event is retried/not ACKed', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    await processEvent({ version: 1, epoch: 2, operation: 'CREATE', payload: { id: 'test' } });
    expect(mockD1Adapter.syncCreatePaste).not.toHaveBeenCalled();
    expect(mockAck).not.toHaveBeenCalled();
    expect(mockRetry).toHaveBeenCalled(); // Wait for local epoch to advance
  });

  it('unsupported PG-to-D1 operation retries without any D1 paste mutation', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    await processEvent({ version: 1, epoch: 1, source: 'PG', operation: 'FUTURE_OPERATION',
      pasteId: 'synthetic', timestamp: 123 });
    expect(mockAck).not.toHaveBeenCalled();
    expect(mockRetry).toHaveBeenCalledOnce();
    expect(mockD1Adapter.syncCreatePaste).not.toHaveBeenCalled();
    expect(mockD1Adapter.syncUpdateViews).not.toHaveBeenCalled();
    expect(mockD1Adapter.syncDeletePaste).not.toHaveBeenCalled();
  });

  it('incomplete valid PG-to-D1 operations retry instead of being ACKed as applied', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    await processEvent({ version: 1, epoch: 1, operation: 'CREATE', payload: null });
    await processEvent({ version: 1, epoch: 1, operation: 'UPDATE_VIEWS', pasteId: 'synthetic', payload: {} });
    await processEvent({ version: 1, epoch: 1, operation: 'DELETE', pasteId: 'synthetic' });
    expect(mockAck).not.toHaveBeenCalled();
    expect(mockRetry).toHaveBeenCalledTimes(3);
    expect(mockD1Adapter.syncCreatePaste).not.toHaveBeenCalled();
    expect(mockD1Adapter.syncUpdateViews).not.toHaveBeenCalled();
    expect(mockD1Adapter.syncDeletePaste).not.toHaveBeenCalled();
  });

  it('unsupported Queue source retries without reverse-sync mutation', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    await processEvent({ version: 1, epoch: 1, source: 'UNKNOWN', operation: 'DELETE',
      pasteId: 'synthetic', timestamp: 123 });
    expect(mockAck).not.toHaveBeenCalled();
    expect(mockRetry).toHaveBeenCalledOnce();
    expect(mockD1Adapter.syncDeletePaste).not.toHaveBeenCalled();
  });

  it('poison envelopes are discarded, future versions and malformed nonzero epochs retry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await processEvent(null);
      await processEvent({ epoch: 1, operation: 'CREATE', payload: { id: 'synthetic' } });
      await processEvent({ version: 1, operation: 'CREATE', payload: { id: 'synthetic' } });
      expect(mockAck).toHaveBeenCalledTimes(3);
      expect(mockD1Adapter.getAuthorityState).not.toHaveBeenCalled();
      await processEvent({ version: 2, epoch: 1, operation: 'CREATE', payload: { id: 'synthetic' } });
      await processEvent({ version: 1, epoch: 'invalid', operation: 'CREATE', payload: { id: 'synthetic' } });
      expect(mockRetry).toHaveBeenCalledTimes(2);
      expect(mockAck).toHaveBeenCalledTimes(3);
      expect(mockD1Adapter.syncCreatePaste).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });

  it('uses fixed diagnostics for stale and malformed epochs without leaking payloads', async () => {
    mockEnv.ENVIRONMENT = 'staging';
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 2, status: 'STANDBY' });
    const logs: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((value: unknown) => { logs.push(String(value)); });
    const error = vi.spyOn(console, 'error').mockImplementation((value: unknown) => { logs.push(String(value)); });
    try {
      await processEvent({ version: 1, epoch: 1, operation: 'CREATE', pasteId: 'PRIVATE_ID', payload: { id: 'PRIVATE_ID' } });
      expect(mockAck).toHaveBeenCalledTimes(1);
      await processEvent({ version: 1, epoch: 'PRIVATE_TOKEN', operation: 'CREATE', payload: { id: 'PRIVATE_ID' } });
      expect(mockRetry).toHaveBeenCalledTimes(1);
      expect(logs.map((line) => JSON.parse(line)).map((item: any) => item.event)).toEqual(['queue_event_dropped_stale', 'queue_event_failed']);
      expect(logs[1]).toContain('queue_validation_error');
      expect(JSON.stringify(logs)).not.toMatch(/PRIVATE_ID|PRIVATE_TOKEN|payload|password|stack/);
    } finally { log.mockRestore(); error.mockRestore(); }
  });
});
