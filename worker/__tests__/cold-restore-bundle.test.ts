import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  createRecoveryBundle,
  serializeRecoveryBundle,
  exportRecoveryBundle,
  validateRecoveryBundle,
  assertValidRecoveryBundle,
  CURRENT_BUNDLE_VERSION,
  DEFAULT_BUNDLE_LIMITS,
  RecoveryBundle
} from '../../scripts/dr/cold-restore-bundle';
import {
  runLocalColdRestoreWorkflow,
  runLocalColdRestoreFromBundle,
  createRealisticSyntheticSnapshot,
  RawSqliteSnapshot
} from '../../scripts/dr/cold-restore-workflow';
import { CURRENT_SOURCE_SCHEMA_VERSION } from '../../scripts/dr/cold-restore-manifest';

describe('Txtli Cold-Restore Recovery Bundle (scripts/dr/cold-restore-bundle.ts)', () => {
  const FIXED_TIMESTAMP = '2026-10-20T12:00:00.000Z';
  const SNAPSHOT_ID = 'snap_bundle_test_001';

  let cleanSnapshot: RawSqliteSnapshot;

  beforeEach(() => {
    cleanSnapshot = createRealisticSyntheticSnapshot();
  });

  describe('1. Deterministic Packaging & Serialization', () => {
    it('creates a typed recovery bundle with canonical tables and manifest', () => {
      const bundle = createRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      expect(bundle.bundleVersion).toBe(CURRENT_BUNDLE_VERSION);
      expect(bundle.bundle_version).toBe(CURRENT_BUNDLE_VERSION);
      expect(bundle.snapshotId).toBe(SNAPSHOT_ID);
      expect(bundle.snapshot_id).toBe(SNAPSHOT_ID);
      expect(bundle.sourceSchemaVersion).toBe(CURRENT_SOURCE_SCHEMA_VERSION);
      expect(bundle.createdAt).toBe(FIXED_TIMESTAMP);

      // Verify limits
      expect(bundle.limits).toEqual(DEFAULT_BUNDLE_LIMITS);

      // Verify tables
      expect(bundle.tables.pastes).toHaveLength(8);
      expect(bundle.tables.sync_tombstones).toHaveLength(2);
      expect(bundle.tables.system_state).toHaveLength(1);

      // Verify manifest was automatically generated and matches
      expect(bundle.manifest).toBeDefined();
      expect(bundle.manifest.snapshotId).toBe(SNAPSHOT_ID);
      expect(bundle.manifest.expectedCounts).toEqual({
        pastes: 8,
        sync_tombstones: 2,
        system_state: 1
      });
    });

    it('produces identical byte-for-byte serialization regardless of source row insertion order', () => {
      // Create first bundle from original snapshot
      const { serialized: serializedOriginal } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Reverse row order in pastes and sync_tombstones
      const reversedSnapshot: RawSqliteSnapshot = {
        pastes: [...cleanSnapshot.pastes].reverse(),
        sync_tombstones: [...cleanSnapshot.sync_tombstones].reverse(),
        system_state: [...cleanSnapshot.system_state]
      };

      const { serialized: serializedReversed } = exportRecoveryBundle(reversedSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      expect(serializedOriginal).toBe(serializedReversed);
    });

    it('enforces caller-supplied creation timestamp and non-empty snapshotId', () => {
      expect(() => {
        createRecoveryBundle(cleanSnapshot, {
          snapshotId: SNAPSHOT_ID,
          createdAt: ''
        });
      }).toThrow(/createdAt must be explicitly supplied by the caller/);

      expect(() => {
        createRecoveryBundle(cleanSnapshot, {
          snapshotId: '',
          createdAt: FIXED_TIMESTAMP
        });
      }).toThrow(/snapshotId must be a non-empty string/);
    });
  });

  describe('2. Fail-Closed Bundle Pre-Restore Validation', () => {
    it('validates a pristine serialized bundle successfully', () => {
      const { serialized } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const result = validateRecoveryBundle(serialized, {
        expectedSnapshotId: SNAPSHOT_ID
      });

      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.bundle).toBeDefined();
      expect(result.bundle!.snapshotId).toBe(SNAPSHOT_ID);

      // assertValidRecoveryBundle does not throw
      expect(() => {
        assertValidRecoveryBundle(serialized, { expectedSnapshotId: SNAPSHOT_ID });
      }).not.toThrow();
    });

    it('rejects malformed JSON payload with MALFORMED_JSON', () => {
      const result = validateRecoveryBundle('{ not valid json: true, ...');

      expect(result.valid).toBe(false);
      expect(result.failures[0].category).toBe('MALFORMED_JSON');
      expect(result.failures[0].message).toMatch(/Malformed JSON payload/);
    });

    it('rejects oversized input payload before JSON parsing with PAYLOAD_OVERSIZED', () => {
      const { serialized } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Pass a very small maxSizeBytes limit to test enforcement without needing 50MB RAM
      const result = validateRecoveryBundle(serialized, {
        limits: { maxSizeBytes: 100 } // 100 bytes is smaller than the ~2KB bundle
      });

      expect(result.valid).toBe(false);
      expect(result.failures[0].category).toBe('PAYLOAD_OVERSIZED');
      expect(result.failures[0].message).toMatch(/Bundle payload size/);
    });

    it('rejects unexpected top-level fields with UNEXPECTED_FIELD', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const tamperedObj = {
        ...bundle,
        unauthorizedField: 'attacker_controlled_value'
      };

      const result = validateRecoveryBundle(JSON.stringify(tamperedObj));

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'UNEXPECTED_FIELD');
      expect(failure).toBeDefined();
      expect(failure!.field).toBe('unauthorizedField');
    });

    it('rejects missing required fields with MISSING_FIELD', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const missingLimits: any = { ...bundle };
      delete missingLimits.limits;

      const result = validateRecoveryBundle(missingLimits);

      expect(result.valid).toBe(false);
      expect(result.failures.some(f => f.category === 'MISSING_FIELD' && f.field === 'limits')).toBe(true);
    });

    it('rejects unsupported bundle version with VERSION', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      bundle.bundleVersion = 99;
      delete bundle.bundle_version;

      const result = validateRecoveryBundle(bundle);

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'VERSION');
      expect(failure).toBeDefined();
      expect(failure!.actual).toBe(99);
    });

    it('rejects snapshot ID mismatch with SNAPSHOT_ID', () => {
      const { serialized } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: 'snap_id_alpha',
        createdAt: FIXED_TIMESTAMP
      });

      const result = validateRecoveryBundle(serialized, {
        expectedSnapshotId: 'snap_id_beta'
      });

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'SNAPSHOT_ID');
      expect(failure).toBeDefined();
      expect(failure!.message).toMatch(/Snapshot ID mismatch/);
    });

    it('rejects source schema version mismatch with SCHEMA_VERSION', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      bundle.sourceSchemaVersion = 999;
      delete bundle.source_schema_version;

      const result = validateRecoveryBundle(bundle);

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'SCHEMA_VERSION');
      expect(failure).toBeDefined();
      expect(failure!.actual).toBe(999);
    });

    it('rejects missing tables container or missing table with MISSING_TABLE', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      delete (bundle.tables as any).sync_tombstones;

      const result = validateRecoveryBundle(bundle);

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'MISSING_TABLE');
      expect(failure).toBeDefined();
      expect(failure!.table).toBe('sync_tombstones');
    });

    it('strictly forbids sync_outbox from bundle tables with UNAUTHORIZED_TABLE', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      (bundle.tables as any).sync_outbox = [
        { id: 1, table_name: 'pastes', record_id: 'p1', operation: 'INSERT', created_at: 1000 }
      ];

      const result = validateRecoveryBundle(bundle);

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'UNAUTHORIZED_TABLE');
      expect(failure).toBeDefined();
      expect(failure!.table).toBe('sync_outbox');
    });

    it('detects duplicate primary keys in pastes table with DUPLICATE_KEY', () => {
      const dupSnapshot = createRealisticSyntheticSnapshot();
      // Inject duplicate ID
      dupSnapshot.pastes.push({
        ...dupSnapshot.pastes[0]
      });

      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });
      // Set duplicate in bundle tables
      bundle.tables.pastes.push({ ...bundle.tables.pastes[0] });

      const result = validateRecoveryBundle(bundle);

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'DUPLICATE_KEY');
      expect(failure).toBeDefined();
      expect(failure!.table).toBe('pastes');
      expect(failure!.message).toMatch(/Duplicate primary key/);
    });

    it('detects duplicate primary keys in sync_tombstones table with DUPLICATE_KEY', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      bundle.tables.sync_tombstones.push({ ...bundle.tables.sync_tombstones[0] });

      const result = validateRecoveryBundle(bundle);

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'DUPLICATE_KEY');
      expect(failure).toBeDefined();
      expect(failure!.table).toBe('sync_tombstones');
    });

    it('rejects fractional or non-integer created_at with MALFORMED_RECORD', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Fractional timestamp (1.5)
      bundle.tables.pastes[0].created_at = 1700000000.5 as any;

      const result = validateRecoveryBundle(bundle);

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'MALFORMED_RECORD');
      expect(failure).toBeDefined();
      expect(failure!.field).toBe('created_at');
    });

    it('rejects excessive record counts per table with LIMIT_EXCEEDED', () => {
      const { serialized } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Pass limit of 5 per table (cleanSnapshot has 8 pastes)
      const result = validateRecoveryBundle(serialized, {
        limits: { maxRecordCountPerTable: 5 }
      });

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'LIMIT_EXCEEDED');
      expect(failure).toBeDefined();
      expect(failure!.table).toBe('pastes');
    });

    it('rejects total records exceeding maxTotalRecords with LIMIT_EXCEEDED', () => {
      const { serialized } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Pass limit of 10 total records (cleanSnapshot has 8 + 2 + 1 = 11 rows)
      const result = validateRecoveryBundle(serialized, {
        limits: { maxTotalRecords: 10 }
      });

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'LIMIT_EXCEEDED');
      expect(failure).toBeDefined();
      expect(failure!.actual).toBe(11);
    });

    it('detects tampered row data causing canonical SHA-256 digest mismatch with DIGEST', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Tamper with paste content without updating manifest digest
      bundle.tables.pastes[0].content = (bundle.tables.pastes[0].content as string) + ' [TAMPERED]';

      const result = validateRecoveryBundle(bundle);

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'DIGEST');
      expect(failure).toBeDefined();
      expect(failure!.table).toBe('pastes');
    });

    it('detects manifest snapshotId mismatch against bundle snapshotId with MANIFEST_MISMATCH', () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      bundle.manifest.snapshotId = 'snap_different_id';
      bundle.manifest.snapshot_id = 'snap_different_id';

      const result = validateRecoveryBundle(bundle);

      expect(result.valid).toBe(false);
      const failure = result.failures.find(f => f.category === 'MANIFEST_MISMATCH');
      expect(failure).toBeDefined();
      expect(failure!.field).toBe('snapshotId');
    });
  });

  describe('3. End-to-End Workflow Integration with Recovery Bundle', () => {
    let pg: PGlite;

    beforeEach(() => {
      pg = new PGlite();
    });

    afterEach(async () => {
      if (pg) {
        await pg.close();
      }
    });

    it('executes the full 7-step recovery sequence from serialized bundle to verified PostgreSQL restore', async () => {
      // 1. Build synthetic snapshot & 2. Generate manifest & 3. Serialize recovery bundle
      const { serialized } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // 4-6. Parse, validate, restore into disposable PGlite target, and verify parity
      const result = await runLocalColdRestoreFromBundle(serialized, {
        targetPg: pg,
        expectedSnapshotId: SNAPSHOT_ID
      });

      // 7. Structured result verification
      expect(result.success).toBe(true);
      expect(result.phase).toBe('COMPLETE');
      expect(result.error).toBeUndefined();

      expect(result.bundleValidation).toBeDefined();
      expect(result.bundleValidation!.valid).toBe(true);

      expect(result.sourceCounts).toEqual({
        pastes: 8,
        sync_tombstones: 2,
        system_state: 1
      });
      expect(result.restoredCounts).toEqual({
        pastes: 8,
        sync_tombstones: 2,
        system_state: 1
      });

      expect(result.manifest).toBeDefined();
      expect(result.manifest!.restoreStatus).toBe('APPLIED');
      expect(result.manifest!.parityStatus).toBe('PASSED');

      expect(result.parityReport).toBeDefined();
      expect(result.parityReport!.success).toBe(true);
      expect(result.parityReport!.totalDifferences).toBe(0);

      // Verify PostgreSQL database actually holds the restored records
      const countRes = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
      expect(Number(countRes.rows[0].count)).toBe(8);
    });

    it('fails closed in BUNDLE_VALIDATION phase without modifying PostgreSQL when bundle is invalid', async () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Tamper with data: duplicate primary key
      bundle.tables.pastes.push({ ...bundle.tables.pastes[0] });

      const result = await runLocalColdRestoreFromBundle(bundle, {
        targetPg: pg
      });

      expect(result.success).toBe(false);
      expect(result.phase).toBe('BUNDLE_VALIDATION');
      expect(result.error).toMatch(/Bundle Validation Failed/);
      expect(result.error).toMatch(/Duplicate primary key/);

      // Verify fail-closed behavior: target PostgreSQL has ZERO tables / rows
      const tableCheck = await pg.query<{ count: string }>(
        "SELECT count(*)::text as count FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'pastes'"
      );
      expect(Number(tableCheck.rows[0].count)).toBe(0);
    });

    it('fails closed in BUNDLE_VALIDATION phase when serialized payload is malformed JSON', async () => {
      const result = await runLocalColdRestoreFromBundle('CORRUPTED_NON_JSON_DATA', {
        targetPg: pg
      });

      expect(result.success).toBe(false);
      expect(result.phase).toBe('BUNDLE_VALIDATION');
      expect(result.error).toMatch(/Malformed JSON payload/);
    });

    it('allows clean retry after correcting an invalid bundle on the same disposable database', async () => {
      const { bundle: invalidBundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Poison bundle
      invalidBundle.tables.pastes[0].content = (invalidBundle.tables.pastes[0].content as string) + ' [TAMPERED]';

      const failedResult = await runLocalColdRestoreFromBundle(invalidBundle, {
        targetPg: pg
      });

      expect(failedResult.success).toBe(false);
      expect(failedResult.phase).toBe('BUNDLE_VALIDATION');

      // Create pristine bundle
      const { serialized: cleanSerialized } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Retry on the EXACT same database
      const retryResult = await runLocalColdRestoreFromBundle(cleanSerialized, {
        targetPg: pg,
        expectedSnapshotId: SNAPSHOT_ID
      });

      expect(retryResult.success).toBe(true);
      expect(retryResult.phase).toBe('COMPLETE');
      expect(retryResult.restoredCounts.pastes).toBe(8);
      expect(retryResult.parityReport!.success).toBe(true);
    });
  });
});
