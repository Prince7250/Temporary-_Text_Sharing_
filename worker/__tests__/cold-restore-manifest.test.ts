import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  generateRecoveryManifest,
  validateRecoveryManifest,
  assertValidRecoveryManifest,
  updateManifestStatus,
  ManifestValidationError,
  CURRENT_MANIFEST_VERSION,
  CURRENT_SOURCE_SCHEMA_VERSION,
  RecoveryManifest
} from '../../scripts/dr/cold-restore-manifest';
import {
  runLocalColdRestoreWorkflow,
  createRealisticSyntheticSnapshot,
  RawSqliteSnapshot
} from '../../scripts/dr/cold-restore-workflow';

describe('Cold-Restore Recovery Manifest (scripts/dr/cold-restore-manifest.ts)', () => {
  const FIXED_TIMESTAMP = '2026-10-20T12:00:00.000Z';
  const SNAPSHOT_ID = 'snap_synthetic_epoch1_001';

  let cleanSnapshot: RawSqliteSnapshot;

  beforeEach(() => {
    cleanSnapshot = createRealisticSyntheticSnapshot();
  });

  describe('1. Deterministic Manifest Generation', () => {
    it('generates a valid typed manifest from a synthetic snapshot with explicit caller timestamp', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      expect(manifest.manifestVersion).toBe(CURRENT_MANIFEST_VERSION);
      expect(manifest.manifest_version).toBe(CURRENT_MANIFEST_VERSION);
      expect(manifest.snapshotId).toBe(SNAPSHOT_ID);
      expect(manifest.snapshot_id).toBe(SNAPSHOT_ID);
      expect(manifest.sourceSchemaVersion).toBe(CURRENT_SOURCE_SCHEMA_VERSION);
      expect(manifest.source_schema_version).toBe(CURRENT_SOURCE_SCHEMA_VERSION);
      expect(manifest.createdAt).toBe(FIXED_TIMESTAMP);
      expect(manifest.created_at).toBe(FIXED_TIMESTAMP);

      // Verify row counts match snapshot tables
      expect(manifest.tables.pastes.rowCount).toBe(cleanSnapshot.pastes.length);
      expect(manifest.tables.sync_tombstones.rowCount).toBe(cleanSnapshot.sync_tombstones.length);
      expect(manifest.tables.system_state.rowCount).toBe(cleanSnapshot.system_state.length);

      expect(manifest.expectedCounts).toEqual({
        pastes: 8,
        sync_tombstones: 2,
        system_state: 1
      });

      // Verify canonical SHA-256 digests are 64-char hexadecimal strings
      expect(manifest.tables.pastes.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest.tables.sync_tombstones.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest.tables.system_state.sha256).toMatch(/^[0-9a-f]{64}$/);

      // Verify initial lifecycle status
      expect(manifest.restoreStatus).toBe('PENDING');
      expect(manifest.restore_status).toBe('PENDING');
      expect(manifest.parityStatus).toBe('UNVERIFIED');
      expect(manifest.parity_status).toBe('UNVERIFIED');
    });

    it('rejects manifest generation when createdAt is omitted or empty (enforces deterministic timestamps)', () => {
      expect(() => {
        generateRecoveryManifest(cleanSnapshot, {
          snapshotId: SNAPSHOT_ID,
          createdAt: ''
        });
      }).toThrow(/createdAt must be explicitly supplied by the caller/);

      expect(() => {
        generateRecoveryManifest(cleanSnapshot, {
          snapshotId: SNAPSHOT_ID,
          createdAt: '   '
        });
      }).toThrow(/createdAt must be explicitly supplied by the caller/);
    });

    it('rejects manifest generation when snapshotId is omitted or empty', () => {
      expect(() => {
        generateRecoveryManifest(cleanSnapshot, {
          snapshotId: '',
          createdAt: FIXED_TIMESTAMP
        });
      }).toThrow(/snapshotId must be a non-empty string/);
    });

    it('produces identical SHA-256 digests for identical snapshot inputs regardless of key order', () => {
      const manifest1 = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: 'snap_1',
        createdAt: FIXED_TIMESTAMP
      });

      // Reverse snapshot array ordering to verify canonical sorting guarantees determinism
      const reversedSnapshot: RawSqliteSnapshot = {
        pastes: [...cleanSnapshot.pastes].reverse(),
        sync_tombstones: [...cleanSnapshot.sync_tombstones].reverse(),
        system_state: [...cleanSnapshot.system_state]
      };

      const manifest2 = generateRecoveryManifest(reversedSnapshot, {
        snapshotId: 'snap_2',
        createdAt: FIXED_TIMESTAMP
      });

      expect(manifest1.tables.pastes.sha256).toBe(manifest2.tables.pastes.sha256);
      expect(manifest1.tables.sync_tombstones.sha256).toBe(manifest2.tables.sync_tombstones.sha256);
      expect(manifest1.tables.system_state.sha256).toBe(manifest2.tables.system_state.sha256);
    });
  });

  describe('2. Valid Manifest Pre-Restore Validation', () => {
    it('validates a clean manifest against its matching snapshot successfully', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const result = validateRecoveryManifest(manifest, cleanSnapshot, {
        expectedSnapshotId: SNAPSHOT_ID
      });

      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.failures).toHaveLength(0);

      // assertValidRecoveryManifest does not throw
      expect(() => {
        assertValidRecoveryManifest(manifest, cleanSnapshot, { expectedSnapshotId: SNAPSHOT_ID });
      }).not.toThrow();
    });

    it('validates a manifest using snake_case properties seamlessly', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Construct snake_case only manifest representation
      const snakeManifest: any = {
        manifest_version: 1,
        snapshot_id: SNAPSHOT_ID,
        source_schema_version: 8,
        created_at: FIXED_TIMESTAMP,
        expected_counts: { pastes: 8, sync_tombstones: 2, system_state: 1 },
        expected_digests: {
          pastes: manifest.tables.pastes.sha256,
          sync_tombstones: manifest.tables.sync_tombstones.sha256,
          system_state: manifest.tables.system_state.sha256
        },
        restore_status: 'PENDING',
        parity_status: 'UNVERIFIED'
      };

      const result = validateRecoveryManifest(snakeManifest, cleanSnapshot, {
        expectedSnapshotId: SNAPSHOT_ID
      });

      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });
  });

  describe('3. Tampered Row Detection (Digest Mismatch)', () => {
    it('detects a tampered character in paste content and rejects validation', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Tamper with a single paste's content in the snapshot
      const tamperedSnapshot = createRealisticSyntheticSnapshot();
      tamperedSnapshot.pastes[0].content = (tamperedSnapshot.pastes[0].content as string) + ' [TAMPERED]';

      const result = validateRecoveryManifest(manifest, tamperedSnapshot);

      expect(result.valid).toBe(false);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0].category).toBe('DIGEST');
      expect(result.failures[0].table).toBe('pastes');
      expect(result.failures[0].message).toMatch(/Digest mismatch for table "pastes"/);

      expect(() => {
        assertValidRecoveryManifest(manifest, tamperedSnapshot);
      }).toThrow(ManifestValidationError);
    });

    it('detects a tampered numeric timestamp in paste created_at', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const tamperedSnapshot = createRealisticSyntheticSnapshot();
      tamperedSnapshot.pastes[1].created_at = 9999999999;

      const result = validateRecoveryManifest(manifest, tamperedSnapshot);

      expect(result.valid).toBe(false);
      expect(result.failures[0].category).toBe('DIGEST');
      expect(result.failures[0].table).toBe('pastes');
    });

    it('detects a tampered sync_tombstone record', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const tamperedSnapshot = createRealisticSyntheticSnapshot();
      tamperedSnapshot.sync_tombstones[0].deleted_at = 123456789;

      const result = validateRecoveryManifest(manifest, tamperedSnapshot);

      expect(result.valid).toBe(false);
      expect(result.failures[0].category).toBe('DIGEST');
      expect(result.failures[0].table).toBe('sync_tombstones');
    });

    it('detects a tampered system_state record', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const tamperedSnapshot = createRealisticSyntheticSnapshot();
      tamperedSnapshot.system_state[0].epoch = 2; // Tampered epoch

      const result = validateRecoveryManifest(manifest, tamperedSnapshot);

      expect(result.valid).toBe(false);
      expect(result.failures[0].category).toBe('DIGEST');
      expect(result.failures[0].table).toBe('system_state');
    });
  });

  describe('4. Changed Digest in Manifest Detection', () => {
    it('rejects a manifest whose table digest has been manually altered', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      // Modify digest in manifest to arbitrary hash
      const fakeDigest = '0000000000000000000000000000000000000000000000000000000000000000';
      manifest.tables.pastes.sha256 = fakeDigest;
      manifest.expectedDigests.pastes = fakeDigest;

      const result = validateRecoveryManifest(manifest, cleanSnapshot);

      expect(result.valid).toBe(false);
      expect(result.failures[0].category).toBe('DIGEST');
      expect(result.failures[0].table).toBe('pastes');
      expect(result.failures[0].expected).toBe(fakeDigest);
    });
  });

  describe('5. Incorrect Row Counts Detection', () => {
    it('detects an added row in the snapshot causing row count mismatch', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const modifiedSnapshot = createRealisticSyntheticSnapshot();
      modifiedSnapshot.pastes.push({
        id: 'paste_extra_99',
        content: 'Extra unauthorized row',
        created_at: 1700009999,
        expires_at: null,
        password_hash: null,
        password_salt: null,
        max_views: null,
        views_remaining: null,
        version: 1
      });

      const result = validateRecoveryManifest(manifest, modifiedSnapshot);

      expect(result.valid).toBe(false);
      const countFailure = result.failures.find(f => f.category === 'ROW_COUNT');
      expect(countFailure).toBeDefined();
      expect(countFailure!.table).toBe('pastes');
      expect(countFailure!.expected).toBe(8);
      expect(countFailure!.actual).toBe(9);
    });

    it('detects a missing row in the snapshot causing row count mismatch', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const modifiedSnapshot = createRealisticSyntheticSnapshot();
      modifiedSnapshot.sync_tombstones.pop(); // Remove 1 tombstone

      const result = validateRecoveryManifest(manifest, modifiedSnapshot);

      expect(result.valid).toBe(false);
      const countFailure = result.failures.find(f => f.category === 'ROW_COUNT');
      expect(countFailure).toBeDefined();
      expect(countFailure!.table).toBe('sync_tombstones');
      expect(countFailure!.expected).toBe(2);
      expect(countFailure!.actual).toBe(1);
    });

    it('detects an altered expected count inside the manifest', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      manifest.tables.system_state.rowCount = 99;
      manifest.expectedCounts.system_state = 99;

      const result = validateRecoveryManifest(manifest, cleanSnapshot);

      expect(result.valid).toBe(false);
      const countFailure = result.failures.find(f => f.category === 'ROW_COUNT');
      expect(countFailure).toBeDefined();
      expect(countFailure!.table).toBe('system_state');
      expect(countFailure!.expected).toBe(99);
      expect(countFailure!.actual).toBe(1);
    });
  });

  describe('6. Unsupported Manifest Version', () => {
    it('rejects a manifest with an unsupported manifest version (e.g. version 2)', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      manifest.manifestVersion = 2;
      manifest.manifest_version = 2;

      const result = validateRecoveryManifest(manifest, cleanSnapshot);

      expect(result.valid).toBe(false);
      const versionFailure = result.failures.find(f => f.category === 'VERSION');
      expect(versionFailure).toBeDefined();
      expect(versionFailure!.message).toMatch(/Unsupported manifest version: 2/);
      expect(versionFailure!.actual).toBe(2);
    });
  });

  describe('7. Mismatched Snapshot ID', () => {
    it('rejects a manifest when expectedSnapshotId does not match the manifest snapshotId', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: 'snap_expected_alpha',
        createdAt: FIXED_TIMESTAMP
      });

      const result = validateRecoveryManifest(manifest, cleanSnapshot, {
        expectedSnapshotId: 'snap_expected_beta'
      });

      expect(result.valid).toBe(false);
      const idFailure = result.failures.find(f => f.category === 'SNAPSHOT_ID');
      expect(idFailure).toBeDefined();
      expect(idFailure!.message).toMatch(/Snapshot ID mismatch/);
      expect(idFailure!.expected).toBe('snap_expected_beta');
      expect(idFailure!.actual).toBe('snap_expected_alpha');
    });

    it('rejects a manifest with an empty snapshot ID', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      manifest.snapshotId = '';
      manifest.snapshot_id = '';

      const result = validateRecoveryManifest(manifest, cleanSnapshot);

      expect(result.valid).toBe(false);
      const idFailure = result.failures.find(f => f.category === 'SNAPSHOT_ID');
      expect(idFailure).toBeDefined();
    });
  });

  describe('8. Corrupted Row Rejection', () => {
    it('rejects a snapshot containing invalid data types that fail ETL conversion', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const corruptSnapshot = createRealisticSyntheticSnapshot();
      // Inject invalid created_at type (boolean instead of integer)
      corruptSnapshot.pastes[0].created_at = true as any;

      const result = validateRecoveryManifest(manifest, corruptSnapshot);

      expect(result.valid).toBe(false);
      const corrFailure = result.failures.find(f => f.category === 'CORRUPTION');
      expect(corrFailure).toBeDefined();
      expect(corrFailure!.table).toBe('pastes');
      expect(corrFailure!.message).toMatch(/Snapshot ETL conversion failed/);
    });
  });

  describe('9. Lifecycle Status Updating', () => {
    it('immutably updates restore and parity statuses', () => {
      const manifest = generateRecoveryManifest(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_TIMESTAMP
      });

      const updated = updateManifestStatus(manifest, 'APPLIED', 'PASSED');

      expect(manifest.restoreStatus).toBe('PENDING'); // Immutability preserved
      expect(updated.restoreStatus).toBe('APPLIED');
      expect(updated.restore_status).toBe('APPLIED');
      expect(updated.parityStatus).toBe('PASSED');
      expect(updated.parity_status).toBe('PASSED');
    });
  });
});

