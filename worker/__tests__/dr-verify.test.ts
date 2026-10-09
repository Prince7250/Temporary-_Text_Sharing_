import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleDrVerifyFailback } from '../routes/dr-verify';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';

vi.mock('../db/postgres');
vi.mock('../db/d1');

describe('Failback Safety Gate (dr-verify.ts)', () => {
  let env: any;
  let mockPg: any;
  let mockD1: any;
  const req = new Request('https://test.com/api/dr/verify', {
    headers: { 'Authorization': 'Bearer secret123' }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockPg = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 2, primary_db: 'D1', status: 'STANDBY' }),
      getPastesByIds: vi.fn().mockResolvedValue([]),
      getPastesBatch: vi.fn().mockResolvedValue([]),
      getTombstonesBatch: vi.fn().mockResolvedValue([])
    };
    mockD1 = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 2, primary_db: 'D1', status: 'READONLY' }),
      getPastesBatch: vi.fn().mockResolvedValue([]),
      getPastesByIds: vi.fn().mockResolvedValue([]),
      getTombstonesBatch: vi.fn().mockResolvedValue([])
    };
    vi.mocked(PostgresAdapter).mockImplementation(() => mockPg as any);
    vi.mocked(D1Adapter).mockImplementation(() => mockD1 as any);

    env = {
      ENVIRONMENT: 'staging',
      DR_ADMIN_TOKEN: 'secret123',
      HYPERDRIVE: { connectionString: 'postgres://mock' },
      DB: {} as any
    };
  });

  it('1. D1 not READONLY -> reject (handled differently now)', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ epoch: 3, primary_db: 'D1', status: 'READONLY' });
    const res = await handleDrVerifyFailback(req, env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'PG is not Epoch 3 STANDBY' });
  });

  it('2. D1 not READONLY -> reject', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ epoch: 2, primary_db: 'D1', status: 'PRIMARY' });
    const res = await handleDrVerifyFailback(req, env);
    expect(res.status).toBe(409);
  });

  it('3. PostgreSQL not STANDBY -> reject', async () => {
    mockPg.getAuthorityState.mockResolvedValue({ epoch: 2, primary_db: 'D1', status: 'PRIMARY' });
    const res = await handleDrVerifyFailback(req, env);
    expect(res.status).toBe(409);
  });

  it('7. Missing PG row -> reject', async () => {
    mockD1.getPastesBatch.mockResolvedValueOnce([{ id: 'p1', content: 'test' }]).mockResolvedValueOnce([]);
    mockPg.getPastesByIds.mockResolvedValue([]);
    const res = await handleDrVerifyFailback(req, env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Missing PG row: p1' });
  });

  it('8. Unexpected PG row -> reject', async () => {
    mockPg.getPastesBatch.mockResolvedValueOnce([{ id: 'p2' }]).mockResolvedValueOnce([]);
    mockD1.getPastesByIds.mockResolvedValue([]);
    const res = await handleDrVerifyFailback(req, env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Unexpected PG row: p2' });
  });

  it('9. Ciphertext mismatch -> reject', async () => {
    mockD1.getPastesBatch.mockResolvedValueOnce([{ id: 'p1', content: 'A' }]).mockResolvedValueOnce([]);
    mockPg.getPastesByIds.mockResolvedValue([{ id: 'p1', content: 'B' }]);
    const res = await handleDrVerifyFailback(req, env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Data mismatch for row: p1' });
  });

  it('12. Tombstone missing in PG -> reject', async () => {
    mockD1.getTombstonesBatch.mockResolvedValueOnce([{ id: 't1', deleted_at: 100, epoch: 2 }]).mockResolvedValueOnce([]);
    mockPg.getTombstonesBatch.mockResolvedValue([]);
    const res = await handleDrVerifyFailback(req, env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Tombstone missing in PG: t1' });
  });

  it('13. Wrong tombstone epoch -> reject', async () => {
    mockD1.getTombstonesBatch.mockResolvedValueOnce([{ id: 't1', deleted_at: 100, epoch: 2 }]).mockResolvedValueOnce([]);
    mockPg.getTombstonesBatch.mockResolvedValue([{ id: 't1', deleted_at: 100, epoch: 1 }]);
    const res = await handleDrVerifyFailback(req, env);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Wrong tombstone epoch in PG for: t1' });
  });

  it('15. All checks pass -> promotion is allowed', async () => {
    const paste = { id: 'p1', content: 'enc', created_at: 1, expires_at: 2, password_hash: null, password_salt: null, max_views: null, views_remaining: null };
    mockD1.getPastesBatch.mockResolvedValueOnce([paste]).mockResolvedValueOnce([]);
    mockPg.getPastesByIds.mockResolvedValue([paste]);
    
    mockPg.getPastesBatch.mockResolvedValueOnce([paste]).mockResolvedValueOnce([]);
    mockD1.getPastesByIds.mockResolvedValue([paste]);

    mockD1.getTombstonesBatch.mockResolvedValueOnce([{ id: 't1', deleted_at: 100, epoch: 2 }]).mockResolvedValueOnce([]);
    mockPg.getTombstonesBatch.mockResolvedValue([{ id: 't1', deleted_at: 100, epoch: 2 }]);

    const res = await handleDrVerifyFailback(req, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
  });
});
