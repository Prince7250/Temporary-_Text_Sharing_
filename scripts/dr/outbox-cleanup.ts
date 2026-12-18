import { DatabaseSync } from 'node:sqlite';

/**
 * Txtli Disaster Recovery — Local Outbox Cleanup Prototype (Hardened)
 * 
 * Safe, bounded, prototype for pruning terminal `DONE` records from the
 * transactional outbox (`sync_outbox`) in Cloudflare D1 / SQLite.
 * 
 * SAFETY HARDENING & ENFORCEABLE ISOLATION BOUNDARIES (Step 16):
 * - Local-Only Enforced: Rejects execution within Cloudflare Worker runtime.
 * - Authorized Database Verification: Rejects production Cloudflare D1 bindings;
 *   permits only native local node:sqlite DatabaseSync instances.
 * - Mandatory Safety Token: Requires explicit `safetyMode: 'LOCAL_SYNTHETIC_ONLY'`.
 * - Double Condition Verification: Candidate selection AND deletion query independently
 *   verify BOTH `status = 'DONE'` AND `created_at < cutoffTimestamp`.
 * - Monotonic FIFO Deletion: Ordered strictly by `sequence_id ASC`.
 * - Bounded Batch Limits: Capped at batchLimit <= 1000.
 * - Atomic Partial-Failure Handling: Multi-batch execution halts safely on any batch error.
 */

export class OutboxCleanupError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'OutboxCleanupError';
  }
}

export class OutboxCleanupValidationError extends OutboxCleanupError {
  constructor(message: string) {
    super(message, 'ERR_CLEANUP_VALIDATION');
    this.name = 'OutboxCleanupValidationError';
  }
}

export const DEFAULT_CLEANUP_BATCH_LIMIT = 500;
export const MAX_CLEANUP_BATCH_LIMIT = 1000;

// Capture the native receiver check before later prototype replacement. Code
// running before this module loads remains part of the trusted local process.
const nativeSqliteLocation = DatabaseSync.prototype.location;

/**
 * Enforces structural isolation against accidental production execution.
 */
export function assertLocalTestDatabase(db: any): void {
  // 1. Runtime environment check: block execution in Cloudflare Worker runtime
  const isWorkerRuntime =
    typeof navigator !== 'undefined' &&
    typeof (navigator as any).userAgent === 'string' &&
    (navigator as any).userAgent.includes('Cloudflare-Workers');

  const hasWorkerGlobals =
    typeof (globalThis as any).WebSocketPair !== 'undefined' ||
    (typeof (globalThis as any).caches !== 'undefined' && typeof process === 'undefined');

  if (isWorkerRuntime || hasWorkerGlobals) {
    throw new OutboxCleanupError(
      'Execution blocked: Outbox cleanup prototype cannot be executed within Cloudflare Worker runtime.',
      'ERR_PROD_RUNTIME_FORBIDDEN'
    );
  }

  if (!db || typeof db !== 'object') {
    throw new OutboxCleanupError('Invalid database handle provided.', 'ERR_INVALID_DATABASE');
  }

  // 2. Check both prototype identity and the native receiver brand. A forged
  // prototype chain passes instanceof but cannot call node:sqlite's method.
  let isNodeSqlite = false;
  let location: string | null | undefined;
  if (db instanceof DatabaseSync) {
    try {
      location = nativeSqliteLocation.call(db, 'main');
      isNodeSqlite = true;
    } catch { /* Not an open native DatabaseSync instance. */ }
  }

  // 3. Specifically detect and reject Cloudflare D1 database instances.
  const isD1Prod =
    db.constructor?.name === 'D1Database' ||
    db.constructor?.name === 'D1DatabaseAPI' ||
    (typeof db.dump === 'function' && typeof db.batch === 'function');

  // The preopened-handle API is deliberately synthetic only. File-backed
  // cleanup must enter through runApprovedOutboxCleanup, which owns the open.
  if (isD1Prod || !isNodeSqlite || location !== null) {
    throw new OutboxCleanupError(
      'Execution blocked: Database target is not an authorized local test database. ' +
      'Production D1 database bindings are strictly forbidden by prototype safety gates.',
      'ERR_UNAUTHORIZED_DATABASE_TARGET'
    );
  }
}

export type CleanupSafetyMode = 'LOCAL_SYNTHETIC_ONLY';

export interface OutboxRow {
  sequence_id: number;
  operation: string;
  paste_id: string;
  payload: string | null;
  epoch: number;
  version: number;
  created_at: number;
  status: string;
  locked_at: number | null;
  retry_count: number;
}

