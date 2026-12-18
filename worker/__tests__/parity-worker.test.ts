import { describe, it, expect, vi, beforeEach } from 'vitest';
import ParityWorker, { resetCounter } from '../parity-worker';
import { verifyParity } from '../../scripts/dr/verify-parity';

vi.mock('../../scripts/dr/verify-parity');

async function readResponse(res: Response): Promise<{
  status: string;
  error?: string;
  metrics?: { missingInPg: number };
}> {
  const value: unknown = await res.json();
  if (!value || typeof value !== 'object' || !('status' in value) || typeof value.status !== 'string') {
    throw new Error('Invalid parity response');
  }
  if ('metrics' in value && value.metrics !== undefined) {
    if (!value.metrics || typeof value.metrics !== 'object' || !('missingInPg' in value.metrics)
      || typeof value.metrics.missingInPg !== 'number') throw new Error('Invalid parity metrics');
  }
  return value as { status: string; error?: string; metrics?: { missingInPg: number } };
}

describe('Temporary Parity Worker', () => {
  const env = {
    DB: {},
    HYPERDRIVE_RO: { connectionString: 'postgres://fake' },
    ADMIN_TOKEN: 'secret_token_123'
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetCounter();
  });

  const makeRequest = (method: string, path: string, token: string | null, body: string | null = null) => {
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    
    return new Request(`https://parity.test${path}`, {
      method,
      headers,
      body
    });
  };

  it('1. Rejects non-POST methods', async () => {
    const req = makeRequest('GET', '/verify-parity', 'secret_token_123');
    const res = await ParityWorker.fetch(req, env);
    expect(res.status).toBe(405);
    expect(res.headers.get('Cache-Control')).toBe('no-store, no-cache, must-revalidate');
  });

  it('2. Rejects unknown routes', async () => {
    const req = makeRequest('POST', '/arbitrary-sql', 'secret_token_123');
    const res = await ParityWorker.fetch(req, env);
    expect(res.status).toBe(404);
  });

  it('3. Rejects unauthorized access', async () => {
    const req = makeRequest('POST', '/verify-parity', 'wrong_token');
    const res = await ParityWorker.fetch(req, env);
    expect(res.status).toBe(401);
  });

  it('4. Rejects when auth header is missing', async () => {
    const req = makeRequest('POST', '/verify-parity', null);
    const res = await ParityWorker.fetch(req, env);
    expect(res.status).toBe(401);
  });

  it('5. Ignores arbitrary request bodies and executes safely on success', async () => {
    (verifyParity as any).mockResolvedValue({
      success: true,
      metrics: { missingInPg: 0, missingInD1: 0, versionMismatches: 0 }
    });

    const req = makeRequest('POST', '/verify-parity', 'secret_token_123', '{"execute": "DROP TABLE pastes"}');
    const res = await ParityWorker.fetch(req, env);
    
    expect(res.status).toBe(200);
    const data = await readResponse(res);
    expect(data.status).toBe('PARITY SUCCESS');
    expect(data.metrics?.missingInPg).toBe(0);
    
    // Ensure verifyParity was called exactly once with the correct safe arguments
    expect(verifyParity).toHaveBeenCalledWith(env.DB, env.HYPERDRIVE_RO.connectionString);
  });

  it('6. Returns safe sanitized 500 error on parity mismatch', async () => {
    (verifyParity as any).mockResolvedValue({
      success: false,
      metrics: { missingInPg: 5, missingInD1: 0, versionMismatches: 1 }
    });

    const req = makeRequest('POST', '/verify-parity', 'secret_token_123');
    const res = await ParityWorker.fetch(req, env);
    
    expect(res.status).toBe(500);
    const data = await readResponse(res);
    expect(data.status).toBe('PARITY FAILED');
    expect(data.metrics?.missingInPg).toBe(5);
  });

  it('7. Returns safe error on DB unavailability', async () => {
    (verifyParity as any).mockRejectedValue(new Error('Connection refused'));

    const req = makeRequest('POST', '/verify-parity', 'secret_token_123');
    const res = await ParityWorker.fetch(req, env);
    
    expect(res.status).toBe(500);
    const data = await readResponse(res);
    expect(data.status).toBe('VERIFICATION ERROR');
    expect(data.error).toBe('Parity verification failed');
    expect(JSON.stringify(data)).not.toContain('Connection refused');
  });

  it('8. Enforces rate limiting', async () => {
    // Fire 500 requests
    for (let i = 0; i < 500; i++) {
      const req = makeRequest('POST', '/verify-parity', 'wrong_token');
      await ParityWorker.fetch(req, env);
    }
    const req = makeRequest('POST', '/verify-parity', 'wrong_token');
    const res = await ParityWorker.fetch(req, env);
    expect(res.status).toBe(429);
  });

  it('9. Fails closed if HYPERDRIVE_RO is missing', async () => {
    const invalidEnv = { ...env, HYPERDRIVE_RO: undefined };
    const req = makeRequest('POST', '/verify-parity', 'secret_token_123');
    const res = await ParityWorker.fetch(req, invalidEnv);
    expect(res.status).toBe(500);
    const data = await readResponse(res);
    expect(data.error).toBe('Parity verification failed');
  });
});
