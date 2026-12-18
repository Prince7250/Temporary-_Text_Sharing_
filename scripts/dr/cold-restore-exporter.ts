/**
 * Txtli Disaster Recovery — Local Snapshot Exporter Module
 * 
 * Provides atomic, point-in-time consistent local SQLite snapshot extraction,
 * manifest calculation, bundle packaging, cryptographic signing, schema pre-validation,
 * completeness status tracking, and fail-closed snapshot integrity verification.
 * 
 * Export Architecture & Capture Consistency (Step 18 & Step 26):
 * - Local Consistency Guarantee: Uses an explicit SQLite read transaction (`BEGIN ... COMMIT`)
 *   to ensure zero interleaved writes between table extractions.
 * - Capture Method Transparency: Explicitly records `captureMethod: 'LOCAL_ATOMIC_READ_TRANSACTION'`
 *   and `pointInTimeConsistent: true`.
 * - Schema Pre-Validation: Verifies all required tables (`pastes`, `sync_tombstones`, `system_state`)
 *   and expected columns exist prior to extraction.
 * - Completeness Guards: Explicitly tracks `exportStatus: 'COMPLETED' | 'INCOMPLETE' | 'FAILED'`
 *   and marks synthetic local exports with `isSynthetic: true` to prevent conflation with production.
 * - Integrity Verification: `validateExportedSnapshot()` verifies schema structure, canonical digests,
 *   row counts, completeness status, cryptographic signatures, and bundle packaging.
 */

import { SqliteDatabaseClient } from './cold-restore-workflow';
import {
  RawSqlitePaste,
  RawSqliteTombstone,
  RawSqliteSystemState,
  convertPasteDataset,
  convertTombstoneDataset,
  convertSystemStateDataset,
  isRestorableTable,
  RESTORABLE_TABLES
} from './cold-restore-etl';
import {
  generateRecoveryManifest,
  validateRecoveryManifest,
  RawSqliteSnapshot,
  RecoveryManifest,
  CURRENT_MANIFEST_VERSION,
  CURRENT_SOURCE_SCHEMA_VERSION
} from './cold-restore-manifest';
import {
  createRecoveryBundle,
  serializeRecoveryBundle,
  validateRecoveryBundle,
  BundleLimits,
  RecoveryBundle,
  BundleValidationResult
} from './cold-restore-bundle';
import {
  ProvenanceMetadata,
  signRecoveryBundle,
  verifyRecoveryBundleSignature,
  CURRENT_PROVENANCE_VERSION,
  KeyStore,
  SignatureEnvelope
} from './cold-restore-provenance';
import {
  serializePastesTable,
  serializeTombstonesTable,
  serializeSystemStateTable,
  computeCanonicalSha256
} from './cold-restore-parity';
import { KeyObject } from 'crypto';

export const REQUIRED_SNAPSHOT_TABLES = ['pastes', 'sync_tombstones', 'system_state'] as const;

export const REQUIRED_SCHEMA_COLUMNS: Record<string, string[]> = {
  pastes: ['id', 'content', 'created_at'],
  sync_tombstones: ['id', 'deleted_at'],
  system_state: ['id', 'epoch', 'primary_db', 'status', 'updated_at']
};

export interface SchemaValidationFailure {
  category: 'MISSING_TABLE' | 'MISSING_COLUMN' | 'UNAUTHORIZED_TABLE' | 'MALFORMED_RECORD';
  table?: string;
  column?: string;
  message: string;
}

export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
  failures: SchemaValidationFailure[];
}

export interface LocalExportOptions {
  snapshotId: string;
  createdAt: string; // ISO 8601 UTC
  environment?: 'local_test' | 'staging' | 'production' | string;
  sourceDatabaseId?: string;
  exportToolVersion?: string;
  limits?: Partial<BundleLimits>;
  signingKey?: {
    keyId: string;
    privateKey: KeyObject | string | Buffer;
  };
  exportStatus?: 'COMPLETED' | 'INCOMPLETE' | 'FAILED';
  isSynthetic?: boolean;
}

