/**
 * Txtli Disaster Recovery — Local Cold-Restore Engine
 * 
 * Provides atomic, transaction-safe restoration of pre-converted D1 datasets
 * into a disposable PostgreSQL (PGlite) instance.
 * 
 * Architectural Invariants:
 * - D1 remains Primary Epoch 1.
 * - Supabase PostgreSQL remains strictly read-only Standby Epoch 1.
 * - All operations run within a single atomic PostgreSQL transaction (all-or-nothing).
 * - Zero TRUNCATE-based retry logic.
 * - Parameterized inserts exclusively; zero SQL construction from values.
 * - Table allowlisting strictly enforced: pastes, sync_tombstones, system_state only.
 * - Never restores sync_outbox.
 */

import {
  ConvertedPostgresPaste,
  ConvertedPostgresTombstone,
  ConvertedPostgresSystemState,
  buildPasteInsert,
  buildTombstoneInsert,
  buildSystemStateInsert,
  isRestorableTable,
  RESTORABLE_TABLES
} from './cold-restore-etl';
import {
  runTargetCompatibilityPreflight,
  TargetPreflightResult,
  TargetPreflightOptions
} from './cold-restore-preflight';

export {
  runTargetCompatibilityPreflight
};
export type {
  TargetPreflightResult,
  TargetPreflightOptions
};

export class RestoreExecutionError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'RestoreExecutionError';
  }
}

export interface RestoreDatabaseClient {
  query<T = any>(query: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec?(sql: string): Promise<any>;
}

export interface RestoreDataset {
  pastes?: ConvertedPostgresPaste[];
  tombstones?: ConvertedPostgresTombstone[];
  systemState?: ConvertedPostgresSystemState;
  [tableName: string]: unknown;
}

export interface RestoreOptions {
  /**
   * If true, verifies system_state table contains a valid active/standby record post-restore.
   * Default: true if systemState is provided in dataset.
   */
  requireSystemState?: boolean;

  /**
   * If true (default), runs read-only target compatibility preflight before opening the restore transaction.
   * Set to false only for synthetic unit tests that specifically bypass preflight.
   */
  runPreflight?: boolean;

