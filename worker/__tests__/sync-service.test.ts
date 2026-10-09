import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sendSyncEvent } from '../services/sync-service';
import type { Env } from '../types';

describe('Sync Service', () => {
  let env: Env;
  let queueMock: any;

  beforeEach(() => {
    queueMock = {
      send: vi.fn().mockResolvedValue(undefined)
    };
    env = {
      DB_SYNC_QUEUE: queueMock,
      HYPERDRIVE: {}
    } as unknown as Env;
  });

  it('should format and send CREATE event correctly', async () => {
    const pasteId = 'paste123';
    const payload = { id: pasteId, content: 'test', views_remaining: null };
    
    await sendSyncEvent({ constructor: { name: 'PostgresAdapter' } } as any, env, 'CREATE', pasteId, 1, payload);
    
    expect(queueMock.send).toHaveBeenCalledTimes(1);
    const sent = queueMock.send.mock.calls[0][0];
    expect(sent.version).toBe(1);
    expect(sent.eventId).toBeDefined();
    expect(sent.operation).toBe('CREATE');
    expect(sent.pasteId).toBe(pasteId);
    expect(sent.timestamp).toBeGreaterThan(0);
    expect(sent.payload).toEqual(payload);
  });

  it('should format and send UPDATE_VIEWS event correctly', async () => {
    await sendSyncEvent({ constructor: { name: 'PostgresAdapter' } } as any, env, 'UPDATE_VIEWS', 'paste456', 1, { views_remaining: 5 });
    
    expect(queueMock.send).toHaveBeenCalledTimes(1);
    const sent = queueMock.send.mock.calls[0][0];
    expect(sent.operation).toBe('UPDATE_VIEWS');
    expect(sent.pasteId).toBe('paste456');
    expect(sent.payload).toEqual({ views_remaining: 5 });
  });

  it('should format and send DELETE event correctly', async () => {
    await sendSyncEvent({ constructor: { name: 'PostgresAdapter' } } as any, env, 'DELETE', 'paste789', 1);
    
    expect(queueMock.send).toHaveBeenCalledTimes(1);
    const sent = queueMock.send.mock.calls[0][0];
    expect(sent.operation).toBe('DELETE');
    expect(sent.pasteId).toBe('paste789');
    expect(sent.payload).toBeUndefined();
  });

  it('should not throw if DB_SYNC_QUEUE is missing', async () => {
    const noQueueEnv = { HYPERDRIVE: {} } as Env;
    await expect(sendSyncEvent({ constructor: { name: 'PostgresAdapter' } } as any, noQueueEnv, 'DELETE', 'paste789', 1)).resolves.not.toThrow();
  });

  it('should suppress events when operating in D1-primary failover mode (!env.HYPERDRIVE)', async () => {
    const d1PrimaryEnv = { DB_SYNC_QUEUE: queueMock } as Env; // No HYPERDRIVE
    await sendSyncEvent({ constructor: { name: 'PostgresAdapter' } } as any, d1PrimaryEnv, 'CREATE', 'paste123', 1, {});
    expect(queueMock.send).not.toHaveBeenCalled();
  });

  it('should silently handle queue send failures to prevent PostgreSQL rollback', async () => {
    queueMock.send.mockRejectedValue(new Error('Queue outage'));
    // Supabase must not be impacted by queue errors
    await expect(sendSyncEvent({ constructor: { name: 'PostgresAdapter' } } as any, env, 'DELETE', 'paste789', 1)).resolves.not.toThrow();
  });
});
