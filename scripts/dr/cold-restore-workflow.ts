/**
 * Txtli Disaster Recovery — Local Cold-Restore End-to-End Workflow
 * 
 * Connects the pure ETL converter, atomic local restore engine, and
 * canonical parity verifier into a single reproducible recovery pipeline.
 * 
 * Safety & Architecture Invariants:
 * - Cloudflare D1 remains Primary, Epoch 1.
 * - Supabase PostgreSQL remains strictly read-only Standby, Epoch 1.
 * - Operates exclusively on synthetic in-memory fixtures and disposable PGlite.
 * - Zero production connections, zero cloud APIs, zero deployments.
 * - Single documented snapshot fixture shared between source and target.
 */

import { PGlite } from '@electric-sql/pglite';
import {
  RawSqlitePaste,
  RawSqliteTombstone,
  RawSqliteSystemState,
  convertPasteDataset,
  convertTombstoneDataset,
  convertSystemStateDataset
} from './cold-restore-etl';
import {
  executeLocalRestore,
  RestoreDatabaseClient,
  RestoreDataset,
  RestoreResult
} from './cold-restore-engine';
import {
  verifyColdRestoreParity,
  ParityReport
} from './cold-restore-parity';
import {
  RecoveryManifest,
  ManifestValidationResult,
  validateRecoveryManifest,
  updateManifestStatus
} from './cold-restore-manifest';
import {
  RecoveryBundle,
  BundleLimits,
  CreateBundleOptions,
  ValidateBundleOptions,
  BundleValidationResult,
  BundleValidationFailure,
  BundleValidationError,
  createRecoveryBundle,
  serializeRecoveryBundle,
  exportRecoveryBundle,
  validateRecoveryBundle,
  assertValidRecoveryBundle,
  DEFAULT_BUNDLE_LIMITS,
  CURRENT_BUNDLE_VERSION
} from './cold-restore-bundle';

export type {
  RecoveryBundle,
  BundleLimits,
  CreateBundleOptions,
  ValidateBundleOptions,
  BundleValidationResult,
  BundleValidationFailure
} from './cold-restore-bundle';

export {
  BundleValidationError,
  createRecoveryBundle,
  serializeRecoveryBundle,
  exportRecoveryBundle,
  validateRecoveryBundle,
  assertValidRecoveryBundle,
  DEFAULT_BUNDLE_LIMITS,
  CURRENT_BUNDLE_VERSION
} from './cold-restore-bundle';

export type {
  RecoveryManifest,
  GenerateManifestOptions,
  ValidateManifestOptions,
  ManifestValidationResult,
  ManifestValidationFailure,
  ManifestRestoreStatus,
  ManifestParityStatus
} from './cold-restore-manifest';

export {
  ManifestValidationError,
  generateRecoveryManifest,
  createSnapshotRecoveryManifest,
  validateRecoveryManifest,
  assertValidRecoveryManifest,
  updateManifestStatus,
  CURRENT_MANIFEST_VERSION,
  CURRENT_SOURCE_SCHEMA_VERSION
} from './cold-restore-manifest';

export interface RawSqliteSnapshot {
  pastes: RawSqlitePaste[];
  sync_tombstones: RawSqliteTombstone[];
  system_state: RawSqliteSystemState[];
  [tableName: string]: unknown;
}

export interface SqliteDatabaseClient {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    all(...params: unknown[]): unknown[];
  };
  close(): void;
}

export interface WorkflowExecutionOptions {
  /** Optional pre-existing PGlite instance; if omitted, a fresh in-memory instance is created */
  targetPg?: PGlite;
  /** Whether to initialize target schema; default true */
  initializeSchema?: boolean;
  /** Optional pre-computed recovery manifest to validate prior to restore */
  manifest?: RecoveryManifest;
  /** Optional recovery bundle (or serialized JSON string/Buffer) to parse and validate before restore */
  bundle?: RecoveryBundle | string | Buffer;
  /** Optional expected snapshot ID to validate against the manifest/bundle */
  expectedSnapshotId?: string;
  /** Optional validation options for bundle parsing */
  bundleValidationOptions?: ValidateBundleOptions;
}

export interface WorkflowResult {
  success: boolean;
  phase: 'BUNDLE_VALIDATION' | 'MANIFEST_VALIDATION' | 'ETL' | 'RESTORE' | 'PARITY' | 'COMPLETE';
  sourceCounts: {
    pastes: number;
    sync_tombstones: number;
    system_state: number;
  };
  restoredCounts: {
    pastes: number;
    sync_tombstones: number;
    system_state: number;
  };
  parityReport?: ParityReport;
  manifest?: RecoveryManifest;
  manifestValidation?: ManifestValidationResult;
  bundleValidation?: BundleValidationResult;
  error?: string;
  durationMs: number;
}

