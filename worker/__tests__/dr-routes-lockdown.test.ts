import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker from '../index';
import {
  handleDrAdvanceEpoch,
  handleDrGetState,
  authenticateDrRequest,
  timingSafeEqualWebCrypto
} from '../routes/dr';
import { checkStagingState } from '../routes/integration2';
import { runIntegrationTests } from '../routes/integration';
import type { Env } from '../types';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import * as rateLimiter from '../services/rate-limiter';

const { mockPgClient } = vi.hoisted(() => {
  return {
    mockPgClient: {
      connect: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockResolvedValue({ rows: [] }),
      end: vi.fn().mockResolvedValue(undefined),
    }
  };
});

vi.mock('pg', () => ({
  Client: vi.fn(() => mockPgClient)
}));

vi.mock('../db/postgres', () => ({
  PostgresAdapter: vi.fn().mockImplementation(() => ({
    getAuthorityState: vi.fn(),
    advanceEpoch: vi.fn()
  }))
}));

vi.mock('../db/d1', () => ({
  D1Adapter: vi.fn().mockImplementation(() => ({
    getAuthorityState: vi.fn(),
    advanceEpoch: vi.fn()
  }))
}));

describe('Txtli Disaster Recovery — DR Route Authentication Hardening (Step 25)', () => {
  const TEST_VALID_TOKEN = 'test_staging_dr_secret_token_99182';
  const TEST_WRONG_TOKEN = 'test_staging_dr_wrong_token_00000';

  const mockCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {}
  } as any;

  let mockEnvProd: Env;
  let mockEnvStaging: Env;

  beforeEach(() => {
    vi.clearAllMocks();

    mockPgClient.connect.mockResolvedValue(undefined);
    mockPgClient.query.mockResolvedValue({ rows: [] });
    mockPgClient.end.mockResolvedValue(undefined);

    mockEnvProd = {
      ENVIRONMENT: 'production',
      DR_ADMIN_TOKEN: TEST_VALID_TOKEN,
      DB: {} as any,
      ASSETS: { fetch: async () => new Response('Mock Asset') } as any,
      HYPERDRIVE: { connectionString: 'postgres://mock:5432/app' } as any
    };

    mockEnvStaging = {
      ENVIRONMENT: 'staging',
      DR_ADMIN_TOKEN: TEST_VALID_TOKEN,
      LOAD_TEST_BYPASS_TOKEN: 'staging_load_bypass_secret_123',
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnThis(),
          first: vi.fn().mockResolvedValue(null),
          run: vi.fn().mockResolvedValue({ success: true })
        })
      } as any,
      ASSETS: { fetch: async () => new Response('Mock Asset') } as any,
      HYPERDRIVE: { connectionString: 'postgres://mock:5432/app' } as any,
      DB_SYNC_QUEUE: {
        send: vi.fn().mockResolvedValue(undefined)
      } as any
    };
  });

  // ===========================================================================
  // 1. Web Crypto Constant-Time Comparison Utility
  // ===========================================================================
  describe('1. timingSafeEqualWebCrypto Utility', () => {
    it('1. Returns true for identical strings', async () => {
      const match = await timingSafeEqualWebCrypto('test_secret_abc_123', 'test_secret_abc_123');
      expect(match).toBe(true);
    });

    it('2. Returns false for different strings of identical length', async () => {
      const match = await timingSafeEqualWebCrypto('test_secret_abc_123', 'test_secret_abc_124');
      expect(match).toBe(false);
    });

    it('3. Returns false for strings of differing lengths without leaking length timing', async () => {
      const match = await timingSafeEqualWebCrypto('short', 'a_much_longer_string_value_here');
      expect(match).toBe(false);
    });

    it('4. Returns true for empty strings', async () => {
      const match = await timingSafeEqualWebCrypto('', '');
      expect(match).toBe(true);
    });

    it('5. Returns false when comparing empty string to non-empty string', async () => {
      const match = await timingSafeEqualWebCrypto('', 'non_empty');
      expect(match).toBe(false);
    });
  });

  // ===========================================================================
  // 2. Production Environment Lockdown (Unbypassable)
  // ===========================================================================
  describe('2. Production Environment Lockdown & Fail-Closed Guard', () => {
    it('6. Blocks /api/dr/advance-epoch in production, even with a valid admin token', async () => {
      const req = new Request('https://mock/api/dr/advance-epoch', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${TEST_VALID_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
      });

      const res = await worker.fetch(req, mockEnvProd, mockCtx);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain('DR operations are only permitted in the staging environment');
    });

    it('7. Blocks /api/dr/state in production, even with a valid admin token', async () => {
      const req = new Request('https://mock/api/dr/state?db=POSTGRES', {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${TEST_VALID_TOKEN}`
        }
      });

      const res = await worker.fetch(req, mockEnvProd, mockCtx);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain('DR operations are only permitted in the staging environment');
    });

    it('8. Blocks direct invocation of handleDrAdvanceEpoch in production', async () => {
      const req = new Request('https://mock/api/dr/advance-epoch', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` },
        body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
      });

      const res = await handleDrAdvanceEpoch(req, mockEnvProd);
      expect(res.status).toBe(403);
      const body = await res.json() as any;
      expect(body.error).toContain('DR operations are only permitted in the staging environment.');
    });

    it('9. Blocks direct invocation of handleDrGetState in production', async () => {
      const req = new Request('https://mock/api/dr/state?db=POSTGRES', {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` }
      });

      const res = await handleDrGetState(req, mockEnvProd);
      expect(res.status).toBe(403);
      const body = await res.json() as any;
      expect(body.error).toContain('DR operations are only permitted in the staging environment.');
    });

    it('10. Fails closed when ENVIRONMENT is undefined or unexpected (e.g. development, test, qa)', async () => {
      const invalidEnvs = [undefined, '', 'development', 'test', 'qa', 'prod'];

      for (const envVal of invalidEnvs) {
        const env: Env = {
          ...mockEnvStaging,
          ENVIRONMENT: envVal
        };

        const req = new Request('https://mock/api/dr/advance-epoch', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` },
          body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
        });

        const res = await worker.fetch(req, env, mockCtx);
        expect(res.status).toBe(403);
      }
    });
  });

  // ===========================================================================
  // 3. Authentication Failures in Staging Environment
  // ===========================================================================
  describe('3. Staging Authentication Failures', () => {
    it('11. Denies staging request when Authorization header is completely missing', async () => {
      const req = new Request('https://mock/api/dr/advance-epoch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
      });

      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(401);
      const body = await res.json() as any;
      expect(body.error).toBe('Unauthorized.');
    });

    it('12. Denies staging request with malformed Authorization header (missing Bearer scheme)', async () => {
      const malformedHeaders = [
        'Basic dXNlcjpwYXNz',
        'Token some_token',
        'Bearer',
        'BearerTokenWithoutSpace',
        'CustomHeader secret'
      ];

      for (const headerVal of malformedHeaders) {
        const req = new Request('https://mock/api/dr/advance-epoch', {
          method: 'POST',
          headers: {
            'Authorization': headerVal,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
        });

        const res = await worker.fetch(req, mockEnvStaging, mockCtx);
        expect(res.status).toBe(401);
        const body = await res.json() as any;
        expect(body.error).toBe('Unauthorized.');
      }
    });

    it('13. Denies staging request with empty or whitespace-only token in Bearer header', async () => {
      const emptyHeaders = [
        'Bearer ',
        'Bearer    ',
        'Bearer \t\n'
      ];

      for (const headerVal of emptyHeaders) {
        const req = new Request('https://mock/api/dr/state?db=POSTGRES', {
          method: 'GET',
          headers: { 'Authorization': headerVal }
        });

        const res = await worker.fetch(req, mockEnvStaging, mockCtx);
        expect(res.status).toBe(401);
        const body = await res.json() as any;
        expect(body.error).toBe('Unauthorized.');
      }
    });

    it('14. Denies staging request with incorrect token value', async () => {
      const req = new Request('https://mock/api/dr/advance-epoch', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${TEST_WRONG_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
      });

      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(401);
      const body = await res.json() as any;
      expect(body.error).toBe('Unauthorized.');
    });

    it('15. Denies staging request when DR_ADMIN_TOKEN is missing or empty on the server', async () => {
      const missingSecretEnvs = [
        { ...mockEnvStaging, DR_ADMIN_TOKEN: undefined },
        { ...mockEnvStaging, DR_ADMIN_TOKEN: '' },
        { ...mockEnvStaging, DR_ADMIN_TOKEN: '   ' }
      ];

      for (const env of missingSecretEnvs) {
        const req = new Request('https://mock/api/dr/advance-epoch', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${TEST_VALID_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
        });

        const res = await worker.fetch(req, env, mockCtx);
        expect(res.status).toBe(401);
        const body = await res.json() as any;
        expect(body.error).toBe('Unauthorized.');
      }
    });
  });

  // ===========================================================================
  // 4. Successful Authentication & Privileged Protection
  // ===========================================================================
  describe('4. Successful Authentication & Privilege Isolation', () => {
    it('16. Correctly authenticated staging request passes auth guard and executes /api/dr/state', async () => {
      const mockGet = vi.fn().mockResolvedValue({ epoch: 1, primary_db: 'D1', status: 'STANDBY' });
      vi.mocked(PostgresAdapter).mockImplementation(() => ({
        getAuthorityState: mockGet,
        advanceEpoch: vi.fn()
      }) as any);

      const req = new Request('https://mock/api/dr/state?db=POSTGRES', {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` }
      });

      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body.success).toBe(true);
      expect(body.state.epoch).toBe(1);
      expect(mockGet).toHaveBeenCalledTimes(1);
    });

    it('17. Correctly authenticated staging request passes auth guard and executes /api/dr/advance-epoch', async () => {
      const mockGet = vi.fn().mockResolvedValue({ epoch: 1 });
      const mockAdvance = vi.fn().mockResolvedValue({ epoch: 2, primary_db: 'D1', status: 'PRIMARY' });
      vi.mocked(PostgresAdapter).mockImplementation(() => ({
        getAuthorityState: mockGet,
        advanceEpoch: mockAdvance
      }) as any);

      const req = new Request('https://mock/api/dr/advance-epoch', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${TEST_VALID_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
      });

      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body.success).toBe(true);
      expect(body.state.epoch).toBe(2);
      expect(mockGet).toHaveBeenCalledTimes(1);
      expect(mockAdvance).toHaveBeenCalledTimes(1);
    });

    it('18. Authentication failures do not invoke database handlers or mutate authority state', async () => {
      const mockGet = vi.fn();
      const mockAdvance = vi.fn();
      vi.mocked(PostgresAdapter).mockImplementation(() => ({
        getAuthorityState: mockGet,
        advanceEpoch: mockAdvance
      }) as any);

      // Unauthenticated request
      const req = new Request('https://mock/api/dr/advance-epoch', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${TEST_WRONG_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
      });

      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(401);

      // Database methods must NOT have been called
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockAdvance).not.toHaveBeenCalled();
    });

    it('19. Every sensitive DR route in worker/routes/dr.ts is protected by authenticateDrRequest', async () => {
      // Direct call to handleDrAdvanceEpoch without auth
      const req1 = new Request('https://mock/api/dr/advance-epoch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
      });
      const res1 = await handleDrAdvanceEpoch(req1, mockEnvStaging);
      expect(res1.status).toBe(401);

      // Direct call to handleDrGetState without auth
      const req2 = new Request('https://mock/api/dr/state?db=POSTGRES', {
        method: 'GET'
      });
      const res2 = await handleDrGetState(req2, mockEnvStaging);
      expect(res2.status).toBe(401);
    });
  });

  // ===========================================================================
  // 5. Secret Hygiene & Zero Information Disclosure
  // ===========================================================================
  describe('5. Secret Hygiene & Diagnostics Sanitization', () => {
    it('20. Authentication errors do not disclose token values, secrets, or internal configuration', async () => {
      const attackerToken = 'ATTACKER_PROVIDED_LEAK_PROBE_12345';
      const req = new Request('https://mock/api/dr/advance-epoch', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${attackerToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ targetDb: 'POSTGRES', expectedEpoch: 1, newPrimary: 'D1', newStatus: 'PRIMARY' })
      });

      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(401);

      const bodyText = await res.text();
      // Confirm generic response
      expect(bodyText).toBe(JSON.stringify({ error: 'Unauthorized.' }));

      // Confirm no leaks of tokens or configuration
      expect(bodyText).not.toContain(attackerToken);
      expect(bodyText).not.toContain(TEST_VALID_TOKEN);
      expect(bodyText).not.toContain('DR_ADMIN_TOKEN');
      expect(bodyText).not.toContain('ENVIRONMENT');

      // Check response headers
      for (const [headerName, headerValue] of res.headers.entries()) {
        expect(headerValue).not.toContain(attackerToken);
        expect(headerValue).not.toContain(TEST_VALID_TOKEN);
      }
    });
  });

  // ===========================================================================
  // 6. Comprehensive Lockdown of All /api/dr/* Endpoints
  // ===========================================================================
  describe('6. Comprehensive Lockdown of All /api/dr/* Endpoints', () => {
    const drEndpoints = [
      { path: '/api/dr/test-integration-pg?id=12345678', method: 'GET' },
      { path: '/api/dr/test-integration', method: 'GET' },
      { path: '/api/dr/counts', method: 'GET' },
      { path: '/api/dr/run-sync', method: 'GET' },
      { path: '/api/dr/test-queue', method: 'GET' }
    ];

    it.each(drEndpoints)('21. Rejects unauthenticated request to $path with 401', async ({ path, method }) => {
      const req = new Request(`https://mock${path}`, { method });
      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(401);
      const body = await res.json() as any;
      expect(body.error).toBe('Unauthorized.');
    });

    it.each(drEndpoints)('22. Rejects request with invalid Bearer token to $path with 401', async ({ path, method }) => {
      const req = new Request(`https://mock${path}`, {
        method,
        headers: { 'Authorization': `Bearer ${TEST_WRONG_TOKEN}` }
      });
      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(401);
      const body = await res.json() as any;
      expect(body.error).toBe('Unauthorized.');
    });

    it.each(drEndpoints)('23. Blocks request to $path in production with 403', async ({ path, method }) => {
      const req = new Request(`https://mock${path}`, {
        method,
        headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` }
      });
      const res = await worker.fetch(req, mockEnvProd, mockCtx);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain('DR operations are only permitted in the staging environment');
    });
  });

  // ===========================================================================
  // 7. checkStagingState SQL Injection, ID Validation, & Data-Exposure Shielding
  // ===========================================================================
  describe('7. checkStagingState SQL Parameterization, ID Validation, and Data-Exposure Shielding', () => {
    it('24. Rejects invalid or SQL injection paste ID with 400', async () => {
      const maliciousIds = [
        "' OR '1'='1",
        "'; DROP TABLE pastes; --",
        "admin'--",
        "../../etc/passwd",
        "short",
        "too_long_paste_id_string_over_limit",
        ""
      ];

      for (const id of maliciousIds) {
        const req = new Request(`https://mock/api/dr/test-integration-pg?id=${encodeURIComponent(id)}`, {
          headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` }
        });
        const res = await worker.fetch(req, mockEnvStaging, mockCtx);
        expect(res.status).toBe(400);
        const body = await res.json() as any;
        expect(body.error).toBe('Invalid paste ID.');
      }
      expect(mockPgClient.query).not.toHaveBeenCalled();
    });

    it('25. Parameterizes query with $1 and restricts query projection to non-sensitive allowlist', async () => {
      const mockRow = {
        id: '12345678',
        created_at: 1700000000,
        expires_at: null,
        views_remaining: 5,
        version: 1
      };
      mockPgClient.query.mockResolvedValueOnce({ rows: [mockRow] });

      const req = new Request('https://mock/api/dr/test-integration-pg?id=12345678', {
        headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` }
      });
      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body).toEqual([mockRow]);

      // Prove parameterized SQL with exact non-sensitive column allowlist (excluding content, password_hash, password_salt)
      expect(mockPgClient.query).toHaveBeenCalledWith(
        'SELECT id, created_at, expires_at, views_remaining, version FROM pastes WHERE id = $1',
        ['12345678']
      );
      expect(mockPgClient.end).toHaveBeenCalled();
    });

    it('26. Never exposes content, password_hash, or password_salt in response even if database row includes them', async () => {
      const SENTINEL_CONTENT = 'SENTINEL_SECRET_PLAINTEXT_CONTENT_999';
      const SENTINEL_HASH = 'SENTINEL_ARGON2_HASH_SECRET_888';
      const SENTINEL_SALT = 'SENTINEL_SALT_SECRET_777';

      const mockDbRowWithSentinels = {
        id: '12345678',
        created_at: 1700000000,
        expires_at: 1700003600,
        views_remaining: 3,
        version: 2,
        content: SENTINEL_CONTENT,
        password_hash: SENTINEL_HASH,
        password_salt: SENTINEL_SALT
      };
      mockPgClient.query.mockResolvedValueOnce({ rows: [mockDbRowWithSentinels] });

      const req = new Request('https://mock/api/dr/test-integration-pg?id=12345678', {
        headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` }
      });
      const res = await checkStagingState(req, mockEnvStaging);
      expect(res.status).toBe(200);
      const text = await res.text();
      const body = JSON.parse(text);

      // Assert the response does not contain any sensitive keys or sentinel values
      expect(text).not.toContain(SENTINEL_CONTENT);
      expect(text).not.toContain(SENTINEL_HASH);
      expect(text).not.toContain(SENTINEL_SALT);
      expect(text).not.toContain('"content"');
      expect(text).not.toContain('"password_hash"');
      expect(text).not.toContain('"password_salt"');

      // Assert the response contains only the approved diagnostic fields
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBe(1);
      const returnedKeys = Object.keys(body[0]).sort();
      const approvedKeys = ['id', 'created_at', 'expires_at', 'views_remaining', 'version'].sort();
      expect(returnedKeys).toEqual(approvedKeys);
    });

    it('27. Defense-in-depth: direct invocation of checkStagingState rejects unauthenticated calls before DB access', async () => {
      const reqUnauthenticated = new Request('https://mock/api/dr/test-integration-pg?id=12345678');
      const res = await checkStagingState(reqUnauthenticated, mockEnvStaging);
      expect(res.status).toBe(401);
      const body = await res.json() as any;
      expect(body.error).toBe('Unauthorized.');

      // Proves no database connection or query was made
      expect(mockPgClient.connect).not.toHaveBeenCalled();
      expect(mockPgClient.query).not.toHaveBeenCalled();
    });

    it('28. Defense-in-depth: direct invocation of checkStagingState rejects non-staging environments before DB access', async () => {
      const req = new Request('https://mock/api/dr/test-integration-pg?id=12345678', {
        headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` }
      });
      const res = await checkStagingState(req, mockEnvProd);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain('DR operations are only permitted in the staging environment');

      // Proves fail-closed before DB connection
      expect(mockPgClient.connect).not.toHaveBeenCalled();
      expect(mockPgClient.query).not.toHaveBeenCalled();
    });

    it('29. Sanitizes database errors and returns generic 500 without stack trace', async () => {
      mockPgClient.query.mockRejectedValueOnce(new Error('FATAL: connection terminated unexpectedly\n    at internal/db.ts:123'));

      const req = new Request('https://mock/api/dr/test-integration-pg?id=12345678', {
        headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` }
      });
      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).toBe(JSON.stringify({ error: 'Internal server error.' }));
      expect(text).not.toContain('FATAL');
      expect(text).not.toContain('stack');
      expect(mockPgClient.end).toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // 8. runIntegrationTests Error Sanitization Tests
  // ===========================================================================
  describe('8. runIntegrationTests Error Sanitization', () => {
    it('30. Sanitizes internal database errors and does not expose stack traces', async () => {
      vi.mocked(PostgresAdapter).mockImplementationOnce(() => ({
        getAuthorityState: vi.fn().mockRejectedValue(new Error('Internal DB failure\n    at Adapter.getAuthorityState (postgres.ts:45:12)'))
      }) as any);

      const req = new Request('https://mock/api/dr/test-integration', {
        headers: { 'Authorization': `Bearer ${TEST_VALID_TOKEN}` }
      });
      const res = await worker.fetch(req, mockEnvStaging, mockCtx);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).toBe(JSON.stringify({ error: 'Internal server error.' }));
      expect(text).not.toContain('Internal DB failure');
      expect(text).not.toContain('postgres.ts');
    });
  });

  // ===========================================================================
  // 9. Staging Load-Test Bypass Timing-Safe Comparison
  // ===========================================================================
  describe('9. Staging Load-Test Bypass Timing Safety', () => {
    it('31. Staging load-test bypass allows request with valid bypass token', async () => {
      const checkRateLimitSpy = vi.spyOn(rateLimiter, 'checkRateLimit');
      try {
        const req = new Request('https://pastedrop-staging.princeagrawal7250.workers.dev/api/pastes', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Bypass-Token': 'staging_load_bypass_secret_123'
          },
          body: JSON.stringify({
            content: 'Load test paste payload',
            expiration: '1h'
          })
        });

        await worker.fetch(req, mockEnvStaging, mockCtx);
        // Valid staging load-test bypass skips the rate limiter check completely
        expect(checkRateLimitSpy).not.toHaveBeenCalled();
      } finally {
        checkRateLimitSpy.mockRestore();
      }
    });

    it('32. Staging load-test bypass does not allow mismatched token', async () => {
      const checkRateLimitSpy = vi.spyOn(rateLimiter, 'checkRateLimit').mockReturnValue({
        allowed: false,
        retryAfterSeconds: 60
      });
      try {
        const req = new Request('https://pastedrop-staging.princeagrawal7250.workers.dev/api/pastes', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Bypass-Token': 'wrong_bypass_token',
            'CF-Connecting-IP': '192.0.2.99'
          },
          body: JSON.stringify({
            content: 'Test content',
            expiration: '1h'
          })
        });

        const res = await worker.fetch(req, mockEnvStaging, mockCtx);
        // An invalid bypass token must not bypass the rate limiter
        expect(checkRateLimitSpy).toHaveBeenCalledWith('192.0.2.99');
        expect(res.status).toBe(429);

        // Validating timingSafeEqualWebCrypto comparison behaves correctly
        const isMatch = await timingSafeEqualWebCrypto('wrong_bypass_token', mockEnvStaging.LOAD_TEST_BYPASS_TOKEN!);
        expect(isMatch).toBe(false);
      } finally {
        checkRateLimitSpy.mockRestore();
      }
    });
  });
});