export interface OutboxCleanupOptions {
  /**
   * Mandatory safety token proving local synthetic test intent.
   * Must be 'LOCAL_SYNTHETIC_ONLY'.
   */
  safetyMode: CleanupSafetyMode;

  /**
   * Cutoff timestamp in Unix seconds.
   * Only records with status = 'DONE' AND created_at < cutoffTimestamp are eligible.
   * REQUIRED: Must be an explicit, valid finite positive number.
   * NOTE: The actual retention window (e.g. 7d, 14d) requires formal human/business approval.
   */
  cutoffTimestamp: number;

  /**
   * Maximum number of records to delete in a single batch.
   * Must be between 1 and MAX_CLEANUP_BATCH_LIMIT (1000).
   * Defaults to DEFAULT_CLEANUP_BATCH_LIMIT (500).
   */
  batchLimit?: number;

  /**
   * If true, discovers eligible candidate records without executing DELETE.
   * Defaults to false.
   */
  dryRun?: boolean;
}

export interface OutboxCleanupResult {
  /** Whether the cleanup operation succeeded */
  success: boolean;
  /** Number of records deleted (or eligible if dryRun=true) */
  deletedCount: number;
  /** Monotonically ordered list of deleted (or candidate) sequence IDs */
  deletedSequenceIds: number[];
  /** Total candidate records initially discovered in selection phase */
  candidateCount: number;
  /** True if fewer rows were deleted than selected (e.g. concurrent mutation) */
  divergenceDetected: boolean;
  /** Cutoff timestamp used */
  cutoffTimestamp: number;
  /** Batch limit used */
  batchLimit: number;
  /** Whether this was a dry run */
  dryRun: boolean;
  /** Execution duration in milliseconds */
  durationMs: number;
  /** Error message if operation failed */
  error?: string;
}

export interface IterativeCleanupOptions {
  /** Maximum number of sequential batches to process before pausing. Default: 10 */
  maxBatches?: number;
  /** Optional delay in ms between batches to yield database locks. Default: 0 */
  yieldDelayMs?: number;
}

export interface IterativeCleanupResult {
  /** Whether the entire iterative run completed without any batch failures */
  success: boolean;
  /** Total records deleted across all batches */
  totalDeleted: number;
  /** Total batches executed */
  batchesExecuted: number;
  /** Maximum batches allowed */
  maxBatches: number;
  /** Whether all eligible records were exhausted (last batch deleted < batchLimit) */
  exhausted: boolean;
  /** Results from each individual batch */
  batchResults: OutboxCleanupResult[];
  /** Total duration in milliseconds */
  totalDurationMs: number;
  /** Error message if any batch failed */
  error?: string;
}

export interface GenericSqliteDb {
  exec?(sql: string): any;
  prepare(sql: string): any;
}

/**
 * Safely executes a query returning rows across both node:sqlite and authorized local clients.
 */
async function queryAll<T = any>(db: GenericSqliteDb, sql: string, params: any[]): Promise<T[]> {
  const stmt = db.prepare(sql);
  if (typeof stmt.bind === 'function') {
    const res = await stmt.bind(...params).all();
    if (res?.success !== true || !Array.isArray(res.results)) {
      throw new OutboxCleanupError('Cleanup query result is failed or malformed', 'ERR_QUERY_RESULT');
    }
    return res.results as T[];
  }
  if (typeof stmt.all === 'function') {
    const rows = stmt.all(...params);
    if (!Array.isArray(rows)) {
      throw new OutboxCleanupError('Cleanup query result is malformed', 'ERR_QUERY_RESULT');
    }
    return rows as T[];
  }
  throw new OutboxCleanupError('Unsupported database interface: stmt has neither bind() nor all()', 'ERR_UNSUPPORTED_DB');
}

/**
 * Initializes the sync_outbox schema and index inside a local SQLite database instance.
 */
export function initializeOutboxSchema(db: GenericSqliteDb): void {
  assertLocalTestDatabase(db);
  const ddl = `
    CREATE TABLE IF NOT EXISTS sync_outbox (
      sequence_id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation TEXT NOT NULL,
      paste_id TEXT NOT NULL,
      payload TEXT,
      epoch INTEGER NOT NULL,
      version INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      status TEXT DEFAULT 'PENDING',
      locked_at INTEGER,
      retry_count INTEGER DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_sync_outbox_status_created ON sync_outbox(status, created_at);
  `;
  if (typeof db.exec === 'function') {
    db.exec(ddl);
  } else {
    throw new OutboxCleanupError('Database does not support exec() for schema initialization', 'ERR_UNSUPPORTED_DB');
  }
}

