import { describe, it, expect } from 'vitest';
import worker from '../index';
import type { Env } from '../types';

describe('DR Routes Lockdown', () => {
  const mockCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {}
  } as any;

  const mockEnvProd: Env = {
    ENVIRONMENT: 'production',
    DB: {} as any,
    ASSETS: { fetch: async () => new Response('Mock Asset') } as any,
    HYPERDRIVE: { connectionString: 'postgres://mock' } as any
  };

  const mockEnvStaging: Env = {
    ENVIRONMENT: 'staging',
    DB: {} as any,
    ASSETS: { fetch: async () => new Response('Mock Asset') } as any,
    HYPERDRIVE: { connectionString: 'postgres://mock' } as any
  };

  it('blocks /api/dr/counts in production', async () => {
    const req = new Request('https://mock/api/dr/counts');
    const res = await worker.fetch(req, mockEnvProd, mockCtx);
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain('DR operations are only permitted in the staging environment');
  });

  it('blocks /api/dr/test-queue in production', async () => {
    const req = new Request('https://mock/api/dr/test-queue');
    const res = await worker.fetch(req, mockEnvProd, mockCtx);
    expect(res.status).toBe(403);
  });

  it('blocks /api/dr/run-sync in production', async () => {
    const req = new Request('https://mock/api/dr/run-sync');
    const res = await worker.fetch(req, mockEnvProd, mockCtx);
    expect(res.status).toBe(403);
  });

  it('blocks /api/dr/advance-epoch in production', async () => {
    const req = new Request('https://mock/api/dr/advance-epoch', { method: 'POST' });
    const res = await worker.fetch(req, mockEnvProd, mockCtx);
    expect(res.status).toBe(403);
  });

  it('returns 500 for /api/dr/test-queue in staging if DB_SYNC_QUEUE is missing', async () => {
    const req = new Request('https://mock/api/dr/test-queue');
    const res = await worker.fetch(req, mockEnvStaging, mockCtx);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain('Queue not configured');
  });

  it('executes /api/dr/test-queue in staging if DB_SYNC_QUEUE is present', async () => {
    let sent = false;
    const envWithQueue = {
      ...mockEnvStaging,
      DB_SYNC_QUEUE: {
        send: async () => { sent = true; }
      }
    } as any;
    
    const req = new Request('https://mock/api/dr/test-queue');
    const res = await worker.fetch(req, envWithQueue, mockCtx);
    expect(res.status).toBe(200);
    expect(sent).toBe(true);
  });
});