  /**
   * Optional configuration overrides for the target compatibility preflight.
   */
  preflightOptions?: TargetPreflightOptions;
}

export interface RestoreResult {
  success: boolean;
  restoredCounts: {
    pastes: number;
    sync_tombstones: number;
    system_state: number;
  };
  durationMs: number;
  preflightResult?: TargetPreflightResult;
}

export interface PostRestoreVerification {
  pastesCount: number;
  tombstonesCount: number;
  systemStateCount: number;
  pastesUnique: boolean;
  tombstonesUnique: boolean;
  systemStateValid: boolean;
}

/**
 * Validates that only authorized restorable tables are present in the dataset.
 * Throws RestoreExecutionError if unauthorized tables (such as sync_outbox) are present.
 */
export function validateDatasetAllowlist(dataset: RestoreDataset): void {
  const allowedKeys = new Set<string>(['pastes', 'tombstones', 'systemState']);
  
  for (const key of Object.keys(dataset)) {
    if (!allowedKeys.has(key)) {
      if (key === 'sync_outbox' || !isRestorableTable(key)) {
        throw new RestoreExecutionError(
          `Unauthorized table "${key}" in restore dataset. sync_outbox and arbitrary tables are strictly barred from cold restore. Allowed: pastes, tombstones, systemState.`
        );
      }
    }
  }
}

/**
 * Executes post-restore verification checks inside the open transaction.
 * If any check fails, throws an error triggering transaction rollback.
 */
async function runPostRestoreChecks(
  db: RestoreDatabaseClient,
  dataset: RestoreDataset,
  requireSystemState: boolean
): Promise<PostRestoreVerification> {
  const expectedPastes = dataset.pastes?.length ?? 0;
  const expectedTombstones = dataset.tombstones?.length ?? 0;
  const expectedSystemState = dataset.systemState ? 1 : 0;

  // 1. Row count verification
  const pastesCountRes = await db.query<{ count: string | number }>(
    'SELECT count(*)::text AS count FROM pastes'
  );
  const actualPastesCount = Number(pastesCountRes.rows[0]?.count ?? 0);
  if (actualPastesCount !== expectedPastes) {
    throw new RestoreExecutionError(
      `Post-restore count mismatch on pastes: expected ${expectedPastes}, found ${actualPastesCount}`
    );
  }

  const tombstonesCountRes = await db.query<{ count: string | number }>(
    'SELECT count(*)::text AS count FROM sync_tombstones'
  );
  const actualTombstonesCount = Number(tombstonesCountRes.rows[0]?.count ?? 0);
  if (actualTombstonesCount !== expectedTombstones) {
    throw new RestoreExecutionError(
      `Post-restore count mismatch on sync_tombstones: expected ${expectedTombstones}, found ${actualTombstonesCount}`
    );
  }

  const stateCountRes = await db.query<{ count: string | number }>(
    'SELECT count(*)::text AS count FROM system_state'
  );
  const actualStateCount = Number(stateCountRes.rows[0]?.count ?? 0);
  if (actualStateCount !== expectedSystemState) {
    throw new RestoreExecutionError(
      `Post-restore count mismatch on system_state: expected ${expectedSystemState}, found ${actualStateCount}`
    );
  }

  // 2. Primary key uniqueness verification
  const pastesUniqRes = await db.query<{ distinct_cnt: string | number; total_cnt: string | number }>(
    'SELECT count(DISTINCT id)::text AS distinct_cnt, count(id)::text AS total_cnt FROM pastes'
  );
  const pastesDistinct = Number(pastesUniqRes.rows[0]?.distinct_cnt ?? 0);
  const pastesTotal = Number(pastesUniqRes.rows[0]?.total_cnt ?? 0);
  if (pastesDistinct !== pastesTotal) {
    throw new RestoreExecutionError(
      `Primary key uniqueness violation on pastes: ${pastesDistinct} distinct vs ${pastesTotal} total`
    );
  }

  const tombstonesUniqRes = await db.query<{ distinct_cnt: string | number; total_cnt: string | number }>(
    'SELECT count(DISTINCT id)::text AS distinct_cnt, count(id)::text AS total_cnt FROM sync_tombstones'
  );
  const tombstonesDistinct = Number(tombstonesUniqRes.rows[0]?.distinct_cnt ?? 0);
  const tombstonesTotal = Number(tombstonesUniqRes.rows[0]?.total_cnt ?? 0);
  if (tombstonesDistinct !== tombstonesTotal) {
    throw new RestoreExecutionError(
      `Primary key uniqueness violation on sync_tombstones: ${tombstonesDistinct} distinct vs ${tombstonesTotal} total`
    );
  }

  // 3. System state validation
  let systemStateValid = true;
  if (requireSystemState && dataset.systemState) {
    const stateRes = await db.query<{
      id: number | string;
      epoch: number | string;
      primary_db: string;
      status: string;
      updated_at: number | string;
    }>('SELECT id, epoch, primary_db, status, updated_at FROM system_state WHERE id = 1');

    if (stateRes.rows.length !== 1) {
      throw new RestoreExecutionError('Required system_state record (id = 1) is missing post-restore');
    }

    const stateRow = stateRes.rows[0];
    const epoch = Number(stateRow.epoch);
    if (epoch < 1) {
      throw new RestoreExecutionError(`Invalid epoch in system_state: ${epoch}`);
    }
    if (stateRow.primary_db !== dataset.systemState.primary_db) {
      throw new RestoreExecutionError(
        `system_state.primary_db mismatch: expected ${dataset.systemState.primary_db}, found ${stateRow.primary_db}`
      );
    }
    if (stateRow.status !== dataset.systemState.status) {
      throw new RestoreExecutionError(
        `system_state.status mismatch: expected ${dataset.systemState.status}, found ${stateRow.status}`
      );
    }
  }

  return {
    pastesCount: actualPastesCount,
    tombstonesCount: actualTombstonesCount,
    systemStateCount: actualStateCount,
    pastesUnique: pastesDistinct === pastesTotal,
    tombstonesUnique: tombstonesDistinct === tombstonesTotal,
    systemStateValid
  };
}

/**
 * Orchestrates an atomic cold-restore operation against an explicitly supplied
 * disposable PostgreSQL database.
 * 
 * Guarantees:
 * 1. Single transaction boundary (BEGIN ... COMMIT).
 * 2. Complete rollback on any failure (zero orphaned or partial data).
 * 3. Parameterized queries only.
 * 4. Strict table allowlist enforcement.
 * 5. Pre-commit post-restore verification.
 */
export async function executeLocalRestore(
  db: RestoreDatabaseClient,
  dataset: RestoreDataset,
  options?: RestoreOptions
): Promise<RestoreResult> {
  const startTime = Date.now();

  // 1. Strict allowlist validation before touching the database
  validateDatasetAllowlist(dataset);

  // 2. Preflight target compatibility check (Step 19)
  let preflightResult: TargetPreflightResult | undefined;
  if (options?.runPreflight !== false) {
    preflightResult = await runTargetCompatibilityPreflight(db, options?.preflightOptions);
    if (!preflightResult.success) {
      throw new RestoreExecutionError(
        `Target compatibility preflight failed (${preflightResult.summary.failed} failed, ${preflightResult.summary.indeterminate} indeterminate). ` +
        `Restore transaction aborted before touching database:\n${preflightResult.error || ''}`,
        preflightResult
      );
    }
  }

  const pastes = dataset.pastes ?? [];
  const tombstones = dataset.tombstones ?? [];
  const systemState = dataset.systemState;
  const requireSystemState = options?.requireSystemState ?? (systemState !== undefined);

  // 3. Begin atomic restore transaction
  await db.query('BEGIN');

  try {
    // 3. Insert pastes using safe parameterized statements
    for (let i = 0; i < pastes.length; i++) {
      const q = buildPasteInsert(pastes[i]);
      await db.query(q.text, q.values);
    }

    // 4. Insert tombstones using safe parameterized statements
    for (let i = 0; i < tombstones.length; i++) {
      const q = buildTombstoneInsert(tombstones[i]);
      await db.query(q.text, q.values);
    }

    // 5. Insert system_state using safe parameterized statements
    if (systemState) {
      const q = buildSystemStateInsert(systemState);
      await db.query(q.text, q.values);
    }

    // 6. Execute post-restore verification checks prior to commit
    const verification = await runPostRestoreChecks(db, dataset, requireSystemState);

    // 7. Commit transaction
    await db.query('COMMIT');

    const durationMs = Date.now() - startTime;

    return {
      success: true,
      restoredCounts: {
        pastes: verification.pastesCount,
        sync_tombstones: verification.tombstonesCount,
        system_state: verification.systemStateCount
      },
      durationMs,
      preflightResult
    };
  } catch (err: any) {
    // 8. Atomic rollback on ANY error (database error, constraint violation, or post-check failure)
    try {
      await db.query('ROLLBACK');
    } catch (rollbackErr) {
      // Ignore rollback failure if backend connection already terminated
    }

    throw new RestoreExecutionError(`Restore transaction failed: ${err.message}`, err);
  }
}