export interface LocalExportResult {
  success: boolean;
  snapshot: RawSqliteSnapshot;
  bundle: RecoveryBundle;
  serializedBundleJson: string;
  sizeBytes: number;
  provenance: ProvenanceMetadata;
  isSigned: boolean;
  durationMs: number;
  exportStatus: 'COMPLETED' | 'INCOMPLETE' | 'FAILED';
  isSynthetic: boolean;
}

export interface ValidateSnapshotOptions {
  trustedKeys?: KeyStore;
  requireSignature?: boolean;
  expectedSnapshotId?: string;
  expectedSchemaVersion?: number;
  expectedEnvironment?: string;
  requirePointInTimeConsistency?: boolean;
  limits?: Partial<BundleLimits>;
}

export interface ExportedSnapshotValidationResult {
  valid: boolean;
  errors: string[];
  failures: {
    category: string;
    field?: string;
    table?: string;
    column?: string;
    message: string;
    expected?: unknown;
    actual?: unknown;
  }[];
}

/**
 * Validates that an active SQLite database client satisfies the required schema prerequisites
 * before snapshot extraction begins.
 */
export function validateDatabaseSchema(sqliteDb: SqliteDatabaseClient): SchemaValidationResult {
  const failures: SchemaValidationFailure[] = [];

  if (!sqliteDb || typeof sqliteDb.prepare !== 'function') {
    failures.push({
      category: 'MISSING_TABLE',
      message: 'Invalid SQLite database client handle provided'
    });
    return { valid: false, errors: failures.map(f => f.message), failures };
  }

  let existingTables: string[] = [];
  try {
    const tableRows = sqliteDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    existingTables = tableRows.map(r => r.name);
  } catch (err: any) {
    failures.push({
      category: 'MISSING_TABLE',
      message: `Failed to inspect SQLite database tables: ${err.message || String(err)}`
    });
    return { valid: false, errors: failures.map(f => f.message), failures };
  }

  // 1. Check required tables exist
  for (const reqTable of REQUIRED_SNAPSHOT_TABLES) {
    if (!existingTables.includes(reqTable)) {
      failures.push({
        category: 'MISSING_TABLE',
        table: reqTable,
        message: `Required table "${reqTable}" is missing from SQLite database schema`
      });
    }
  }

  // 2. Check required columns exist for each present table
  for (const [table, requiredCols] of Object.entries(REQUIRED_SCHEMA_COLUMNS)) {
    if (!existingTables.includes(table)) continue;

    try {
      const colRows = sqliteDb.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
      const colNames = colRows.map(c => c.name);

      for (const reqCol of requiredCols) {
        if (!colNames.includes(reqCol)) {
          failures.push({
            category: 'MISSING_COLUMN',
            table,
            column: reqCol,
            message: `Required column "${reqCol}" is missing from table "${table}"`
          });
        }
      }
    } catch (err: any) {
      failures.push({
        category: 'MISSING_COLUMN',
        table,
        message: `Failed to inspect columns for table "${table}": ${err.message || String(err)}`
      });
    }
  }

  return {
    valid: failures.length === 0,
    errors: failures.map(f => f.message),
    failures
  };
}

/**
 * Validates the schema and structure of an in-memory snapshot dataset.
 */