/**
 * Counts rows by status in the outbox table for verification and diagnostics.
 */
export async function getOutboxStatusCounts(db: GenericSqliteDb): Promise<Record<string, number>> {
  assertLocalTestDatabase(db);
  const rows = await queryAll<{ status: string; count: number }>(
    db,
    `SELECT status, COUNT(*) as count FROM sync_outbox GROUP BY status`,
    []
  );
  const counts: Record<string, number> = {
    PENDING: 0,
    PROCESSING: 0,
    DONE: 0,
    QUARANTINED: 0
  };
  for (const r of rows) {
    counts[r.status] = Number(r.count);
  }
  return counts;
}

/**
 * Executes a single bounded batch cleanup of terminal 'DONE' outbox records.
 * 
 * Safety Guarantees:
 * 1. Requires explicit `safetyMode: 'LOCAL_SYNTHETIC_ONLY'`.
 * 2. Rejects production Cloudflare D1 or remote database handles.
 * 3. Selects exclusively rows where `status = 'DONE' AND created_at < cutoffTimestamp`.
 * 4. The deletion query independently re-checks BOTH `status = 'DONE'` AND `created_at < cutoffTimestamp`.
 * 5. Strictly excludes 'PENDING', 'PROCESSING', and 'QUARANTINED' rows.
 * 6. Never deletes expired 'PROCESSING' leases (which represent active retries).
 * 7. Deletes in monotonic FIFO sequence (`ORDER BY sequence_id ASC`).
 * 8. Strictly bounds deletion to at most `batchLimit` rows per execution.
 * 9. Idempotent: repeated runs with the same cutoff safely return 0 deletions once cleared.
 */