describe('End-to-End Recovery Workflow Manifest Integration', () => {
  const FIXED_TIMESTAMP = '2026-10-20T12:00:00.000Z';
  const SNAPSHOT_ID = 'snap_workflow_test_001';

  let pg: PGlite;
  let cleanSnapshot: RawSqliteSnapshot;

  beforeEach(() => {
    pg = new PGlite();
    cleanSnapshot = createRealisticSyntheticSnapshot();
  });

  afterEach(async () => {
    if (pg) {
      await pg.close();
    }
  });

  it('completes full recovery workflow with valid manifest and updates status to APPLIED and PASSED', async () => {
    const manifest = generateRecoveryManifest(cleanSnapshot, {
      snapshotId: SNAPSHOT_ID,
      createdAt: FIXED_TIMESTAMP
    });

    const result = await runLocalColdRestoreWorkflow(cleanSnapshot, {
      targetPg: pg,
      manifest,
      expectedSnapshotId: SNAPSHOT_ID
    });

    expect(result.success).toBe(true);
    expect(result.phase).toBe('COMPLETE');
    expect(result.error).toBeUndefined();

    // Verify manifest was included in workflow result
    expect(result.manifest).toBeDefined();
    expect(result.manifest!.snapshotId).toBe(SNAPSHOT_ID);
    expect(result.manifest!.restoreStatus).toBe('APPLIED');
    expect(result.manifest!.restore_status).toBe('APPLIED');
    expect(result.manifest!.parityStatus).toBe('PASSED');
    expect(result.manifest!.parity_status).toBe('PASSED');

    // Verify parity report
    expect(result.parityReport).toBeDefined();
    expect(result.parityReport!.success).toBe(true);
  });

  it('fails closed in MANIFEST_VALIDATION phase without modifying PostgreSQL when manifest digest is mismatched', async () => {
    const manifest = generateRecoveryManifest(cleanSnapshot, {
      snapshotId: SNAPSHOT_ID,
      createdAt: FIXED_TIMESTAMP
    });

    // Tamper with snapshot content
    const tamperedSnapshot = createRealisticSyntheticSnapshot();
    tamperedSnapshot.pastes[0].content = 'MALICIOUS_MODIFICATION';

    const result = await runLocalColdRestoreWorkflow(tamperedSnapshot, {
      targetPg: pg,
      manifest,
      expectedSnapshotId: SNAPSHOT_ID
    });

    expect(result.success).toBe(false);
    expect(result.phase).toBe('MANIFEST_VALIDATION');
    expect(result.error).toMatch(/Manifest Validation Failed/);
    expect(result.error).toMatch(/Digest mismatch for table "pastes"/);

    // Verify manifest marked as FAILED
    expect(result.manifest).toBeDefined();
    expect(result.manifest!.restoreStatus).toBe('FAILED');
    expect(result.manifest!.parityStatus).toBe('FAILED');

    // Verify fail-closed behavior: PostgreSQL was never initialized or populated
    const checkTables = await pg.query<{ count: string }>(
      "SELECT count(*)::text as count FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'pastes'"
    );
    expect(Number(checkTables.rows[0].count)).toBe(0);
  });

  it('fails closed in MANIFEST_VALIDATION phase when snapshot ID mismatches', async () => {
    const manifest = generateRecoveryManifest(cleanSnapshot, {
      snapshotId: 'snap_wrong_id',
      createdAt: FIXED_TIMESTAMP
    });

    const result = await runLocalColdRestoreWorkflow(cleanSnapshot, {
      targetPg: pg,
      manifest,
      expectedSnapshotId: 'snap_correct_id'
    });

    expect(result.success).toBe(false);
    expect(result.phase).toBe('MANIFEST_VALIDATION');
    expect(result.error).toMatch(/Snapshot ID mismatch/);
    expect(result.manifest!.restoreStatus).toBe('FAILED');
  });

  it('fails closed in MANIFEST_VALIDATION phase when row counts mismatch', async () => {
    const manifest = generateRecoveryManifest(cleanSnapshot, {
      snapshotId: SNAPSHOT_ID,
      createdAt: FIXED_TIMESTAMP
    });

    const tamperedSnapshot = createRealisticSyntheticSnapshot();
    tamperedSnapshot.pastes.pop(); // Remove 1 row

    const result = await runLocalColdRestoreWorkflow(tamperedSnapshot, {
      targetPg: pg,
      manifest,
      expectedSnapshotId: SNAPSHOT_ID
    });

    expect(result.success).toBe(false);
    expect(result.phase).toBe('MANIFEST_VALIDATION');
    expect(result.error).toMatch(/Row count mismatch for table "pastes"/);
    expect(result.manifest!.restoreStatus).toBe('FAILED');
  });

  it('recovers cleanly on retry with a valid manifest after a failed validation attempt', async () => {
    const invalidManifest = generateRecoveryManifest(cleanSnapshot, {
      snapshotId: SNAPSHOT_ID,
      createdAt: FIXED_TIMESTAMP,
      manifestVersion: 99 as any // Invalid version
    });

    const failedResult = await runLocalColdRestoreWorkflow(cleanSnapshot, {
      targetPg: pg,
      manifest: invalidManifest
    });

    expect(failedResult.success).toBe(false);
    expect(failedResult.phase).toBe('MANIFEST_VALIDATION');

    // Correct the manifest
    const validManifest = generateRecoveryManifest(cleanSnapshot, {
      snapshotId: SNAPSHOT_ID,
      createdAt: FIXED_TIMESTAMP
    });

    // Retry on the same database
    const retryResult = await runLocalColdRestoreWorkflow(cleanSnapshot, {
      targetPg: pg,
      manifest: validManifest,
      expectedSnapshotId: SNAPSHOT_ID
    });

    expect(retryResult.success).toBe(true);
    expect(retryResult.phase).toBe('COMPLETE');
    expect(retryResult.manifest!.restoreStatus).toBe('APPLIED');
    expect(retryResult.manifest!.parityStatus).toBe('PASSED');
    expect(retryResult.restoredCounts.pastes).toBe(8);
  });
});
