/**
 * Txtli Disaster Recovery — D1 Snapshot & Export Architecture Tests (Step 26)
 * 
 * Validates the snapshot export architecture, SQLite schema pre-validation,
 * manifest calculation, provenance tracking, and fail-closed snapshot integrity
 * validation across all 10 synthetic failure scenarios specified in Step 26.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  createInMemorySqliteDatabase,
  initializeSqliteD1Schema,
  seedSqliteDatabase,
  createRealisticSyntheticSnapshot,
  SqliteDatabaseClient
} from '../../scripts/dr/cold-restore-workflow';
import {
  exportConsistentLocalSnapshot,
  validateDatabaseSchema,
  validateSnapshotSchema,
  validateExportedSnapshot,
  REQUIRED_SNAPSHOT_TABLES,
  REQUIRED_SCHEMA_COLUMNS
} from '../../scripts/dr/cold-restore-exporter';
import {
  generateEphemeralTestKeyPair,
  KeyStore,
  signRecoveryBundle,
  CURRENT_PROVENANCE_VERSION
} from '../../scripts/dr/cold-restore-provenance';
import {
  executeRecoveryContract,
  RecoveryExecutionRequest
} from '../../scripts/dr/recovery-execution-contract';
import {
  createRecoveryBundle,
  validateRecoveryBundle
} from '../../scripts/dr/cold-restore-bundle';
import {
  generateRecoveryManifest,
  CURRENT_MANIFEST_VERSION,
  CURRENT_SOURCE_SCHEMA_VERSION
} from '../../scripts/dr/cold-restore-manifest';

describe('Txtli Disaster Recovery — D1 Snapshot & Export Architecture (Step 26)', () => {
  let sqliteDb: SqliteDatabaseClient;
  const testKeyPair = generateEphemeralTestKeyPair('key-step26-test-01');
  const trustedKeys: KeyStore = {
    [testKeyPair.keyId]: testKeyPair.publicKey
  };

  beforeEach(() => {
    sqliteDb = createInMemorySqliteDatabase();
  });

  afterEach(() => {
    if (sqliteDb) {
      sqliteDb.close();
    }
  });

  describe('Happy Path: Consistent Export, Packaging & Pre-Validation', () => {
    it('successfully extracts a consistent snapshot from local SQLite with schema validation, manifest, and signature', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      const exportResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-step26-valid-01',
        createdAt: '2026-10-21T20:00:00.000Z',
        environment: 'local_test',
        sourceDatabaseId: 'pastedrop-d1-local',
        signingKey: {
          keyId: testKeyPair.keyId,
          privateKey: testKeyPair.privateKey
        }
      });

      expect(exportResult.success).toBe(true);
      expect(exportResult.exportStatus).toBe('COMPLETED');
      expect(exportResult.isSynthetic).toBe(true);
      expect(exportResult.isSigned).toBe(true);
      expect(exportResult.provenance.pointInTimeConsistent).toBe(true);
      expect(exportResult.provenance.captureMethod).toBe('LOCAL_ATOMIC_READ_TRANSACTION');

      // Verify that validateExportedSnapshot accepts this bundle
      const validation = validateExportedSnapshot(exportResult.bundle, {
        trustedKeys,
        requireSignature: true,
        expectedSnapshotId: 'snap-step26-valid-01',
        expectedEnvironment: 'local_test',
        requirePointInTimeConsistency: true
      });

      expect(validation.valid).toBe(true);
      expect(validation.errors).toHaveLength(0);
      expect(validation.failures).toHaveLength(0);
    });
  });

  describe('Scenario 1: Missing Expected Tables or Schema Objects', () => {
    it('fails database schema validation and blocks export when a required table is missing', () => {
      // Create SQLite db with only pastes and system_state (missing sync_tombstones)
      sqliteDb.exec(`
        CREATE TABLE pastes (id TEXT PRIMARY KEY, content TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE system_state (id INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, primary_db TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL);
      `);

      const schemaCheck = validateDatabaseSchema(sqliteDb);
      expect(schemaCheck.valid).toBe(false);
      expect(schemaCheck.failures.some(f => f.category === 'MISSING_TABLE' && f.table === 'sync_tombstones')).toBe(true);

      // Attempting export must throw an explicit error before any transaction
      expect(() => {
        exportConsistentLocalSnapshot(sqliteDb, {
          snapshotId: 'snap-missing-table',
          createdAt: '2026-10-21T20:00:00.000Z'
        });
      }).toThrow(/Snapshot schema pre-validation failed/);
    });

    it('rejects a snapshot object that lacks required tables during validateExportedSnapshot', () => {
      const incompleteSnapshot = {
        pastes: [],
        // sync_tombstones missing
        system_state: []
      };

      const manifest = generateRecoveryManifest(incompleteSnapshot as any, {
        snapshotId: 'snap-missing-table-snap',
        createdAt: '2026-10-21T20:00:00.000Z'
      });

      const validation = validateExportedSnapshot({
        snapshot: incompleteSnapshot,
        manifest,
        provenance: {
          provenanceVersion: CURRENT_PROVENANCE_VERSION,
          sourceDatabaseId: 'test',
          environment: 'local_test',
          exportToolVersion: '1.0.0',
          captureMethod: 'LOCAL',
          pointInTimeConsistent: true,
          exportedAt: '2026-10-21T20:00:00.000Z',
          exportStatus: 'COMPLETED'
        }
      });

      expect(validation.valid).toBe(false);
      expect(validation.failures.some(f => f.category === 'MISSING_TABLE' && f.table === 'sync_tombstones')).toBe(true);
    });
  });

  describe('Scenario 2: Interrupted or Incomplete Export', () => {
    it('strictly rejects exports marked with status INCOMPLETE or FAILED', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      // Export marked INCOMPLETE
      const incompleteResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-incomplete',
        createdAt: '2026-10-21T20:00:00.000Z',
        exportStatus: 'INCOMPLETE'
      });

      expect(incompleteResult.exportStatus).toBe('INCOMPLETE');

      const validationIncomplete = validateExportedSnapshot(incompleteResult.bundle);
      expect(validationIncomplete.valid).toBe(false);
      expect(validationIncomplete.failures.some(f => f.category === 'INCOMPLETE_EXPORT')).toBe(true);

      // Export marked FAILED
      const failedResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-failed',
        createdAt: '2026-10-21T20:00:00.000Z',
        exportStatus: 'FAILED'
      });

      const validationFailed = validateExportedSnapshot(failedResult.bundle);
      expect(validationFailed.valid).toBe(false);
      expect(validationFailed.failures.some(f => f.category === 'FAILED_EXPORT')).toBe(true);
    });
  });

  describe('Scenario 3: Corrupted Snapshot Bytes (Tampered Row Data After Manifest Generation)', () => {
    it('detects canonical digest mismatch when row content is modified post-manifest', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      const exportResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-tampered-data',
        createdAt: '2026-10-21T20:00:00.000Z',
        signingKey: {
          keyId: testKeyPair.keyId,
          privateKey: testKeyPair.privateKey
        }
      });

      // Deliberately tamper with one row's content
      const tamperedBundle = JSON.parse(exportResult.serializedBundleJson);
      tamperedBundle.tables.pastes[0].content = 'MALICIOUS_TAMPERED_CONTENT_INJECTION';

      const validation = validateExportedSnapshot(tamperedBundle, {
        trustedKeys
      });

      expect(validation.valid).toBe(false);
      expect(validation.failures.some(f => f.category === 'DIGEST' && f.table === 'pastes')).toBe(true);
    });
  });

  describe('Scenario 4: Incorrect Manifest Digest', () => {
    it('fails validation when manifest declared digest does not match computed table digest', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      const exportResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-wrong-digest',
        createdAt: '2026-10-21T20:00:00.000Z'
      });

      const tamperedBundle = JSON.parse(exportResult.serializedBundleJson);
      // Alter the declared manifest sha256
      tamperedBundle.manifest.tables.pastes.sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

      const validation = validateExportedSnapshot(tamperedBundle);
      expect(validation.valid).toBe(false);
      expect(validation.failures.some(f => f.category === 'DIGEST' && f.table === 'pastes')).toBe(true);
    });
  });

  describe('Scenario 5: Missing or Mismatched Manifest Metadata', () => {
    it('rejects snapshots with missing or mismatched snapshotId or timestamp', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      const exportResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-meta-test',
        createdAt: '2026-10-21T20:00:00.000Z'
      });

      // Mismatch between expectedSnapshotId and manifest snapshotId
      const validationMismatch = validateExportedSnapshot(exportResult.bundle, {
        expectedSnapshotId: 'expected-different-snapshot-id'
      });
      expect(validationMismatch.valid).toBe(false);
      expect(validationMismatch.failures.some(f => f.category === 'SNAPSHOT_ID')).toBe(true);

      // Missing snapshotId in manifest
      const tamperedBundle = JSON.parse(exportResult.serializedBundleJson);
      tamperedBundle.manifest.snapshotId = '';
      tamperedBundle.manifest.snapshot_id = '';
      tamperedBundle.snapshotId = '';

      const validationMissingId = validateExportedSnapshot(tamperedBundle);
      expect(validationMissingId.valid).toBe(false);
      expect(validationMissingId.failures.some(f => f.category === 'SNAPSHOT_ID')).toBe(true);
    });
  });

  describe('Scenario 6: Unsupported Manifest Version', () => {
    it('rejects snapshots declaring an unsupported manifest version', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      const exportResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-version-test',
        createdAt: '2026-10-21T20:00:00.000Z'
      });

      const tamperedBundle = JSON.parse(exportResult.serializedBundleJson);
      tamperedBundle.manifest.manifestVersion = 999;
      tamperedBundle.manifest.manifest_version = 999;

      const validation = validateExportedSnapshot(tamperedBundle);
      expect(validation.valid).toBe(false);
      expect(validation.failures.some(f => f.category === 'VERSION')).toBe(true);
    });
  });

  describe('Scenario 7: Missing or Invalid Signature', () => {
    it('fails validation when signature is required but missing', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      // Export unsigned
      const exportResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-unsigned',
        createdAt: '2026-10-21T20:00:00.000Z'
      });

      const validation = validateExportedSnapshot(exportResult.bundle, {
        requireSignature: true
      });

      expect(validation.valid).toBe(false);
      expect(validation.failures.some(f => f.category === 'MISSING_SIGNATURE')).toBe(true);
    });

    it('fails validation when signature is signed by an untrusted key', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      const untrustedKey = generateEphemeralTestKeyPair('key-untrusted-01');

      const exportResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-untrusted-key',
        createdAt: '2026-10-21T20:00:00.000Z',
        signingKey: {
          keyId: untrustedKey.keyId,
          privateKey: untrustedKey.privateKey
        }
      });

      // Validate against trustedKeys (which does not include untrustedKey)
      const validation = validateExportedSnapshot(exportResult.bundle, {
        trustedKeys,
        requireSignature: true
      });

      expect(validation.valid).toBe(false);
      expect(validation.failures.some(f => f.category === 'UNKNOWN_KEY_ID')).toBe(true);
    });

    it('fails validation when signature bytes are corrupted', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      const exportResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-corrupt-sig',
        createdAt: '2026-10-21T20:00:00.000Z',
        signingKey: {
          keyId: testKeyPair.keyId,
          privateKey: testKeyPair.privateKey
        }
      });

      const tamperedBundle = JSON.parse(exportResult.serializedBundleJson);
      // Flip the last 4 characters of the signature hex
      tamperedBundle.signature.signature =
        tamperedBundle.signature.signature.slice(0, 124) + '0000';

      const validation = validateExportedSnapshot(tamperedBundle, {
        trustedKeys,
        requireSignature: true
      });

      expect(validation.valid).toBe(false);
      expect(validation.failures.some(f => f.category === 'SIGNATURE_INVALID')).toBe(true);
    });
  });

  describe('Scenario 8: Mismatch Between Declared and Actual Exported Row Counts', () => {
    it('detects discrepancy when manifest declared count does not match row array length', () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      const exportResult = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-count-mismatch',
        createdAt: '2026-10-21T20:00:00.000Z'
      });

      const tamperedBundle = JSON.parse(exportResult.serializedBundleJson);
      // Manifest claims 100 pastes, but actual rows array has 8
      tamperedBundle.manifest.tables.pastes.rowCount = 100;
      tamperedBundle.manifest.expectedCounts.pastes = 100;

      const validation = validateExportedSnapshot(tamperedBundle);
      expect(validation.valid).toBe(false);
      expect(validation.failures.some(f => f.category === 'ROW_COUNT' && f.table === 'pastes')).toBe(true);
    });
  });

  describe('Scenario 9: Syntactically Valid SQLite Failing Schema/Integrity Validation', () => {
    it('detects missing required columns on syntactically valid SQLite tables', () => {
      // Create valid SQLite tables but pastes is missing content and created_at
      sqliteDb.exec(`
        CREATE TABLE pastes (id TEXT PRIMARY KEY);
        CREATE TABLE sync_tombstones (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
        CREATE TABLE system_state (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL, primary_db TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL);
      `);

      const schemaCheck = validateDatabaseSchema(sqliteDb);
      expect(schemaCheck.valid).toBe(false);
      expect(schemaCheck.failures.some(f => f.category === 'MISSING_COLUMN' && f.column === 'content')).toBe(true);
      expect(schemaCheck.failures.some(f => f.category === 'MISSING_COLUMN' && f.column === 'created_at')).toBe(true);

      // exportConsistentLocalSnapshot fails closed before reading data
      expect(() => {
        exportConsistentLocalSnapshot(sqliteDb, {
          snapshotId: 'snap-missing-cols',
          createdAt: '2026-10-21T20:00:00.000Z'
        });
      }).toThrow(/Snapshot schema pre-validation failed/);
    });

    it('rejects unauthorized tables (such as sync_outbox) in snapshot dataset', () => {
      const snapshotWithOutbox = {
        pastes: [{ id: 'p1', content: 'test', created_at: 1000 }],
        sync_tombstones: [],
        system_state: [{ id: 1, epoch: 1, primary_db: 'D1', status: 'PRIMARY', updated_at: 1000 }],
        sync_outbox: [{ id: 1, event: 'INSERT' }] // Strictly forbidden from cold-restore
      };

      const schemaRes = validateSnapshotSchema(snapshotWithOutbox as any);
      expect(schemaRes.valid).toBe(false);
      expect(schemaRes.failures.some(f => f.category === 'UNAUTHORIZED_TABLE' && f.table === 'sync_outbox')).toBe(true);
    });
  });

  describe('Scenario 10: Explicit Rejection of Incomplete Snapshot by Recovery Pipeline', () => {
    it('ensures recovery execution contract Gate 1 strictly blocks recovery on a snapshot marked INCOMPLETE', async () => {
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, createRealisticSyntheticSnapshot());

      const incompleteExport = exportConsistentLocalSnapshot(sqliteDb, {
        snapshotId: 'snap-pipeline-incomplete-test',
        createdAt: '2026-10-21T20:00:00.000Z',
        exportStatus: 'INCOMPLETE',
        signingKey: {
          keyId: testKeyPair.keyId,
          privateKey: testKeyPair.privateKey
        }
      });

      // Submit this incomplete bundle to the full recovery contract
      const recoveryRequest: RecoveryExecutionRequest = {
        bundle: incompleteExport.bundle,
        target: {
          targetDatabaseId: 'pastedrop-standby-pg',
          targetEnvironment: 'local_test',
          targetMode: 'RECOVERY_TARGET'
        },
        authorization: {
          authorizationToken: 'secret-token',
          operatorId: 'dr-lead',
          authorizationReference: 'DR-DRILL-STEP26'
        },
        keyStore: trustedKeys,
        options: {
          expectedAdminToken: 'secret-token'
        }
      };

      const result = await executeRecoveryContract(recoveryRequest);

      // Verify that Gate 1 fails closed
      expect(result.success).toBe(false);
      expect(result.terminalGate).toBe('BUNDLE_INTEGRITY');
      expect(result.error).toContain('Gate 1 (Bundle Integrity) Failed');
      expect(result.error).toContain('INCOMPLETE');

      // Verify audit trail recorded failure at Gate 1
      const failureEvent = result.auditEvents.find(
        e => e.gate === 'BUNDLE_INTEGRITY' && e.status === 'FAILURE'
      );
      expect(failureEvent).toBeDefined();
      expect(failureEvent?.summary).toContain('INCOMPLETE');
    });
  });
});