/**
 * Provisions the verified target PostgreSQL schema and view in a disposable engine.
 */
export async function initializePostgresTargetSchema(client: RestoreDatabaseClient): Promise<void> {
  const ddl = `
    CREATE TABLE IF NOT EXISTS pastes (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      password_hash TEXT,
      password_salt TEXT,
      max_views INTEGER,
      views_remaining INTEGER,
      version INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS sync_tombstones (
      id TEXT PRIMARY KEY,
      deleted_at INTEGER NOT NULL,
      epoch INTEGER,
      version INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS system_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      epoch INTEGER NOT NULL,
      primary_db TEXT NOT NULL CHECK (primary_db IN ('POSTGRES', 'D1')),
      status TEXT NOT NULL CHECK (status IN ('PRIMARY', 'STANDBY', 'READONLY')),
      updated_at INTEGER NOT NULL
    );

    CREATE OR REPLACE VIEW pastes_metadata_vw AS
    SELECT id, version, views_remaining, expires_at, (password_hash IS NOT NULL) AS has_password
    FROM pastes;
  `;

  if (client.exec) {
    await client.exec(ddl);
  } else {
    await client.query(ddl);
  }
}

/**
 * Creates an in-memory SQLite database using Node's native DatabaseSync module.
 */
export function createInMemorySqliteDatabase(): SqliteDatabaseClient {
  // Built-in native SQLite engine in Node 22+
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(':memory:');
}

/**
 * Initializes the D1 SQLite schema inside a local SQLite database instance.
 */
export function initializeSqliteD1Schema(sqliteDb: SqliteDatabaseClient): void {
  sqliteDb.exec(`
    CREATE TABLE pastes (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      password_hash TEXT,
      password_salt TEXT,
      max_views INTEGER DEFAULT NULL,
      views_remaining INTEGER DEFAULT NULL,
      version INTEGER DEFAULT 1
    );

    CREATE TABLE sync_tombstones (
      id TEXT PRIMARY KEY,
      deleted_at INTEGER NOT NULL,
      epoch INTEGER,
      version INTEGER DEFAULT 1
    );

    CREATE TABLE system_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      epoch INTEGER NOT NULL,
      primary_db TEXT NOT NULL CHECK (primary_db IN ('POSTGRES', 'D1')),
      status TEXT NOT NULL CHECK (status IN ('PRIMARY', 'STANDBY', 'READONLY')),
      updated_at INTEGER NOT NULL
    );
  `);
}

/**
 * Seeds a raw SQLite snapshot fixture into a local SQLite database instance.
 */
