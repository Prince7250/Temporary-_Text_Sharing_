import { describe, it, expect, vi, beforeEach } from 'vitest';
import { verifyParity, normalizeParityRow, sanitizeErrorMessage } from '../../scripts/dr/verify-parity';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';
import { Client } from 'pg';

let mockPgClient: {
  connect: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
};

vi.mock('pg', () => {
  return {
    Client: vi.fn(() => mockPgClient)
  };
});

vi.mock('../db/d1');
vi.mock('../db/postgres');

describe('Parity Verifier (scripts/dr/verify-parity.ts)', () => {
  let mockD1Db: any;
  let mockD1Adapter: any;
  let mockPgAdapter: any;

  beforeEach(() => {
    mockD1Db = {
      prepare: vi.fn().mockReturnThis(),
      all: vi.fn().mockResolvedValue({ results: [] })
    };

    mockPgClient = {
      connect: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockResolvedValue({ rows: [] }),
      end: vi.fn().mockResolvedValue(undefined)
    };

    mockD1Adapter = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 1, status: 'PRIMARY', primary_db: 'D1' })
    };
    (D1Adapter as any).mockImplementation(() => mockD1Adapter);

    mockPgAdapter = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 1, status: 'STANDBY', primary_db: 'D1' })
    };
    (PostgresAdapter as any).mockImplementation(() => mockPgAdapter);
  });

  // 1. Perfect parity
  it('1. Perfect parity: matching active rows and tombstones', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 },
        { id: 'tomb1', version: 2, views_remaining: null, expires_at: null, has_password: 0, is_tombstone: 1 }
      ]
    });

    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 },
        { id: 'tomb1', version: 2, views_remaining: null, expires_at: null, has_password: 0, is_tombstone: 1 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(true);
    expect(result.metrics.missingInPg).toBe(0);
    expect(result.metrics.missingInD1).toBe(0);
    expect(result.metrics.versionMismatches).toBe(0);
    expect(result.metrics.viewMismatches).toBe(0);
    expect(result.metrics.expiryMismatches).toBe(0);
    expect(result.metrics.passwordMismatches).toBe(0);
    expect(result.metrics.tombstoneMismatches).toBe(0);
    expect(result.metrics.duplicateIdsInD1).toBe(0);
    expect(result.metrics.duplicateIdsInPg).toBe(0);
    expect(result.metrics.authorityMismatches).toBe(0);
    expect(result.metrics.queryFailures).toBe(0);
    expect(mockPgClient.end).toHaveBeenCalled();
  });

  // 2. Discrepancy: Missing in PG
  it('2. Discrepancy: Missing in PG', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.missingInPg).toBe(1);
    expect(result.metrics.missingInD1).toBe(0);
  });

  // 3. Discrepancy: Missing in D1 (Ghost row in PG)
  it('3. Discrepancy: Missing in D1 (Ghost row in PG)', async () => {
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'ghost1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.missingInPg).toBe(0);
    expect(result.metrics.missingInD1).toBe(1);
  });

  // 4. Discrepancy: Version mismatch
  it('4. Discrepancy: Version mismatch on active paste', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 2, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.versionMismatches).toBe(1);
  });

  // 5. Discrepancy: Expiry mismatch (different timestamps)
  it('5. Discrepancy: Expiry mismatch between D1 and PG', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 3000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.expiryMismatches).toBe(1);
  });

  // 6. Discrepancy: Expiry mismatch (one null, one non-null)
  it('6. Discrepancy: Expiry mismatch (null vs numeric timestamp)', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: null, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.expiryMismatches).toBe(1);
  });

  // 7. Value normalization: string BIGINT timestamp vs numeric
  it('7. Value normalization: string BIGINT timestamp from PG normalizes against numeric D1 timestamp', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: 5, expires_at: 1700000000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: '1', views_remaining: '5', expires_at: '1700000000', has_password: false, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(true);
    expect(result.metrics.expiryMismatches).toBe(0);
    expect(result.metrics.viewMismatches).toBe(0);
    expect(result.metrics.versionMismatches).toBe(0);
  });

  // 8. View limit mismatch
  it('8. Discrepancy: View limit mismatch', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: 5, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: 4, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.viewMismatches).toBe(1);
  });

  // 9. View limit: null vs 0 mismatch
  it('9. Discrepancy: View limit null vs 0 mismatch', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: 0, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.viewMismatches).toBe(1);
  });

  // 10. Nullable view counts parity: both null match
  it('10. Nullable view counts parity: both null match cleanly', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(true);
    expect(result.metrics.viewMismatches).toBe(0);
  });

  // 11. Password-protection mismatch
  it('11. Discrepancy: Password-protection mismatch', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 1, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: false, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.passwordMismatches).toBe(1);
  });

  // 12. Password-protection normalization: D1 1 vs PG true, D1 0 vs PG false
  it('12. Password-protection normalization: 1 equals true and 0 equals false', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'paste-pwd', version: 1, views_remaining: null, expires_at: 2000, has_password: 1, is_tombstone: 0 },
        { id: 'paste-open', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'paste-pwd', version: 1, views_remaining: null, expires_at: 2000, has_password: true, is_tombstone: 0 },
        { id: 'paste-open', version: 1, views_remaining: null, expires_at: 2000, has_password: false, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(true);
    expect(result.metrics.passwordMismatches).toBe(0);
  });

  // 13. Tombstone version mismatch
  it('13. Discrepancy: Tombstone version mismatch', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'tomb1', version: 3, views_remaining: null, expires_at: null, has_password: 0, is_tombstone: 1 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'tomb1', version: 2, views_remaining: null, expires_at: null, has_password: 0, is_tombstone: 1 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.versionMismatches).toBe(1);
  });

  // 14. Tombstone vs Active mismatch: D1 active, PG tombstone
  it('14. Discrepancy: Type mismatch (D1 active paste vs PG tombstone)', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'item1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'item1', version: 1, views_remaining: null, expires_at: null, has_password: 0, is_tombstone: 1 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.tombstoneMismatches).toBe(1);
  });

  // 15. Duplicate ID detection in D1
  it('15. Discrepancy: Duplicate ID detected in D1 dataset', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'dup1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 },
        { id: 'dup1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'dup1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.duplicateIdsInD1).toBe(1);
  });

  // 16. Duplicate ID detection in PG
  it('16. Discrepancy: Duplicate ID detected in PG dataset', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'dup1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'dup1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 },
        { id: 'dup1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.duplicateIdsInPg).toBe(1);
  });

  // 17. Collision: ID appears as both active paste and tombstone in same DB
  it('17. Discrepancy: Collision when ID appears as both active paste and tombstone', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [
        { id: 'coll1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 },
        { id: 'coll1', version: 2, views_remaining: null, expires_at: null, has_password: 0, is_tombstone: 1 }
      ]
    });
    mockPgClient.query.mockResolvedValue({
      rows: [
        { id: 'coll1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }
      ]
    });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.duplicateIdsInD1).toBe(1);
    expect(result.metrics.tombstoneMismatches).toBeGreaterThanOrEqual(1);
  });

  // 18. Authority epoch mismatch
  it('18. Discrepancy: Authority epoch mismatch causes verification failure', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 2, status: 'PRIMARY', primary_db: 'D1' });
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY', primary_db: 'D1' });
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.authorityMismatches).toBe(1);
  });

  // 19. Authority primary_db mismatch
  it('19. Discrepancy: Authority primary_db mismatch causes verification failure', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'PRIMARY', primary_db: 'D1' });
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY', primary_db: 'POSTGRES' });
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.authorityMismatches).toBe(1);
  });

  // 20. Authority status split-brain (both PRIMARY)
  it('20. Discrepancy: Split-brain status (both report PRIMARY) causes verification failure', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'PRIMARY', primary_db: 'D1' });
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'PRIMARY', primary_db: 'D1' });
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.authorityMismatches).toBe(1);
  });

  // 21. Authority status unserved (both STANDBY)
  it('21. Discrepancy: Unserved status (both report STANDBY) causes verification failure', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY', primary_db: 'D1' });
    mockPgAdapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY', primary_db: 'D1' });
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.authorityMismatches).toBe(1);
  });

  // 22. Authority state missing (null)
  it('22. Discrepancy: Missing authority state in PG causes verification failure', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'PRIMARY', primary_db: 'D1' });
    mockPgAdapter.getAuthorityState.mockResolvedValue(null);
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.authorityMismatches).toBe(1);
  });

  // 23. Safe failure: PG unavailable (connect rejects)
  it('23. Safe failure: PG connection failure recorded in metrics and cleans up client', async () => {
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.connect.mockRejectedValue(new Error('Connection refused'));

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.queryFailures).toBe(1);
    expect(mockPgClient.query).not.toHaveBeenCalled();
    expect(mockPgClient.end).toHaveBeenCalled();
  });

  // 24. Safe failure: PG unavailable with throwOnError: true
  it('24. Safe failure: PG connection failure with throwOnError: true throws and cleans up client', async () => {
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.connect.mockRejectedValue(new Error('Connection refused'));

    await expect(verifyParity(mockD1Db, 'mock-pg', { throwOnError: true })).rejects.toThrow('Connection refused');
    expect(mockPgClient.end).toHaveBeenCalled();
  });

  // 25. Safe failure: D1 query failure
  it('25. Safe failure: D1 query failure recorded in metrics and cleans up client', async () => {
    mockD1Db.all.mockRejectedValue(new Error('D1 unreachable'));

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.queryFailures).toBe(1);
    expect(mockPgClient.end).toHaveBeenCalled();
  });

  // 26. Safe failure: PG query failure mid-flight
  it('26. Safe failure: PG query failure mid-flight recorded in metrics and cleans up client', async () => {
    mockD1Db.all.mockResolvedValue({
      results: [{ id: 'paste1', version: 1, views_remaining: null, expires_at: 2000, has_password: 0, is_tombstone: 0 }]
    });
    mockPgClient.query.mockRejectedValue(new Error('PG query failed mid-flight'));

    const result = await verifyParity(mockD1Db, 'mock-pg');
    expect(result.success).toBe(false);
    expect(result.metrics.queryFailures).toBe(1);
    expect(mockPgClient.end).toHaveBeenCalled();
  });

  // 27. Guaranteed client cleanup even on success
  it('27. Guaranteed client cleanup even on success', async () => {
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    await verifyParity(mockD1Db, 'mock-pg');
    expect(mockPgClient.end).toHaveBeenCalled();
  });

  // 28. Does not execute writes and respects read-only view isolation
  it('28. Confirms verifier executes only SELECTs and queries pastes_metadata_vw, not pastes table', async () => {
    mockD1Db.all.mockResolvedValue({ results: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    await verifyParity(mockD1Db, 'mock-pg');

    // D1 Query verification
    const d1Query = mockD1Db.prepare.mock.calls[0][0];
    expect(d1Query.toLowerCase()).not.toContain('insert ');
    expect(d1Query.toLowerCase()).not.toContain('update ');
    expect(d1Query.toLowerCase()).not.toContain('delete ');
    expect(d1Query.toLowerCase()).toContain('from pastes');
    expect(d1Query.toLowerCase()).toContain('from sync_tombstones');

    // PG Query verification
    const pgQuery = mockPgClient.query.mock.calls[0][0];
    expect(pgQuery.toLowerCase()).not.toContain('insert ');
    expect(pgQuery.toLowerCase()).not.toContain('update ');
    expect(pgQuery.toLowerCase()).not.toContain('delete ');
    expect(pgQuery.toLowerCase()).toContain('from pastes_metadata_vw');
    expect(pgQuery.toLowerCase()).toContain('from sync_tombstones');
    // Verifier MUST NOT query the base pastes table in PostgreSQL
    expect(pgQuery.toLowerCase()).not.toContain('from pastes\n');
    expect(pgQuery.toLowerCase()).not.toContain('from pastes ');
    expect(pgQuery.toLowerCase()).not.toContain('content');
    expect(pgQuery.toLowerCase()).not.toContain('password_hash');
    expect(pgQuery.toLowerCase()).not.toContain('password_salt');
  });

  // 29. Error sanitization helper
  it('29. sanitizeErrorMessage redacts connection credentials and passwords', () => {
    const raw = 'Failed to connect to postgresql://txtli_read_only:secret123@db.supabase.co:5432/postgres?sslmode=require with password=supersecret';
    const sanitized = sanitizeErrorMessage(raw);
    expect(sanitized).not.toContain('secret123');
    expect(sanitized).not.toContain('supersecret');
    expect(sanitized).toContain('<REDACTED>');
  });

  // 30. normalizeParityRow helper edge cases
  it('30. normalizeParityRow handles boolean, number, string and null conversions', () => {
    const r1 = normalizeParityRow({ id: 'p1', version: '2', views_remaining: '10', expires_at: '1700000000', has_password: '1', is_tombstone: '0' });
    expect(r1.version).toBe(2);
    expect(r1.views_remaining).toBe(10);
    expect(r1.expires_at).toBe(1700000000);
    expect(r1.has_password).toBe(true);
    expect(r1.is_tombstone).toBe(false);

    const r2 = normalizeParityRow({ id: 'p2', version: null, views_remaining: null, expires_at: null, has_password: false, is_tombstone: 1 });
    expect(r2.version).toBe(1);
    expect(r2.views_remaining).toBeNull();
    expect(r2.expires_at).toBeNull();
    expect(r2.has_password).toBe(false);
    expect(r2.is_tombstone).toBe(true);
  });
});
