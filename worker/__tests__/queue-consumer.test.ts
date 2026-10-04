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
});