export function validateSnapshotSchema(
  snapshot: RawSqliteSnapshot | Record<string, unknown>
): SchemaValidationResult {
  const failures: SchemaValidationFailure[] = [];

  if (!snapshot || typeof snapshot !== 'object') {
    failures.push({
      category: 'MISSING_TABLE',
      message: 'Snapshot must be a non-null object'
    });
    return { valid: false, errors: failures.map(f => f.message), failures };
  }

  // Check for unauthorized tables
  for (const table of Object.keys(snapshot)) {
    if (!isRestorableTable(table)) {
      failures.push({
        category: 'UNAUTHORIZED_TABLE',
        table,
        message: `Unauthorized table "${table}" present in snapshot; sync_outbox and arbitrary tables are forbidden`
      });
    }
  }

  // Check required tables
  for (const reqTable of REQUIRED_SNAPSHOT_TABLES) {
    const tableData = snapshot[reqTable];
    if (!Array.isArray(tableData)) {
      failures.push({
        category: 'MISSING_TABLE',
        table: reqTable,
        message: `Required table "${reqTable}" is missing or not an array in snapshot`
      });
      continue;
    }

    const requiredCols = REQUIRED_SCHEMA_COLUMNS[reqTable] || [];
    for (let i = 0; i < tableData.length; i++) {
      const row = tableData[i];
      if (!row || typeof row !== 'object') {
        failures.push({
          category: 'MALFORMED_RECORD',
          table: reqTable,
          message: `Record at index ${i} in table "${reqTable}" is not an object`
        });
        continue;
      }
      for (const col of requiredCols) {
        if ((row as Record<string, unknown>)[col] === undefined) {
          failures.push({
            category: 'MISSING_COLUMN',
            table: reqTable,
            column: col,
            message: `Record at index ${i} in table "${reqTable}" lacks required column "${col}"`
          });
        }
      }
    }
  }

  return {
    valid: failures.length === 0,
    errors: failures.map(f => f.message),
    failures
  };
}

/**
 * Extracts a point-in-time consistent snapshot from a local SQLite database,
 * packages it into a validated recovery bundle, and optionally signs it.
 */
export function exportConsistentLocalSnapshot(
  sqliteDb: SqliteDatabaseClient,
  options: LocalExportOptions
): LocalExportResult {
  const startTime = Date.now();

  if (!sqliteDb || typeof sqliteDb.prepare !== 'function') {
    throw new Error('Invalid SQLite database handle provided');
  }

  if (!options || typeof options !== 'object') {
    throw new Error('Export options must be provided');
  }

  if (!options.snapshotId || typeof options.snapshotId !== 'string') {
    throw new Error('snapshotId must be a non-empty string');
  }

  if (!options.createdAt || typeof options.createdAt !== 'string') {
    throw new Error('createdAt must be explicitly supplied');
  }

  // 0. Pre-validate SQLite database schema before starting read transaction
  const schemaValidation = validateDatabaseSchema(sqliteDb);
  if (!schemaValidation.valid) {
    throw new Error(`Snapshot schema pre-validation failed: ${schemaValidation.errors.join('; ')}`);
  }

  // 1. Execute extraction inside an atomic SQLite read transaction
  let rawPastes: RawSqlitePaste[] = [];
  let rawTombstones: RawSqliteTombstone[] = [];
  let rawState: RawSqliteSystemState[] = [];

  try {
    sqliteDb.exec('BEGIN DEFERRED');

    rawPastes = sqliteDb.prepare('SELECT * FROM pastes ORDER BY id ASC').all() as RawSqlitePaste[];
    rawTombstones = sqliteDb.prepare('SELECT * FROM sync_tombstones ORDER BY id ASC').all() as RawSqliteTombstone[];
    rawState = sqliteDb.prepare('SELECT * FROM system_state ORDER BY id ASC').all() as RawSqliteSystemState[];

    sqliteDb.exec('COMMIT');
  } catch (err: any) {
    try {
      sqliteDb.exec('ROLLBACK');
    } catch {
      // ignore rollback errors if tx wasn't active
    }
    throw new Error(`Failed to extract consistent snapshot: ${err.message || String(err)}`);
  }

  const snapshot: RawSqliteSnapshot = {
    pastes: rawPastes,
    sync_tombstones: rawTombstones,
    system_state: rawState
  };

  // 2. Generate recovery manifest with canonical SHA-256 digests
  const manifest = generateRecoveryManifest(snapshot, {
    snapshotId: options.snapshotId,
    createdAt: options.createdAt
  });

  // 3. Package into recovery bundle
  let bundle: any = createRecoveryBundle(snapshot, {
    snapshotId: options.snapshotId,
    createdAt: options.createdAt,
    manifest,
    limits: options.limits
  });

  // 4. Attach provenance metadata with explicit status and synthetic marker
  const exportStatus = options.exportStatus ?? 'COMPLETED';
  const isSynthetic = options.isSynthetic !== undefined ? options.isSynthetic : true;

  const provenance: ProvenanceMetadata = {
    provenanceVersion: CURRENT_PROVENANCE_VERSION,
    sourceDatabaseId: options.sourceDatabaseId ?? 'local-sqlite',
    environment: options.environment ?? 'local_test',
    exportToolVersion: options.exportToolVersion ?? 'txtli-dr-export/1.0.0',
    captureMethod: 'LOCAL_ATOMIC_READ_TRANSACTION',
    pointInTimeConsistent: true,
    exportedAt: options.createdAt,
    exportStatus,
    isSynthetic
  };

  bundle.provenance = provenance;

  // 5. Digitally sign if signing options are provided
  let isSigned = false;
  if (options.signingKey) {
    bundle = signRecoveryBundle(bundle, {
      keyId: options.signingKey.keyId,
      privateKey: options.signingKey.privateKey,
      provenance
    });
    isSigned = true;
  }

  // 6. Canonical JSON serialization
  const serializedBundleJson = serializeRecoveryBundle(bundle);
  const sizeBytes = Buffer.byteLength(serializedBundleJson, 'utf8');

  return {
    success: true,
    snapshot,
    bundle,
    serializedBundleJson,
    sizeBytes,
    provenance,
    isSigned,
    durationMs: Date.now() - startTime,
    exportStatus,
    isSynthetic
  };
}

