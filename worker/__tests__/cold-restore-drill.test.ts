import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  runRecoveryDrill,
  sanitizeErrorMessage,
  FaultInjectingDatabaseClient,
  RecoveryDrillReport
} from '../../scripts/dr/cold-restore-drill';
import {
  createRealisticSyntheticSnapshot,
  createInMemorySqliteDatabase,
  initializeSqliteD1Schema,
  seedSqliteDatabase,
  RawSqliteSnapshot
} from '../../scripts/dr/cold-restore-workflow';
import {
  exportRecoveryBundle,
  CURRENT_BUNDLE_VERSION
} from '../../scripts/dr/cold-restore-bundle';
import { CURRENT_SOURCE_SCHEMA_VERSION } from '../../scripts/dr/cold-restore-manifest';

describe('Txtli Cold-Restore Recovery Drill & Failure Simulation (scripts/dr/cold-restore-drill.ts)', () => {
  const FIXED_START = '2026-10-20T12:00:00.000Z';
  const FIXED_END = '2026-10-20T12:00:05.000Z';
  const DRILL_ID = 'drill_sim_001';
  const SNAPSHOT_ID = 'snap_synthetic_epoch1_001';

  let cleanSnapshot: RawSqliteSnapshot;

  beforeEach(() => {
    cleanSnapshot = createRealisticSyntheticSnapshot();
  });

  describe('1. Baseline Successful Recovery Drill', () => {
    it('executes the full 7-step drill pipeline and returns PASSED with zero parity differences', async () => {
      const report: RecoveryDrillReport = await runRecoveryDrill({
        drillId: DRILL_ID,
        snapshotId: SNAPSHOT_ID,
        sourceSnapshot: cleanSnapshot,
        startedAt: FIXED_START,
        completedAt: FIXED_END
      });

      // Overall status assertions
      expect(report.overallResult).toBe('PASSED');
      expect(report.drillId).toBe(DRILL_ID);
      expect(report.snapshotId).toBe(SNAPSHOT_ID);
      expect(report.sourceSchemaVersion).toBe(CURRENT_SOURCE_SCHEMA_VERSION);
      expect(report.startedAt).toBe(FIXED_START);
      expect(report.completedAt).toBe(FIXED_END);

      // Phase statuses
      expect(report.validationStatus).toBe('PASSED');
      expect(report.restoreStatus).toBe('PASSED');
      expect(report.parityStatus).toBe('PASSED');
      expect(report.cleanupStatus).toBe('CLEANED');

      // Phase breakdown
      expect(report.phases.bundleValidation.status).toBe('PASSED');
      expect(report.phases.manifestValidation.status).toBe('PASSED');
      expect(report.phases.etlConversion.status).toBe('PASSED');
      expect(report.phases.restoreExecution.status).toBe('PASSED');
      expect(report.phases.parityVerification.status).toBe('PASSED');
      expect(report.phases.resourceCleanup.status).toBe('CLEANED');

      // Restored row counts
      expect(report.restoredCounts).toEqual({
        pastes: 8,
        sync_tombstones: 2,
        system_state: 1
      });

      // Parity discrepancies
      expect(report.parityDiscrepancies.totalDifferences).toBe(0);
      expect(report.parityDiscrepancies.missingInTarget).toHaveLength(0);
      expect(report.parityDiscrepancies.unexpectedInTarget).toHaveLength(0);
      expect(report.parityDiscrepancies.changedFields).toHaveLength(0);

      // Failures list
      expect(report.failures).toHaveLength(0);
    });
  });

  describe('2. Scenario A: Invalid or Corrupted Bundle', () => {
    it('fails closed on malformed JSON before target DB initialization', async () => {
      const targetPg = new PGlite();

      try {
        const report = await runRecoveryDrill({
          bundleInput: 'NOT_VALID_JSON{malformed',
          targetPg,
          startedAt: FIXED_START,
          completedAt: FIXED_END
        });

        expect(report.overallResult).toBe('FAILED');
        expect(report.validationStatus).toBe('FAILED');
        expect(report.restoreStatus).toBe('SKIPPED');
        expect(report.parityStatus).toBe('SKIPPED');
        expect(report.phases.bundleValidation.errorCode).toBe('MALFORMED_JSON');

        // Verify target PostgreSQL had ZERO tables created (strict fail-closed)
        const check = await targetPg.query<{ count: string }>(
          "SELECT count(*)::text as count FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'pastes'"
        );
        expect(Number(check.rows[0].count)).toBe(0);
      } finally {
        await targetPg.close();
      }
    });

    it('fails closed on corrupted content (digest mismatch) before target DB initialization', async () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_START
      });

      // Corrupt paste content
      bundle.tables.pastes[0].content = (bundle.tables.pastes[0].content as string) + ' [CORRUPTED_TAMPER]';

      const targetPg = new PGlite();

      try {
        const report = await runRecoveryDrill({
          bundleInput: bundle,
          targetPg,
          startedAt: FIXED_START,
          completedAt: FIXED_END
        });

        expect(report.overallResult).toBe('FAILED');
        expect(report.validationStatus).toBe('FAILED');
        expect(report.restoreStatus).toBe('SKIPPED');
        expect(report.failures[0].code).toBe('DIGEST');

        // Zero tables created in target PostgreSQL
        const check = await targetPg.query<{ count: string }>(
          "SELECT count(*)::text as count FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'pastes'"
        );
        expect(Number(check.rows[0].count)).toBe(0);
      } finally {
        await targetPg.close();
      }
    });

    it('fails closed on missing required tables', async () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_START
      });

      delete (bundle.tables as any).pastes;

      const report = await runRecoveryDrill({
        bundleInput: bundle,
        startedAt: FIXED_START,
        completedAt: FIXED_END
      });

      expect(report.overallResult).toBe('FAILED');
      expect(report.validationStatus).toBe('FAILED');
      expect(report.restoreStatus).toBe('SKIPPED');
      expect(report.failures.some(f => f.code === 'MISSING_TABLE')).toBe(true);
    });

    it('fails closed on unsupported bundle version', async () => {
      const { bundle } = exportRecoveryBundle(cleanSnapshot, {
        snapshotId: SNAPSHOT_ID,
        createdAt: FIXED_START
      });

      bundle.bundleVersion = 999;
      delete bundle.bundle_version;

      const report = await runRecoveryDrill({
        bundleInput: bundle,
        startedAt: FIXED_START,
        completedAt: FIXED_END
      });

      expect(report.overallResult).toBe('FAILED');
      expect(report.validationStatus).toBe('FAILED');
      expect(report.failures.some(f => f.code === 'VERSION')).toBe(true);
    });
  });

  describe('3. Scenario B: Interrupted Restoration & Transactional Rollback', () => {
    it('rolls back completely when restoration is interrupted mid-transaction and leaves 0 rows', async () => {
      const targetPg = new PGlite();

      try {
        // Inject fault after 3 inserts have occurred inside the restore transaction
        const report = await runRecoveryDrill({
          sourceSnapshot: cleanSnapshot,
          targetPg,
          faultInjection: {
            failAfterInsertCount: 3,
            errorMessage: 'Network partition simulated mid-transaction'
          },
          startedAt: FIXED_START,
          completedAt: FIXED_END
        });

        expect(report.overallResult).toBe('FAILED');
        expect(report.validationStatus).toBe('PASSED');
        expect(report.restoreStatus).toBe('FAILED');
        expect(report.parityStatus).toBe('SKIPPED');
        expect(report.phases.restoreExecution.errorCode).toBe('RESTORE_EXECUTION_ERROR');
        expect(report.phases.restoreExecution.error).toMatch(/Network partition simulated/);

        // Verify transaction rolled back completely: 0 rows exist in pastes
        const countRes = await targetPg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
        expect(Number(countRes.rows[0].count)).toBe(0);

        // Verify clean retry on the exact same targetPg WITHOUT calling TRUNCATE succeeds
        const retryReport = await runRecoveryDrill({
          sourceSnapshot: cleanSnapshot,
          targetPg,
          initializeSchema: false, // Schema already exists
          startedAt: FIXED_START,
          completedAt: FIXED_END
        });

        expect(retryReport.overallResult).toBe('PASSED');
        expect(retryReport.restoreStatus).toBe('PASSED');
        expect(retryReport.restoredCounts.pastes).toBe(8);

        const finalCount = await targetPg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
        expect(Number(finalCount.rows[0].count)).toBe(8);
      } finally {
        await targetPg.close();
      }
    });
  });

  describe('4. Scenario C: Duplicate IDs & Constraint Violations', () => {
    it('fails safely and rolls back when duplicate paste primary keys are injected', async () => {
      const dupSnapshot = createRealisticSyntheticSnapshot();
      // Add duplicate paste row
      dupSnapshot.pastes.push({ ...dupSnapshot.pastes[0] });

      const report = await runRecoveryDrill({
        sourceSnapshot: dupSnapshot,
        startedAt: FIXED_START,
        completedAt: FIXED_END
      });

      expect(report.overallResult).toBe('FAILED');
      expect(report.validationStatus).toBe('FAILED');
      expect(report.restoreStatus).toBe('SKIPPED');
      expect(report.failures.some(f => f.code === 'DUPLICATE_KEY')).toBe(true);
    });

    it('fails safely and rolls back when system_state check constraint is violated', async () => {
      const badStateSnapshot = createRealisticSyntheticSnapshot();
      // Violate check constraint: id must be 1, set to 2
      badStateSnapshot.system_state[0].id = 2 as any;

      const report = await runRecoveryDrill({
        sourceSnapshot: badStateSnapshot,
        startedAt: FIXED_START,
        completedAt: FIXED_END
      });

      expect(report.overallResult).toBe('FAILED');
      expect(report.validationStatus).toBe('FAILED');
      expect(report.failures.some(f => f.code === 'MALFORMED_RECORD')).toBe(true);
    });
  });

  describe('5. Scenario D: Schema Incompatibility', () => {
    it('rejects unsupported source schema version before target DB initialization', async () => {
      const targetPg = new PGlite();

      try {
        const report = await runRecoveryDrill({
          sourceSnapshot: cleanSnapshot,
          sourceSchemaVersion: 99, // Unsupported schema version
          targetPg,
          startedAt: FIXED_START,
          completedAt: FIXED_END
        });

        expect(report.overallResult).toBe('FAILED');
        expect(report.validationStatus).toBe('FAILED');
        expect(report.restoreStatus).toBe('SKIPPED');
        expect(report.failures.some(f => f.code === 'SCHEMA_VERSION')).toBe(true);

        // Verify zero tables created in target PostgreSQL
        const check = await targetPg.query<{ count: string }>(
          "SELECT count(*)::text as count FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'pastes'"
        );
        expect(Number(check.rows[0].count)).toBe(0);
      } finally {
        await targetPg.close();
      }
    });

    it('reports target schema incompatibility explicitly without attempting automatic migration', async () => {
      const targetPg = new PGlite();

      try {
        // Create an incompatible schema manually (missing 'content' column)
        await targetPg.exec(`
          CREATE TABLE pastes (
            id TEXT PRIMARY KEY,
            incompatible_wrong_col TEXT
          );
        `);

        const report = await runRecoveryDrill({
          sourceSnapshot: cleanSnapshot,
          targetPg,
          initializeSchema: false, // Don't run standard DDL
          startedAt: FIXED_START,
          completedAt: FIXED_END
        });

        expect(report.overallResult).toBe('FAILED');
        expect(report.validationStatus).toBe('PASSED');
        expect(report.restoreStatus).toBe('FAILED');
        expect(report.phases.restoreExecution.errorCode).toBe('RESTORE_EXECUTION_ERROR');
        expect(report.phases.restoreExecution.error).toMatch(/content/);
      } finally {
        await targetPg.close();
      }
    });
  });

  describe('6. Scenario E: Parity Failure Detection', () => {
    it('detects a removed row post-restore and marks overall drill as FAILED', async () => {
      const report = await runRecoveryDrill({
        sourceSnapshot: cleanSnapshot,
        startedAt: FIXED_START,
        completedAt: FIXED_END,
        mutateTargetBeforeParity: async (db) => {
          // Deliberately drop a restored row
          await db.query("DELETE FROM pastes WHERE id = 'paste_unicode_3'");
        }
      });

      expect(report.overallResult).toBe('FAILED');
      expect(report.validationStatus).toBe('PASSED');
      expect(report.restoreStatus).toBe('PASSED');
      expect(report.parityStatus).toBe('FAILED');
      expect(report.phases.parityVerification.status).toBe('FAILED');
      expect(report.phases.parityVerification.errorCode).toBe('PARITY_DISCREPANCY');

      // Verify discrepancy was documented explicitly
      expect(report.parityDiscrepancies.totalDifferences).toBe(1);
      expect(report.parityDiscrepancies.missingInTarget).toContain('paste_unicode_3');
    });

    it('detects a tampered field value post-restore and refuses to mark parity as PASSED', async () => {
      const report = await runRecoveryDrill({
        sourceSnapshot: cleanSnapshot,
        startedAt: FIXED_START,
        completedAt: FIXED_END,
        mutateTargetBeforeParity: async (db) => {
          // Tamper with views_remaining
          await db.query("UPDATE pastes SET views_remaining = 888 WHERE id = 'paste_view_limit_7'");
        }
      });

      expect(report.overallResult).toBe('FAILED');
      expect(report.parityStatus).toBe('FAILED');
      expect(report.parityDiscrepancies.totalDifferences).toBe(1);
      expect(report.parityDiscrepancies.changedFields).toEqual([
        { id: 'paste_view_limit_7', field: 'views_remaining', sourceValue: 4, targetValue: 888 }
      ]);
    });
  });

  describe('7. Scenario F: Comprehensive Retry Behavior', () => {
    it('recovers cleanly after a bundle validation failure followed by a corrected bundle', async () => {
      const targetPg = new PGlite();

      try {
        // Step 1: Failed bundle validation
        const failedReport = await runRecoveryDrill({
          bundleInput: 'MALFORMED_JSON_STRING',
          targetPg,
          startedAt: FIXED_START,
          completedAt: FIXED_END
        });
        expect(failedReport.overallResult).toBe('FAILED');
        expect(failedReport.validationStatus).toBe('FAILED');

        // Step 2: Clean retry with valid bundle
        const retryReport = await runRecoveryDrill({
          sourceSnapshot: cleanSnapshot,
          targetPg,
          startedAt: FIXED_START,
          completedAt: FIXED_END
        });

        expect(retryReport.overallResult).toBe('PASSED');
        expect(retryReport.validationStatus).toBe('PASSED');
        expect(retryReport.restoreStatus).toBe('PASSED');
        expect(retryReport.parityStatus).toBe('PASSED');
        expect(retryReport.restoredCounts.pastes).toBe(8);
      } finally {
        await targetPg.close();
      }
    });

    it('recovers cleanly after a parity failure by running a fresh drill on a fresh disposable target', async () => {
      // Step 1: Drill with parity failure
      const failedReport = await runRecoveryDrill({
        sourceSnapshot: cleanSnapshot,
        mutateTargetBeforeParity: async (db) => {
          await db.query("DELETE FROM sync_tombstones WHERE id = 'tombstone_deleted_1'");
        }
      });
      expect(failedReport.overallResult).toBe('FAILED');
      expect(failedReport.parityStatus).toBe('FAILED');

      // Step 2: Clean retry with fresh disposable target
      const cleanReport = await runRecoveryDrill({
        sourceSnapshot: cleanSnapshot,
        startedAt: FIXED_START,
        completedAt: FIXED_END
      });

      expect(cleanReport.overallResult).toBe('PASSED');
      expect(cleanReport.parityStatus).toBe('PASSED');
      expect(cleanReport.parityDiscrepancies.totalDifferences).toBe(0);
    });
  });

  describe('8. Scenario G: Resource Cleanup Verification', () => {
    it('disposes of disposable PGlite database when validation fails', async () => {
      let createdPg: PGlite | undefined;

      // Mock PGlite creation to capture reference
      const report = await runRecoveryDrill({
        bundleInput: 'BAD_JSON'
      });

      expect(report.cleanupStatus).toBe('CLEANED');
      expect(report.phases.resourceCleanup.status).toBe('CLEANED');
    });

    it('disposes of disposable PGlite database on full success', async () => {
      const report = await runRecoveryDrill({
        sourceSnapshot: cleanSnapshot
      });

      expect(report.overallResult).toBe('PASSED');
      expect(report.cleanupStatus).toBe('CLEANED');
      expect(report.phases.resourceCleanup.status).toBe('CLEANED');
      expect(report.phases.resourceCleanup.cleanedResources).toContain('closed disposable target PGlite instance');
    });

    it('disposes of in-memory SQLite database connection when passed', async () => {
      const sqliteDb = createInMemorySqliteDatabase();
      initializeSqliteD1Schema(sqliteDb);
      seedSqliteDatabase(sqliteDb, cleanSnapshot);

      const report = await runRecoveryDrill({
        sourceSnapshot: cleanSnapshot,
        sqliteDb,
        startedAt: FIXED_START,
        completedAt: FIXED_END
      });

      expect(report.overallResult).toBe('PASSED');
      expect(report.cleanupStatus).toBe('CLEANED');
      expect(report.phases.resourceCleanup.cleanedResources).toContain('closed in-memory SQLite database');

      // Verify SQLite connection was actually closed
      expect(() => {
        sqliteDb.exec('SELECT 1');
      }).toThrow(/database is not open/);
    });
  });

  describe('9. Sanitization & Deterministic Reporting', () => {
    it('sanitizes connection strings and passwords from failure logs', () => {
      const unsanitized = 'Connection error: postgres://postgres:super_secret_password@db.supabase.co:5432/postgres?sslmode=require token=secret_token_123';
      const sanitized = sanitizeErrorMessage(unsanitized);

      expect(sanitized).not.toContain('super_secret_password');
      expect(sanitized).not.toContain('secret_token_123');
      expect(sanitized).toContain('postgres://[REDACTED]@');
      expect(sanitized).toContain('token=[REDACTED]');
    });

    it('uses deterministic clock function when provided', async () => {
      let tick = 0;
      const deterministicClock = () => {
        tick += 1000;
        return new Date(1700000000000 + tick).toISOString();
      };

      const report = await runRecoveryDrill({
        sourceSnapshot: cleanSnapshot,
        clock: deterministicClock
      });

      expect(report.startedAt).toBe('2023-11-14T22:13:21.000Z');
      expect(report.completedAt).toBe('2023-11-14T22:13:22.000Z');
    });

    it('enforces overallResult === FAILED if any phase fails or is skipped', async () => {
      // Create drill with skipped restore due to bundle validation failure
      const report = await runRecoveryDrill({
        bundleInput: '{ "invalid": true }'
      });

      expect(report.overallResult).toBe('FAILED');
    });
  });
});
