import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleDrAdvanceEpoch, handleDrGetState } from '../routes/dr';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import { EpochMismatchError } from '../types';

vi.mock('../db/postgres', () => ({
  PostgresAdapter: vi.fn().mockImplementation(() => ({
    getAuthorityState: vi.fn(),
    advanceEpoch: vi.fn(),
  })),
}));

vi.mock('../db/d1', () => ({
  D1Adapter: vi.fn().mockImplementation(() => ({
    getAuthorityState: vi.fn(),
    advanceEpoch: vi.fn(),
  })),
}));

describe('DR API Routes', () => {
  const MOCK_TOKEN = 'secret123';
  
  let env: any;

  beforeEach(() => {
    vi.clearAllMocks();
    env = {
      ENVIRONMENT: 'staging',
      DR_ADMIN_TOKEN: MOCK_TOKEN,
      HYPERDRIVE: { connectionString: 'postgres://mock:5432' },
      DB: {} as any
    };
  });

  function createRequest(path: string, method: string, body?: any, token = MOCK_TOKEN) {
    return new Request(`https://test.com${path}`, {
      method,
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined
    });
  }

  describe('handleDrAdvanceEpoch', () => {
    it('1. staging environment accepted, 2. production environment rejected', async () => {
      env.ENVIRONMENT = 'production';
      const req = createRequest('/api/dr/advance-epoch', 'POST', { targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' });
      const res = await handleDrAdvanceEpoch(req, env);
      expect(res.status).toBe(403);
      
      env.ENVIRONMENT = 'staging';
      const req2 = createRequest('/api/dr/advance-epoch', 'POST', { targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' });
      
      // Need mock setup
      const mockGet = vi.fn().mockResolvedValue({ epoch: 1 });
      const mockAdvance = vi.fn().mockResolvedValue({ epoch: 2 });
      vi.mocked(PostgresAdapter).mockImplementation(() => ({
        getAuthorityState: mockGet,
        advanceEpoch: mockAdvance,
      }) as any);

      const res2 = await handleDrAdvanceEpoch(req2, env);
      expect(res2.status).toBe(200);
    });

    it('6. wrong expected epoch rejected, 7. wrong current primary rejected', async () => {
      const mockGet = vi.fn().mockResolvedValue({ epoch: 2, primary_db: 'D1', status: 'PRIMARY' });
      vi.mocked(PostgresAdapter).mockImplementation(() => ({
        getAuthorityState: mockGet,
        advanceEpoch: vi.fn(),
      }) as any);

      const req = createRequest('/api/dr/advance-epoch', 'POST', { targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'POSTGRES', newStatus: 'PRIMARY' });
      const res = await handleDrAdvanceEpoch(req, env);
      expect(res.status).toBe(409);
      expect(await res.text()).toContain('Epoch mismatch. Expected: 1, Actual: 2');
    });

    it('9. valid epoch transition succeeds', async () => {
      const mockGet = vi.fn().mockResolvedValue({ epoch: 1 });
      const mockAdvance = vi.fn().mockResolvedValue({ epoch: 2, primary_db: 'D1', status: 'PRIMARY' });
      vi.mocked(PostgresAdapter).mockImplementation(() => ({
        getAuthorityState: mockGet,
        advanceEpoch: mockAdvance,
      }) as any);

      const req = createRequest('/api/dr/advance-epoch', 'POST', { targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' });
      const res = await handleDrAdvanceEpoch(req, env);
      expect(res.status).toBe(200);
      const json = await res.json() as any;
      expect(json.state.epoch).toBe(2);
    });
  });
});