export function seedSqliteDatabase(sqliteDb: SqliteDatabaseClient, snapshot: RawSqliteSnapshot): void {
  const insertPaste = sqliteDb.prepare(`
    INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const p of snapshot.pastes) {
    insertPaste.run(
      p.id,
      p.content,
      p.created_at,
      p.expires_at ?? null,
      p.password_hash ?? null,
      p.password_salt ?? null,
      p.max_views ?? null,
      p.views_remaining ?? null,
      p.version ?? 1
    );
  }

  const insertTomb = sqliteDb.prepare(`
    INSERT INTO sync_tombstones (id, deleted_at, epoch, version)
    VALUES (?, ?, ?, ?)
  `);

  for (const t of snapshot.sync_tombstones) {
    insertTomb.run(
      t.id,
      t.deleted_at,
      t.epoch ?? null,
      t.version ?? 1
    );
  }

  const insertState = sqliteDb.prepare(`
    INSERT INTO system_state (id, epoch, primary_db, status, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  for (const s of snapshot.system_state) {
    insertState.run(
      s.id,
      s.epoch,
      s.primary_db,
      s.status,
      s.updated_at
    );
  }
}

/**
 * Extracts a complete raw snapshot from a local SQLite database instance.
 */
export function extractSqliteSnapshot(sqliteDb: SqliteDatabaseClient): RawSqliteSnapshot {
  const pastes = sqliteDb.prepare('SELECT * FROM pastes ORDER BY id ASC').all() as RawSqlitePaste[];
  const sync_tombstones = sqliteDb.prepare('SELECT * FROM sync_tombstones ORDER BY id ASC').all() as RawSqliteTombstone[];
  const system_state = sqliteDb.prepare('SELECT * FROM system_state ORDER BY id ASC').all() as RawSqliteSystemState[];

  return {
    pastes,
    sync_tombstones,
    system_state
  };
}

/**
 * Generates a comprehensive, realistic synthetic D1 source snapshot covering
 * all documented application data variations.
 */
export function createRealisticSyntheticSnapshot(): RawSqliteSnapshot {
  return {
    pastes: [
      {
        id: 'paste_ordinary_1',
        content: 'Standard plaintext paste without password',
        created_at: 1700000000,
        expires_at: 1700086400,
        password_hash: null,
        password_salt: null,
        max_views: null,
        views_remaining: null,
        version: 1
      },
      {
        id: 'paste_empty_2',
        content: '', // Empty string preservation
        created_at: 1700000100,
        expires_at: null,
        password_hash: null,
        password_salt: null,
        max_views: null,
        views_remaining: null,
        version: 1
      },
      {
        id: 'paste_unicode_3',
        content: '🔥 Txtli Paste 🌍🚀\nLine 2: 日本語テキスト\r\nLine 3: اللغة العربية\nLine 4: "Quotes" & tabs:\tDone.',
        created_at: 1700000200,
        expires_at: null,
        password_hash: null,
        password_salt: null,
        max_views: null,
        views_remaining: null,
        version: 1
      },
      {
        id: 'paste_password_4',
        content: '$v1$encrypted_ciphertext_payload',
        created_at: 1700000300,
        expires_at: 1700090000,
        password_hash: '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$abcdef123456',
        password_salt: 'c29tZXNhbHQ',
        max_views: null,
        views_remaining: null,
        version: 1
      },
      {
        id: 'paste_empty_pwd_5',
        content: 'Paste with explicitly empty password fields',
        created_at: 1700000400,
        expires_at: null,
        password_hash: '', // Explicit empty string, distinct from NULL
        password_salt: '',
        max_views: null,
        views_remaining: null,
        version: 1
      },
      {
        id: 'paste_expired_6',
        content: 'This paste expired in the past',
        created_at: 1600000000,
        expires_at: 1600003600, // Past timestamp
        password_hash: null,
        password_salt: null,
        max_views: null,
        views_remaining: null,
        version: 1
      },
      {
        id: 'paste_view_limit_7',
        content: 'View limit 10, views remaining 4',
        created_at: 1700000500,
        expires_at: null,
        password_hash: null,
        password_salt: null,
        max_views: 10,
        views_remaining: 4,
        version: 2
      },
      {
        id: 'paste_burn_8',
        content: 'Burn after reading (1 view left)',
        created_at: 1700000600,
        expires_at: null,
        password_hash: null,
        password_salt: null,
        max_views: 1,
        views_remaining: 1,
        version: 1
      }
    ],
    sync_tombstones: [
      {
        id: 'tombstone_deleted_1',
        deleted_at: 1700000700,
        epoch: 1,
        version: 2
      },
      {
        id: 'tombstone_legacy_2',
        deleted_at: 1700000800,
        epoch: null, // Legacy tombstone with null epoch
        version: 1
      }
    ],
    system_state: [
      {
        id: 1,
        epoch: 1,
        primary_db: 'D1',
        status: 'PRIMARY',
        updated_at: 1700000900
      }
    ]
  };
}

/**
 * End-to-End Orchestration Entry Point:
 * 
 * 1. Converts source snapshot via cold-restore-etl.
 * 2. Initializes fresh target schema in disposable PGlite.
 * 3. Executes atomic local restore via cold-restore-engine.
 * 4. Runs canonical data parity verification via cold-restore-parity.
 * 5. Returns a structured, actionable recovery result.
 */
export async function runLocalColdRestoreWorkflow(
  sourceSnapshot: RawSqliteSnapshot,
  options?: WorkflowExecutionOptions
): Promise<WorkflowResult> {
  const startTime = Date.now();
  let activeSnapshot = sourceSnapshot;
  let bundleValidation: BundleValidationResult | undefined;
  let currentManifest = options?.manifest;
  let manifestValidation: ManifestValidationResult | undefined;

  const emptyCounts = { pastes: 0, sync_tombstones: 0, system_state: 0 };

  // Phase 0A: Pre-Restore Recovery Bundle Validation (if bundle is provided)
  if (options?.bundle) {
    bundleValidation = validateRecoveryBundle(options.bundle, options.bundleValidationOptions);
    if (!bundleValidation.valid || !bundleValidation.bundle) {
      const sourceCounts = {
        pastes: sourceSnapshot.pastes?.length ?? 0,
        sync_tombstones: sourceSnapshot.sync_tombstones?.length ?? 0,
        system_state: sourceSnapshot.system_state?.length ?? 0
      };
      return {
        success: false,
        phase: 'BUNDLE_VALIDATION',
        sourceCounts,
        restoredCounts: emptyCounts,
        bundleValidation,
        error: `Bundle Validation Failed: ${bundleValidation.errors.join('; ')}`,
        durationMs: Date.now() - startTime
      };
    }

    activeSnapshot = bundleValidation.bundle.tables;
    if (!currentManifest) {
      currentManifest = bundleValidation.bundle.manifest;
    }
  }

  const sourceCounts = {
    pastes: activeSnapshot.pastes?.length ?? 0,
    sync_tombstones: activeSnapshot.sync_tombstones?.length ?? 0,
    system_state: activeSnapshot.system_state?.length ?? 0
  };

  // Phase 0B: Pre-Restore Manifest Validation (if manifest is provided)
  if (currentManifest) {
    manifestValidation = validateRecoveryManifest(currentManifest, activeSnapshot, {
      expectedSnapshotId: options?.expectedSnapshotId
    });

    if (!manifestValidation.valid) {
      currentManifest = updateManifestStatus(currentManifest, 'FAILED', 'FAILED');
      return {
        success: false,
        phase: 'MANIFEST_VALIDATION',
        sourceCounts,
        restoredCounts: emptyCounts,
        manifest: currentManifest,
        manifestValidation,
        bundleValidation,
        error: `Manifest Validation Failed: ${manifestValidation.errors.join('; ')}`,
        durationMs: Date.now() - startTime
      };
    }
  }

  // Phase 1: Pure ETL Conversion
  let restoreDataset: RestoreDataset;
  try {
    const convertedPastes = convertPasteDataset(activeSnapshot.pastes ?? []);
    const convertedTombstones = convertTombstoneDataset(activeSnapshot.sync_tombstones ?? []);
    const convertedStates = convertSystemStateDataset(activeSnapshot.system_state ?? []);

    restoreDataset = {
      pastes: convertedPastes,
      tombstones: convertedTombstones,
      systemState: convertedStates[0]
    };
  } catch (err: any) {
    if (currentManifest) {
      currentManifest = updateManifestStatus(currentManifest, 'FAILED', 'FAILED');
    }
    return {
      success: false,
      phase: 'ETL',
      sourceCounts,
      restoredCounts: emptyCounts,
      manifest: currentManifest,
      manifestValidation,
      bundleValidation,
      error: `ETL Conversion Failed: ${err.message}`,
      durationMs: Date.now() - startTime
    };
  }

  // Phase 2: Target PostgreSQL Database Initialization
  let targetPg = options?.targetPg;
  let ownsPg = false;
  if (!targetPg) {
    targetPg = new PGlite();
    ownsPg = true;
  }

  try {
    if (options?.initializeSchema !== false) {
      await initializePostgresTargetSchema(targetPg);
    }

    // Phase 3: Execute Local Restore Engine
    let restoreResult: RestoreResult;
    try {
      restoreResult = await executeLocalRestore(targetPg, restoreDataset);
      if (currentManifest) {
        currentManifest = updateManifestStatus(currentManifest, 'APPLIED', 'UNVERIFIED');
      }
    } catch (err: any) {
      if (currentManifest) {
        currentManifest = updateManifestStatus(currentManifest, 'FAILED', 'FAILED');
      }
      return {
        success: false,
        phase: 'RESTORE',
        sourceCounts,
        restoredCounts: emptyCounts,
        manifest: currentManifest,
        manifestValidation,
        bundleValidation,
        error: `Restore Execution Failed: ${err.message}`,
        durationMs: Date.now() - startTime
      };
    }

    // Phase 4: Run Data Parity Verification
    let parityReport: ParityReport;
    try {
      parityReport = await verifyColdRestoreParity(targetPg, restoreDataset);
    } catch (err: any) {
      if (currentManifest) {
        currentManifest = updateManifestStatus(currentManifest, 'APPLIED', 'FAILED');
      }
      return {
        success: false,
        phase: 'PARITY',
        sourceCounts,
        restoredCounts: restoreResult.restoredCounts,
        manifest: currentManifest,
        manifestValidation,
        bundleValidation,
        error: `Parity Verification Threw Exception: ${err.message}`,
        durationMs: Date.now() - startTime
      };
    }

    const success = parityReport.success;
    if (currentManifest) {
      currentManifest = updateManifestStatus(
        currentManifest,
        'APPLIED',
        success ? 'PASSED' : 'FAILED'
      );
    }

    return {
      success,
      phase: success ? 'COMPLETE' : 'PARITY',
      sourceCounts,
      restoredCounts: restoreResult.restoredCounts,
      parityReport,
      manifest: currentManifest,
      manifestValidation,
      bundleValidation,
      error: success ? undefined : `Parity Discrepancies Detected: ${parityReport.totalDifferences} differences`,
      durationMs: Date.now() - startTime
    };
  } finally {
    if (ownsPg && targetPg) {
      await targetPg.close();
    }
  }
}

/**
 * End-to-end recovery pipeline operating directly on a serialized recovery bundle.
 */
export async function runLocalColdRestoreFromBundle(
  bundleInput: string | Buffer | RecoveryBundle,
  options?: WorkflowExecutionOptions
): Promise<WorkflowResult> {
  const dummySnapshot: RawSqliteSnapshot = { pastes: [], sync_tombstones: [], system_state: [] };
  return runLocalColdRestoreWorkflow(dummySnapshot, {
    ...options,
    bundle: bundleInput
  });
}
