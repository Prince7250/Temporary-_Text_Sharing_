import { describe, it, expect, vi, beforeEach } from 'vitest';
import { verifyParity } from '../../scripts/dr/verify-parity';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';

vi.mock('../db/d1');
vi.mock('../db/postgres');

describe('Parity Verifier', () => {
  let mockD1Db: any;
  let mockPgClient: any;
  let mockD1Adapter: any;
  let mockPgAdapter: any;

  beforeEach(() => {
    mockD1Db = {
      prepare: vi.fn().mockReturnThis(),
      all: vi.fn()
    };

    mockPgClient = {
      connect: vi.fn(),
      query: vi.fn(),
      end: vi.fn()
    };

    mockD1Adapter = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 1, status: 'PRIMARY' })
    };
    (D1Adapter as any).mockImplementation(() => mockD1Adapter);

    mockPgAdapter = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 1, status: 'STANDBY' }),
      client: mockPgClient
    };
    (PostgresAdapter as any).mockImplementation(() => mockPgAdapter);
  });

  it('1. Perfect parity: matching rows and tombstones', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0 },
        { id: 'tomb1', version: 2, views_remaining: null, expires_at: null, has_password: 0 }
      ]
    });
    
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0 },
        { id: 'tomb1', version: 2, views_remaining: null, expires_at: null, has_password: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(true);
    expect(result.metrics.missingInPg).toBe(0);
    expect(result.metrics.missingInD1).toBe(0);
    expect(result.metrics.versionMismatches).toBe(0);
    expect(result.metrics.viewMismatches).toBe(0);
  });

  it('2. Discrepancy: Missing in PG', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.missingInPg).toBe(1);
    expect(result.metrics.missingInD1).toBe(0);
  });

  it('3. Discrepancy: Missing in D1 (Ghost row in PG)', async () => {
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'ghost1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.missingInPg).toBe(0);
    expect(result.metrics.missingInD1).toBe(1);
  });

  it('4. Discrepancy: Version mismatch', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 2, views_remaining: null, expires_at: 2000, has_password: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.versionMismatches).toBe(1);
  });

  it('5. Safe failure: PG unavailable', async () => {
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.connect.mockRejectedValue(new Error('Connection refused'));

    await expect(verifyParity(mockD1Db, 'mock-pg')).rejects.toThrow('Connection refused');
    expect(mockPgClient.query).not.toHaveBeenCalled();
    // Ensures PG client is still closed/ended properly via finally block
    expect(mockPgClient.end).toHaveBeenCalled();
  });

  it('6. Does not execute writes', async () => {
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    await verifyParity(mockD1Db, 'mock-pg');
    
    // Check that D1 only received SELECTs
    const d1Query = mockD1Db.prepare.mock.calls[0][0];
    expect(d1Query.toLowerCase()).not.toContain('insert ');
    expect(d1Query.toLowerCase()).not.toContain('update ');
    expect(d1Query.toLowerCase()).not.toContain('delete ');
    
    // Check that PG only received SELECTs
    const pgQuery = mockPgClient.query.mock.calls[0][0];
    expect(pgQuery.toLowerCase()).not.toContain('insert ');
    expect(pgQuery.toLowerCase()).not.toContain('update ');
    expect(pgQuery.toLowerCase()).not.toContain('delete ');
  });

  it('7. Epoch mismatch detection', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 2, status: 'PRIMARY' });
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });
    
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await verifyParity(mockD1Db, 'mock-pg');
    expect(consoleWarnSpy).toHaveBeenCalledWith('[Parity] WARNING: Epoch mismatch!');
    consoleWarnSpy.mockRestore();
  });
});