/**
 * Validates the completeness, integrity, manifest digests, provenance, and cryptographic
 * signature of an exported snapshot or recovery bundle.
 * 
 * Rejects incomplete exports, tampered digests, mismatched row counts, or invalid signatures.
 */
export function validateExportedSnapshot(
  bundleOrSnapshot: unknown,
  options: ValidateSnapshotOptions = {}
): ExportedSnapshotValidationResult {
  const failures: {
    category: string;
    field?: string;
    table?: string;
    column?: string;
    message: string;
    expected?: unknown;
    actual?: unknown;
  }[] = [];

  if (!bundleOrSnapshot || (typeof bundleOrSnapshot !== 'object' && typeof bundleOrSnapshot !== 'string' && !Buffer.isBuffer(bundleOrSnapshot))) {
    failures.push({
      category: 'FORMAT',
      message: 'Snapshot must be an object, JSON string, or Buffer'
    });
    return { valid: false, errors: failures.map(f => f.message), failures };
  }

  let bundle: any;
  if (typeof bundleOrSnapshot === 'string' || Buffer.isBuffer(bundleOrSnapshot)) {
    try {
      const rawStr = typeof bundleOrSnapshot === 'string' ? bundleOrSnapshot : bundleOrSnapshot.toString('utf8');
      bundle = JSON.parse(rawStr);
    } catch (err: any) {
      failures.push({
        category: 'MALFORMED_JSON',
        message: `Failed to parse snapshot JSON: ${err.message || String(err)}`
      });
      return { valid: false, errors: failures.map(f => f.message), failures };
    }
  } else {
    bundle = (bundleOrSnapshot as any).bundle || bundleOrSnapshot;
  }

  if (!bundle || typeof bundle !== 'object') {
    failures.push({
      category: 'FORMAT',
      message: 'Parsed snapshot bundle must be an object'
    });
    return { valid: false, errors: failures.map(f => f.message), failures };
  }

  const tables = bundle.tables || (bundleOrSnapshot as any).snapshot;
  const manifest = bundle.manifest || (bundleOrSnapshot as any).manifest;
  const provenance = bundle.provenance || (bundleOrSnapshot as any).provenance;
  const signature = bundle.signature || (bundleOrSnapshot as any).signature;

  // 1. Snapshot Schema and Required Tables Validation
  if (!tables || typeof tables !== 'object') {
    failures.push({
      category: 'MISSING_TABLE',
      field: 'tables',
      message: 'Snapshot tables container is missing'
    });
  } else {
    const schemaRes = validateSnapshotSchema(tables);
    if (!schemaRes.valid) {
      for (const sf of schemaRes.failures) {
        failures.push({
          category: sf.category,
          table: sf.table,
          column: sf.column,
          message: sf.message
        });
      }
    }
  }

  // 2. Export Completeness Status Check
  if (!provenance || typeof provenance !== 'object') {
    failures.push({
      category: 'MISSING_PROVENANCE',
      field: 'provenance',
      message: 'Snapshot lacks required provenance metadata block'
    });
  } else {
    const exportStatus = provenance.exportStatus;
    if (exportStatus === 'INCOMPLETE') {
      failures.push({
        category: 'INCOMPLETE_EXPORT',
        field: 'exportStatus',
        message: 'Snapshot export is marked INCOMPLETE; partial exports cannot be recovered',
        expected: 'COMPLETED',
        actual: 'INCOMPLETE'
      });
    } else if (exportStatus === 'FAILED') {
      failures.push({
        category: 'FAILED_EXPORT',
        field: 'exportStatus',
        message: 'Snapshot export is marked FAILED; interrupted or failed exports cannot be recovered',
        expected: 'COMPLETED',
        actual: 'FAILED'
      });
    } else if (exportStatus !== undefined && exportStatus !== 'COMPLETED') {
      failures.push({
        category: 'INCOMPLETE_EXPORT',
        field: 'exportStatus',
        message: `Snapshot export has unsupported status "${exportStatus}"`,
        expected: 'COMPLETED',
        actual: exportStatus
      });
    }

    if (provenance.provenanceVersion !== CURRENT_PROVENANCE_VERSION) {
      failures.push({
        category: 'UNSUPPORTED_VERSION',
        field: 'provenanceVersion',
        message: `Unsupported provenance version: ${provenance.provenanceVersion}. Expected ${CURRENT_PROVENANCE_VERSION}`,
        expected: CURRENT_PROVENANCE_VERSION,
        actual: provenance.provenanceVersion
      });
    }

    if (options.expectedEnvironment && provenance.environment !== options.expectedEnvironment) {
      failures.push({
        category: 'METADATA_MISMATCH',
        field: 'environment',
        message: `Provenance environment mismatch: snapshot is from "${provenance.environment}", expected "${options.expectedEnvironment}"`,
        expected: options.expectedEnvironment,
        actual: provenance.environment
      });
    }

    if (options.requirePointInTimeConsistency && provenance.pointInTimeConsistent !== true) {
      failures.push({
        category: 'CONSISTENCY_VIOLATION',
        field: 'pointInTimeConsistent',
        message: `Snapshot capture method "${provenance.captureMethod}" does not guarantee point-in-time consistency`,
        expected: true,
        actual: provenance.pointInTimeConsistent
      });
    }
  }

  // 3. Manifest Validation & Canonical Digest Matching
  if (!manifest || typeof manifest !== 'object') {
    failures.push({
      category: 'MISSING_FIELD',
      field: 'manifest',
      message: 'Snapshot lacks required recovery manifest'
    });
  } else if (tables && typeof tables === 'object') {
    const manifestVersion = manifest.manifestVersion ?? manifest.manifest_version;
    if (manifestVersion !== CURRENT_MANIFEST_VERSION) {
      failures.push({
        category: 'VERSION',
        field: 'manifestVersion',
        message: `Unsupported manifest version: ${manifestVersion}. Expected: ${CURRENT_MANIFEST_VERSION}`,
        expected: CURRENT_MANIFEST_VERSION,
        actual: manifestVersion
      });
    }

    const snapshotId = manifest.snapshotId ?? manifest.snapshot_id;
    if (!snapshotId || typeof snapshotId !== 'string' || snapshotId.trim() === '') {
      failures.push({
        category: 'SNAPSHOT_ID',
        field: 'snapshotId',
        message: 'Manifest snapshotId is missing or invalid'
      });
    } else if (options.expectedSnapshotId && snapshotId !== options.expectedSnapshotId) {
      failures.push({
        category: 'SNAPSHOT_ID',
        field: 'snapshotId',
        message: `Snapshot ID mismatch: manifest contains "${snapshotId}", expected "${options.expectedSnapshotId}"`,
        expected: options.expectedSnapshotId,
        actual: snapshotId
      });
    }

    const manifestValidation = validateRecoveryManifest(manifest, tables, {
      expectedSnapshotId: options.expectedSnapshotId,
      expectedSchemaVersion: options.expectedSchemaVersion ?? CURRENT_SOURCE_SCHEMA_VERSION
    });

    if (!manifestValidation.valid) {
      for (const mf of manifestValidation.failures) {
        failures.push({
          category: mf.category,
          table: mf.table,
          message: `Manifest validation failure: ${mf.message}`,
          expected: mf.expected,
          actual: mf.actual
        });
      }
    }

    // Direct byte-level canonical SHA-256 digest recalculation
    try {
      if (Array.isArray(tables.pastes)) {
        const expectedPastesSha = manifest.tables?.pastes?.sha256 ?? manifest.expectedDigests?.pastes;
        const actualPastesSha = computeCanonicalSha256(serializePastesTable(convertPasteDataset(tables.pastes)));
        if (expectedPastesSha && actualPastesSha !== expectedPastesSha) {
          failures.push({
            category: 'DIGEST',
            table: 'pastes',
            message: `Canonical SHA-256 digest mismatch for table "pastes"`,
            expected: expectedPastesSha,
            actual: actualPastesSha
          });
        }
      }

      if (Array.isArray(tables.sync_tombstones)) {
        const expectedTombstonesSha = manifest.tables?.sync_tombstones?.sha256 ?? manifest.expectedDigests?.sync_tombstones;
        const actualTombstonesSha = computeCanonicalSha256(serializeTombstonesTable(convertTombstoneDataset(tables.sync_tombstones)));
        if (expectedTombstonesSha && actualTombstonesSha !== expectedTombstonesSha) {
          failures.push({
            category: 'DIGEST',
            table: 'sync_tombstones',
            message: `Canonical SHA-256 digest mismatch for table "sync_tombstones"`,
            expected: expectedTombstonesSha,
            actual: actualTombstonesSha
          });
        }
      }

      if (Array.isArray(tables.system_state)) {
        const expectedStateSha = manifest.tables?.system_state?.sha256 ?? manifest.expectedDigests?.system_state;
        const actualStateSha = computeCanonicalSha256(serializeSystemStateTable(convertSystemStateDataset(tables.system_state)));
        if (expectedStateSha && actualStateSha !== expectedStateSha) {
          failures.push({
            category: 'DIGEST',
            table: 'system_state',
            message: `Canonical SHA-256 digest mismatch for table "system_state"`,
            expected: expectedStateSha,
            actual: actualStateSha
          });
        }
      }
    } catch (err: any) {
      failures.push({
        category: 'CORRUPTION',
        message: `Failed to compute canonical table digests: ${err.message || String(err)}`
      });
    }
  }

  // 4. Cryptographic Signature Verification
  const requireSig = options.requireSignature !== undefined ? options.requireSignature : false;
  if (requireSig || signature || options.trustedKeys) {
    if (!signature) {
      if (requireSig) {
        failures.push({
          category: 'MISSING_SIGNATURE',
          message: 'Snapshot lacks required cryptographic signature envelope'
        });
      }
    } else if (options.trustedKeys) {
      const sigRes = verifyRecoveryBundleSignature(bundle, {
        trustedKeys: options.trustedKeys,
        expectedEnvironment: options.expectedEnvironment,
        requirePointInTimeConsistency: options.requirePointInTimeConsistency
      });
      if (!sigRes.valid) {
        for (const sf of sigRes.failures) {
          failures.push({
            category: sf.category,
            field: sf.field,
            message: sf.message,
            expected: sf.expected,
            actual: sf.actual
          });
        }
      }
    }
  }

  // 5. Recovery Bundle Packaging Validation
  const bundleRes: BundleValidationResult = validateRecoveryBundle(bundle, {
    expectedSnapshotId: options.expectedSnapshotId,
    expectedSchemaVersion: options.expectedSchemaVersion,
    limits: options.limits,
    trustedKeys: options.trustedKeys,
    requireSignature: options.requireSignature,
    expectedEnvironment: options.expectedEnvironment,
    requirePointInTimeConsistency: options.requirePointInTimeConsistency
  });

  if (!bundleRes.valid) {
    for (const bf of bundleRes.failures) {
      // Avoid duplicate failure entries
      const alreadyReported = failures.some(
        f => f.category === bf.category && f.message === bf.message
      );
      if (!alreadyReported) {
        failures.push({
          category: bf.category,
          table: bf.table,
          field: bf.field,
          message: bf.message,
          expected: bf.expected,
          actual: bf.actual
        });
      }
    }
  }

  return {
    valid: failures.length === 0,
    errors: failures.map(f => f.message),
    failures
  };
}

