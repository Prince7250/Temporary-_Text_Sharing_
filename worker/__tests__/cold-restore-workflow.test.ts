import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  runLocalColdRestoreWorkflow,
  createRealisticSyntheticSnapshot,
  createInMemorySqliteDatabase,
  initializeSqliteD1Schema,
  seedSqliteDatabase,
  extractSqliteSnapshot,
  RawSqliteSnapshot,
  SqliteDatabaseClient
} from '../../scripts/dr/cold-restore-workflow';
import { verifyColdRestoreParity } from '../../scripts/dr/cold-restore-parity';
import { convertPasteDataset, convertTombstoneDataset, convertSystemStateDataset } from '../../scripts/dr/cold-restore-etl';

describe('Local Cold-Restore End-to-End Workflow (scripts/dr/cold-restore-workflow.ts)', () => {
  let pg: PGlite;

  beforeEach(() => {
    pg = new PGlite();
  });

  afterEach(async () => {
    if (pg) {
      await pg.close();
    }
  });

  describe('1. Full End-to-End Recovery Success', () => {
    it('executes ETL -> PGlite Restore -> Parity Verification successfully on a realistic snapshot', async () => {
      const snapshot: RawSqliteSnapshot = createRealisticSyntheticSnapshot();

      const result = await runLocalColdRestoreWorkflow(snapshot, { targetPg: pg });

      expect(result.success).toBe(true);
      expect(result.phase).toBe('COMPLETE');
      expect(result.error).toBeUndefined();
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

      // Verify parity report
      expect(result.parityReport).toBeDefined();
      expect(result.parityReport!.success).toBe(true);
      expect(result.parityReport!.totalDifferences).toBe(0);

      expect(result.parityReport!.tables.pastes.digestMatch).toBe(true);
      expect(result.parityReport!.tables.sync_tombstones.digestMatch).toBe(true);
      expect(result.parityReport!.tables.system_state.digestMatch).toBe(true);

      // Verify metadata view audit
      expect(result.parityReport!.viewAudit.isSecurityShielded).toBe(true);
      expect(result.parityReport!.viewAudit.rowCountMatchesPastes).toBe(true);
      expect(result.parityReport!.viewAudit.hasPasswordEvaluationsClean).toBe(true);
      expect(result.parityReport!.viewAudit.exposedForbiddenColumns).toHaveLength(0);
    });
  });

  describe('2. SQLite Source Extraction Integration Roundtrip', () => {
    it('seeds SQLite in-memory D1 database, extracts snapshot, and completes end-to-end restore', async () => {
      const sqliteDb: SqliteDatabaseClient = createInMemorySqliteDatabase();

      try {
        // 1. Initialize SQLite D1 schema
        initializeSqliteD1Schema(sqliteDb);

        // 2. Seed realistic synthetic fixture
        const fixture = createRealisticSyntheticSnapshot();
        seedSqliteDatabase(sqliteDb, fixture);

        // 3. Extract raw SQLite rows as an export snapshot
        const extractedSnapshot = extractSqliteSnapshot(sqliteDb);

        expect(extractedSnapshot.pastes).toHaveLength(8);
        expect(extractedSnapshot.sync_tombstones).toHaveLength(2);
        expect(extractedSnapshot.system_state).toHaveLength(1);

        // 4. Run end-to-end workflow on the extracted SQLite snapshot
        const result = await runLocalColdRestoreWorkflow(extractedSnapshot, { targetPg: pg });

        expect(result.success).toBe(true);
        expect(result.phase).toBe('COMPLETE');
        expect(result.parityReport!.success).toBe(true);
        expect(result.parityReport!.totalDifferences).toBe(0);
      } finally {
        sqliteDb.close();
      }
    });
  });

  describe('3. Parity Discrepancy Detection in Workflow', () => {
    it('detects a deliberately missing row post-restore', async () => {
      const snapshot = createRealisticSyntheticSnapshot();

      // 1. Run workflow to restore data
      const initialResult = await runLocalColdRestoreWorkflow(snapshot, { targetPg: pg });
      expect(initialResult.success).toBe(true);

      // 2. Deliberately drop a row in target PostgreSQL
      await pg.exec("DELETE FROM pastes WHERE id = 'paste_unicode_3'");

      // 3. Re-run parity verifier
      const restoreDataset = {
        pastes: convertPasteDataset(snapshot.pastes),
        tombstones: convertTombstoneDataset(snapshot.sync_tombstones),
        systemState: convertSystemStateDataset(snapshot.system_state)[0]
      };
      const parityReport = await verifyColdRestoreParity(pg, restoreDataset);

      expect(parityReport.success).toBe(false);
      expect(parityReport.tables.pastes.missingInTarget).toEqual(['paste_unicode_3']);
      expect(parityReport.tables.pastes.digestMatch).toBe(false);
      expect(parityReport.totalDifferences).toBe(1);
    });

    it('detects a deliberately modified field value post-restore', async () => {
      const snapshot = createRealisticSyntheticSnapshot();

      const initialResult = await runLocalColdRestoreWorkflow(snapshot, { targetPg: pg });
      expect(initialResult.success).toBe(true);

      // Tamper with views_remaining
      await pg.exec("UPDATE pastes SET views_remaining = 99 WHERE id = 'paste_view_limit_7'");

      const restoreDataset = {
        pastes: convertPasteDataset(snapshot.pastes),
        tombstones: convertTombstoneDataset(snapshot.sync_tombstones),
        systemState: convertSystemStateDataset(snapshot.system_state)[0]
      };
      const parityReport = await verifyColdRestoreParity(pg, restoreDataset);

      expect(parityReport.success).toBe(false);
      expect(parityReport.tables.pastes.changedFields).toEqual([
        { id: 'paste_view_limit_7', field: 'views_remaining', sourceValue: 4, targetValue: 99 }
      ]);
      expect(parityReport.tables.pastes.digestMatch).toBe(false);
      expect(parityReport.totalDifferences).toBe(1);
    });
  });

  describe('4. Failed Restore with Atomic Rollback and Clean Retry', () => {
    it('rolls back completely on poison pill and succeeds on corrected retry without TRUNCATE', async () => {
      // 1. Create a poisoned snapshot containing a duplicate paste ID
      const poisonedSnapshot = createRealisticSyntheticSnapshot();
      poisonedSnapshot.pastes.push({
        id: 'paste_ordinary_1', // Duplicate ID
        content: 'Poison duplicate content',
        created_at: 1700000000,
        expires_at: null,
        password_hash: null,
        password_salt: null,
        max_views: null,
        views_remaining: null,
        version: 1
      });

      // 2. Run workflow on poisoned snapshot
      const failedResult = await runLocalColdRestoreWorkflow(poisonedSnapshot, { targetPg: pg });

      expect(failedResult.success).toBe(false);
      expect(failedResult.phase).toBe('RESTORE');
      expect(failedResult.error).toMatch(/Restore Execution Failed/);

      // Verify target PostgreSQL has 0 rows due to atomic rollback
      const countCheck = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
      expect(Number(countCheck.rows[0].count)).toBe(0);

      // 3. Remove the poison duplicate from snapshot (clean dataset)
      const cleanSnapshot = createRealisticSyntheticSnapshot();

      // 4. Retry the workflow on the EXACT SAME database instance WITHOUT calling TRUNCATE
      const retriedResult = await runLocalColdRestoreWorkflow(cleanSnapshot, {
        targetPg: pg,
        initializeSchema: false // Schema is already initialized
      });

      expect(retriedResult.success).toBe(true);
      expect(retriedResult.phase).toBe('COMPLETE');
      expect(retriedResult.restoredCounts.pastes).toBe(8);

      const finalCount = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
      expect(Number(finalCount.rows[0].count)).toBe(8);
    });
  });

  describe('5. Standalone Execution Mode', () => {
    it('creates, initializes, verifies, and disposes its own PGlite instance when none is passed', async () => {
      const snapshot = createRealisticSyntheticSnapshot();

      // No targetPg passed; workflow manages lifecycle
      const result = await runLocalColdRestoreWorkflow(snapshot);

      expect(result.success).toBe(true);
      expect(result.phase).toBe('COMPLETE');
      expect(result.parityReport!.success).toBe(true);
    });
  });

});