export async function cleanOutboxBatch(
  db: GenericSqliteDb,
  options: OutboxCleanupOptions
): Promise<OutboxCleanupResult> {
  const startTime = Date.now();

  // 1. Enforce local-only database isolation boundary
  assertLocalTestDatabase(db);

  // 2. Validate safety token
  if (!options || options.safetyMode !== 'LOCAL_SYNTHETIC_ONLY') {
    throw new OutboxCleanupValidationError(
      "Execution blocked: Outbox cleanup requires explicit safetyMode: 'LOCAL_SYNTHETIC_ONLY'. " +
      "This prototype strictly forbids production execution."
    );
  }

  // 3. Validate cutoff timestamp
  if (
    typeof options.cutoffTimestamp !== 'number' ||
    !Number.isFinite(options.cutoffTimestamp) ||
    options.cutoffTimestamp <= 0
  ) {
    throw new OutboxCleanupValidationError(
      `cutoffTimestamp must be a positive finite number (received: ${options?.cutoffTimestamp}). ` +
      `Note: The retention cutoff duration requires explicit human approval.`
    );
  }

  // 4. Validate batch limit
  const batchLimit = options.batchLimit ?? DEFAULT_CLEANUP_BATCH_LIMIT;
  if (
    typeof batchLimit !== 'number' ||
    !Number.isInteger(batchLimit) ||
    batchLimit < 1 ||
    batchLimit > MAX_CLEANUP_BATCH_LIMIT
  ) {
    throw new OutboxCleanupValidationError(
      `batchLimit must be an integer between 1 and ${MAX_CLEANUP_BATCH_LIMIT} (received: ${batchLimit})`
    );
  }

  const dryRun = options.dryRun === true;

  try {
    // 5. Select eligible sequence IDs using composite index idx_sync_outbox_status_created
    const selectSql = `
      SELECT sequence_id FROM sync_outbox
      WHERE status = 'DONE'
        AND created_at < ?
      ORDER BY sequence_id ASC
      LIMIT ?
    `;

    const candidateRows = await queryAll<{ sequence_id: number }>(db, selectSql, [
      options.cutoffTimestamp,
      batchLimit
    ]);

    const candidateIds = candidateRows.map(r => r?.sequence_id);
    if (!candidateIds.every(id => Number.isSafeInteger(id) && id > 0)) {
      throw new OutboxCleanupError('Cleanup selection contains an invalid sequence ID', 'ERR_QUERY_RESULT');
    }

    // 6. Early return if zero eligible records
    if (candidateIds.length === 0) {
      return {
        success: true,
        deletedCount: 0,
        deletedSequenceIds: [],
        candidateCount: 0,
        divergenceDetected: false,
        cutoffTimestamp: options.cutoffTimestamp,
        batchLimit,
        dryRun,
        durationMs: Date.now() - startTime
      };
    }

    // 7. If dryRun, return candidate set without deleting
    if (dryRun) {
      return {
        success: true,
        deletedCount: candidateIds.length,
        deletedSequenceIds: candidateIds,
        candidateCount: candidateIds.length,
        divergenceDetected: false,
        cutoffTimestamp: options.cutoffTimestamp,
        batchLimit,
        dryRun: true,
        durationMs: Date.now() - startTime
      };
    }

    // 8. Execute bounded batch delete.
    // CRITICAL: Re-checks sequence_id IN (...), status = 'DONE', AND created_at < cutoff
    // to defend against concurrent mutations between candidate selection and deletion.
    const placeholders = candidateIds.map(() => '?').join(',');
    const deleteParams = [...candidateIds, options.cutoffTimestamp];

    // Fail closed if RETURNING is unavailable: without it, a concurrent change
    // makes the exact deleted IDs unknowable. Never infer IDs from candidates.
    const deleteSqlReturning = `
      DELETE FROM sync_outbox
      WHERE sequence_id IN (${placeholders})
        AND status = 'DONE'
        AND created_at < ?
      RETURNING sequence_id
    `;
    const deletedRows = await queryAll<{ sequence_id: number }>(db, deleteSqlReturning, deleteParams);
    const deletedSequenceIds = deletedRows.map(r => r?.sequence_id);
    if (!deletedSequenceIds.every(id => Number.isSafeInteger(id) && id > 0)) {
      throw new OutboxCleanupError('Cleanup deletion returned an invalid sequence ID', 'ERR_QUERY_RESULT');
    }
    const deletedCount = deletedSequenceIds.length;

    const divergenceDetected = deletedCount < candidateIds.length;

    return {
      success: true,
      deletedCount,
      deletedSequenceIds,
      candidateCount: candidateIds.length,
      divergenceDetected,
      cutoffTimestamp: options.cutoffTimestamp,
      batchLimit,
      dryRun: false,
      durationMs: Date.now() - startTime
    };
  } catch (err: any) {
    if (err instanceof OutboxCleanupValidationError || err instanceof OutboxCleanupError) {
      throw err;
    }
    const message = err.message || String(err);
    return {
      success: false,
      deletedCount: 0,
      deletedSequenceIds: [],
      candidateCount: 0,
      divergenceDetected: false,
      cutoffTimestamp: options.cutoffTimestamp,
      batchLimit,
      dryRun,
      durationMs: Date.now() - startTime,
      error: `Cleanup batch failed: ${message}`
    };
  }
}

/**
 * Sequentially executes bounded batches until either all eligible records are pruned,
 * a batch failure occurs, or the maximum batch count is reached.
 */
export async function cleanOutboxUntilExhausted(
  db: GenericSqliteDb,
  options: OutboxCleanupOptions,
  iterativeOptions?: IterativeCleanupOptions
): Promise<IterativeCleanupResult> {
  assertLocalTestDatabase(db);
  const maxBatches = iterativeOptions?.maxBatches ?? 10;
  const yieldDelayMs = iterativeOptions?.yieldDelayMs ?? 0;
  const startTime = Date.now();

  let totalDeleted = 0;
  let batchesExecuted = 0;
  let exhausted = false;
  let overallSuccess = true;
  let failureError: string | undefined;
  const batchResults: OutboxCleanupResult[] = [];

  for (let i = 0; i < maxBatches; i++) {
    const result = await cleanOutboxBatch(db, options);
    batchesExecuted++;
    batchResults.push(result);

    if (!result.success) {
      overallSuccess = false;
      failureError = result.error;
      break;
    }

    totalDeleted += result.deletedCount;

    const limit = options.batchLimit ?? DEFAULT_CLEANUP_BATCH_LIMIT;
    if (result.deletedCount < limit) {
      exhausted = true;
      break;
    }

    if (yieldDelayMs > 0 && i < maxBatches - 1) {
      await new Promise(resolve => setTimeout(resolve, yieldDelayMs));
    }
  }

  return {
    success: overallSuccess,
    totalDeleted,
    batchesExecuted,
    maxBatches,
    exhausted,
    batchResults,
    totalDurationMs: Date.now() - startTime,
    error: failureError
  };
}