/**
 * Architectural specification for Cloudflare D1 export methods and execution boundaries.
 */
export const D1_EXPORT_ARCHITECTURAL_ANALYSIS = {
  limits: {
    workerMemoryBytes: 128 * 1024 * 1024, // 128 MiB Cloudflare standard Worker limit
    workerCpuTimeoutSec: 30, // 30s CPU limit
    d1SubrequestResponseLimitBytes: 10 * 1024 * 1024, // 10 MiB per D1 response batch
    maxSubrequestsPerWorker: 50 // Standard limit
  },
  captureMethods: [
    {
      methodName: 'CLOUDFLARE_D1_UNCOORDINATED_SEQUENTIAL_READ',
      guaranteesPointInTime: false,
      reason:
        'Sequential SELECT queries across pastes, sync_tombstones, and system_state ' +
        'do not share an atomic transaction in Cloudflare D1. Concurrent writes during ' +
        'pagination can lead to inconsistent entity versions or missing tombstones.',
      requiredPrecondition: 'Permissible only if D1 is quiesced (system_state.status = "READONLY")'
    },
    {
      methodName: 'CLOUDFLARE_D1_ATOMIC_BATCH_READ',
      guaranteesPointInTime: true,
      reason:
        'Executing env.DB.batch([stmt1, stmt2, stmt3]) runs within a single SQLite transaction. ' +
        'However, it is bounded by the 10 MiB response limit, making it unsuitable for datasets > 25,000 rows.',
      requiredPrecondition: 'Dataset size must remain well below 10 MiB'
    },
    {
      methodName: 'CLOUDFLARE_BACKUP_RESTORE_EXTRACTION',
      guaranteesPointInTime: true,
      reason:
        'Cloudflare D1 automated backups produce consistent point-in-time SQLite files. ' +
        'Extraction requires restoring into a temporary database or downloading via wrangler CLI.',
      requiredPrecondition: 'Requires Wrangler CLI credentials and cloud storage integration'
    }
  ]
} as const;
