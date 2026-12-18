/**
 * Txtli Disaster Recovery — Cold-Restore Recovery Manifest Module
 * 
 * Provides deterministic manifest generation, strict fail-closed pre-restore
 * validation, and status tracking for local cold-restore workflows.
 * 
 * Architectural Invariants:
 * - D1 remains Primary, Epoch 1.
 * - Supabase PostgreSQL remains strictly read-only Standby, Epoch 1.
 * - Synthetic data only; zero cloud APIs or production database connections.
 * - Delimiter-safe, injective canonical table serialization and SHA-256 digests.
 * - Caller must supply creation timestamp explicitly to guarantee test reproducibility.
 * - Table allowlist strictly enforced: pastes, sync_tombstones, system_state.
 * - Never restores or manifests sync_outbox.
 */

import {
  RawSqlitePaste,
  RawSqliteTombstone,
  RawSqliteSystemState,
  convertPasteDataset,
  convertTombstoneDataset,
  convertSystemStateDataset
} from './cold-restore-etl';
import {
  serializePastesTable,
  serializeTombstonesTable,
  serializeSystemStateTable,
  computeCanonicalSha256
} from './cold-restore-parity';

export const CURRENT_MANIFEST_VERSION = 1;
export const CURRENT_SOURCE_SCHEMA_VERSION = 8; // Corresponding to migration 0008

export type ManifestRestoreStatus = 'PENDING' | 'APPLIED' | 'FAILED';
export type ManifestParityStatus = 'UNVERIFIED' | 'PASSED' | 'FAILED';

export interface RawSqliteSnapshot {
  pastes: RawSqlitePaste[];
  sync_tombstones: RawSqliteTombstone[];
  system_state: RawSqliteSystemState[];
  [tableName: string]: unknown;
}

export interface TableManifestEntry {
  rowCount: number;
  sha256: string;
}

export interface ManifestTableEntries {
  pastes: TableManifestEntry;
  sync_tombstones: TableManifestEntry;
  system_state: TableManifestEntry;
}

export interface TableCounts {
  pastes: number;
  sync_tombstones: number;
  system_state: number;
}

export interface TableDigests {
  pastes: string;
  sync_tombstones: string;
  system_state: string;
}

export interface RecoveryManifest {
  // Canonical fields (camelCase)
  manifestVersion: number;
  snapshotId: string;
  sourceSchemaVersion: number;
  createdAt: string;
  tables: ManifestTableEntries;
  expectedCounts: TableCounts;
  expectedDigests: TableDigests;
  restoreStatus: ManifestRestoreStatus;
  parityStatus: ManifestParityStatus;

  // Compatibility aliases (snake_case)
  manifest_version?: number;
  snapshot_id?: string;
  source_schema_version?: number;
  schema_version?: number;
  created_at?: string;
  created_at_utc?: string;
  expected_counts?: TableCounts;
  expected_digests?: TableDigests;
  restore_status?: ManifestRestoreStatus;
  parity_status?: ManifestParityStatus;
}

export interface GenerateManifestOptions {
  snapshotId: string;
  createdAt: string;
  sourceSchemaVersion?: number;
  manifestVersion?: number;
}

export type ManifestFailureCategory =
  | 'VERSION'
  | 'SNAPSHOT_ID'
  | 'SCHEMA_VERSION'
  | 'ROW_COUNT'
  | 'DIGEST'
  | 'FORMAT'
  | 'CORRUPTION';

export interface ManifestValidationFailure {
  category: ManifestFailureCategory;
  table?: string;
  message: string;
  expected?: unknown;
  actual?: unknown;
}

export interface ManifestValidationResult {
  valid: boolean;
  errors: string[];
  failures: ManifestValidationFailure[];
}

export interface ValidateManifestOptions {
  expectedSnapshotId?: string;
  expectedSchemaVersion?: number;
  supportedManifestVersions?: number[];
}

export class ManifestValidationError extends Error {
  constructor(
    message: string,
    public readonly failures: ManifestValidationFailure[] = []
  ) {
    super(message);
    this.name = 'ManifestValidationError';
  }
}

/**
 * Generates a deterministic recovery manifest for a given SQLite snapshot.
 * 
 * Requirements:
 * - `createdAt` must be supplied explicitly by the caller (avoids nondeterministic timestamps in tests).
 * - `snapshotId` must be a non-empty string.
 * - Computes canonical SHA-256 digests for `pastes`, `sync_tombstones`, and `system_state`.
 * - Sets initial restoreStatus to 'PENDING' and parityStatus to 'UNVERIFIED'.
 */
export function generateRecoveryManifest(
  snapshot: RawSqliteSnapshot,
  options: GenerateManifestOptions
): RecoveryManifest {
  if (!options || typeof options !== 'object') {
    throw new ManifestValidationError('Manifest options must be an object');
  }

  if (typeof options.snapshotId !== 'string' || options.snapshotId.trim() === '') {
    throw new ManifestValidationError('snapshotId must be a non-empty string');
  }

  if (typeof options.createdAt !== 'string' || options.createdAt.trim() === '') {
    throw new ManifestValidationError(
      'createdAt must be explicitly supplied by the caller (nondeterministic timestamps are disallowed)'
    );
  }

  const manifestVersion = options.manifestVersion ?? CURRENT_MANIFEST_VERSION;
  const sourceSchemaVersion = options.sourceSchemaVersion ?? CURRENT_SOURCE_SCHEMA_VERSION;

  const rawPastes = Array.isArray(snapshot?.pastes) ? snapshot.pastes : [];
  const rawTombstones = Array.isArray(snapshot?.sync_tombstones) ? snapshot.sync_tombstones : [];
  const rawState = Array.isArray(snapshot?.system_state) ? snapshot.system_state : [];

  // Convert raw rows through pure ETL to normalize data before canonical serialization
  const convertedPastes = convertPasteDataset(rawPastes);
  const convertedTombstones = convertTombstoneDataset(rawTombstones);
  const convertedState = convertSystemStateDataset(rawState);

  // Compute canonical SHA-256 digests
  const pastesDigest = computeCanonicalSha256(serializePastesTable(convertedPastes));
  const tombstonesDigest = computeCanonicalSha256(serializeTombstonesTable(convertedTombstones));
  const stateDigest = computeCanonicalSha256(serializeSystemStateTable(convertedState));

  const tables: ManifestTableEntries = {
    pastes: {
      rowCount: rawPastes.length,
      sha256: pastesDigest
    },
    sync_tombstones: {
      rowCount: rawTombstones.length,
      sha256: tombstonesDigest
    },
    system_state: {
      rowCount: rawState.length,
      sha256: stateDigest
    }
  };

  const expectedCounts: TableCounts = {
    pastes: rawPastes.length,
    sync_tombstones: rawTombstones.length,
    system_state: rawState.length
  };

  const expectedDigests: TableDigests = {
    pastes: pastesDigest,
    sync_tombstones: tombstonesDigest,
    system_state: stateDigest
  };

  return {
    manifestVersion,
    snapshotId: options.snapshotId,
    sourceSchemaVersion,
    createdAt: options.createdAt,
    tables,
    expectedCounts,
    expectedDigests,
    restoreStatus: 'PENDING',
    parityStatus: 'UNVERIFIED',

    // snake_case aliases for full API compatibility
    manifest_version: manifestVersion,
    snapshot_id: options.snapshotId,
    source_schema_version: sourceSchemaVersion,
    schema_version: sourceSchemaVersion,
    created_at: options.createdAt,
    created_at_utc: options.createdAt,
    expected_counts: { ...expectedCounts },
    expected_digests: { ...expectedDigests },
    restore_status: 'PENDING',
    parity_status: 'UNVERIFIED'
  };
}

/**
 * Alias for generateRecoveryManifest
 */
export const createSnapshotRecoveryManifest = generateRecoveryManifest;

/**
 * Updates the lifecycle status of a recovery manifest immutably.
 */
export function updateManifestStatus(
  manifest: RecoveryManifest,
  restoreStatus: ManifestRestoreStatus,
  parityStatus: ManifestParityStatus
): RecoveryManifest {
  return {
    ...manifest,
    restoreStatus,
    parityStatus,
    restore_status: restoreStatus,
    parity_status: parityStatus
  };
}

/**
 * Validates a recovery manifest against a source SQLite snapshot prior to restoration.
 * 
 * Verifies:
 * 1. Supported manifest version.
 * 2. Non-empty snapshot ID and optional match against expectedSnapshotId.
 * 3. Matching source schema version.
 * 4. Non-empty creation timestamp.
 * 5. Exact row counts for pastes, sync_tombstones, and system_state.
 * 6. Exact canonical SHA-256 digests for all authorized tables.
 * 7. Absence of corrupt or unparseable rows.
 */
export function validateRecoveryManifest(
  manifest: RecoveryManifest,
  snapshot: RawSqliteSnapshot,
  options?: ValidateManifestOptions
): ManifestValidationResult {
  const failures: ManifestValidationFailure[] = [];

  // 1. Basic object format verification
  if (!manifest || typeof manifest !== 'object') {
    failures.push({
      category: 'FORMAT',
      message: 'Recovery manifest must be a non-null object'
    });
    return {
      valid: false,
      errors: failures.map(f => f.message),
      failures
    };
  }

  // 2. Manifest Version Check
  const version = manifest.manifestVersion ?? manifest.manifest_version;
  const supportedVersions = options?.supportedManifestVersions ?? [CURRENT_MANIFEST_VERSION];
  if (typeof version !== 'number' || !supportedVersions.includes(version)) {
    failures.push({
      category: 'VERSION',
      message: `Unsupported manifest version: ${version}. Supported versions: ${supportedVersions.join(', ')}`,
      expected: supportedVersions,
      actual: version
    });
  }

  // 3. Snapshot ID Check
  const snapshotId = manifest.snapshotId ?? manifest.snapshot_id;
  if (typeof snapshotId !== 'string' || snapshotId.trim() === '') {
    failures.push({
      category: 'SNAPSHOT_ID',
      message: 'Manifest snapshot ID must be a non-empty string'
    });
  } else if (options?.expectedSnapshotId && snapshotId !== options.expectedSnapshotId) {
    failures.push({
      category: 'SNAPSHOT_ID',
      message: `Snapshot ID mismatch: manifest contains "${snapshotId}", but expected "${options.expectedSnapshotId}"`,
      expected: options.expectedSnapshotId,
      actual: snapshotId
    });
  }

  // 4. Source Schema Version Check
  const schemaVersion = manifest.sourceSchemaVersion ?? manifest.source_schema_version ?? manifest.schema_version;
  const expectedSchemaVersion = options?.expectedSchemaVersion ?? CURRENT_SOURCE_SCHEMA_VERSION;
  if (typeof schemaVersion !== 'number' || schemaVersion !== expectedSchemaVersion) {
    failures.push({
      category: 'SCHEMA_VERSION',
      message: `Unsupported source schema version: ${schemaVersion}. Expected: ${expectedSchemaVersion}`,
      expected: expectedSchemaVersion,
      actual: schemaVersion
    });
  }

  // 5. Creation Timestamp Check
  const createdAt = manifest.createdAt ?? manifest.created_at ?? manifest.created_at_utc;
  if (typeof createdAt !== 'string' || createdAt.trim() === '') {
    failures.push({
      category: 'FORMAT',
      message: 'Manifest creation timestamp (createdAt) is missing or invalid'
    });
  }

  // 6. Snapshot Presence Check
  if (!snapshot || typeof snapshot !== 'object') {
    failures.push({
      category: 'FORMAT',
      message: 'Snapshot to validate against must be a non-null object'
    });
    return {
      valid: false,
      errors: failures.map(f => f.message),
      failures
    };
  }

  // 7. Table-by-Table Row Count & Canonical Digest Verification
  const tablesToCheck = ['pastes', 'sync_tombstones', 'system_state'] as const;

  for (const tableName of tablesToCheck) {
    const rawRows = Array.isArray(snapshot[tableName]) ? snapshot[tableName] : [];

    // Extract expected row count from manifest
    const expectedCount =
      manifest.tables?.[tableName]?.rowCount ??
      manifest.expectedCounts?.[tableName] ??
      manifest.expected_counts?.[tableName];

    if (typeof expectedCount !== 'number' || expectedCount < 0) {
      failures.push({
        category: 'ROW_COUNT',
        table: tableName,
        message: `Manifest is missing valid expected row count for table "${tableName}"`,
        expected: '>= 0',
        actual: expectedCount
      });
    } else if (rawRows.length !== expectedCount) {
      failures.push({
        category: 'ROW_COUNT',
        table: tableName,
        message: `Row count mismatch for table "${tableName}": manifest expected ${expectedCount}, but snapshot contains ${rawRows.length}`,
        expected: expectedCount,
        actual: rawRows.length
      });
    }

    // Extract expected SHA-256 digest from manifest
    const expectedDigest =
      manifest.tables?.[tableName]?.sha256 ??
      manifest.expectedDigests?.[tableName] ??
      manifest.expected_digests?.[tableName];

    if (typeof expectedDigest !== 'string' || expectedDigest.trim() === '') {
      failures.push({
        category: 'DIGEST',
        table: tableName,
        message: `Manifest is missing expected SHA-256 digest for table "${tableName}"`
      });
      continue;
    }

    // Attempt ETL conversion and digest computation from actual snapshot
    try {
      let actualDigest: string;
      if (tableName === 'pastes') {
        const converted = convertPasteDataset(rawRows);
        actualDigest = computeCanonicalSha256(serializePastesTable(converted));
      } else if (tableName === 'sync_tombstones') {
        const converted = convertTombstoneDataset(rawRows);
        actualDigest = computeCanonicalSha256(serializeTombstonesTable(converted));
      } else {
        const converted = convertSystemStateDataset(rawRows);
        actualDigest = computeCanonicalSha256(serializeSystemStateTable(converted));
      }

      if (actualDigest !== expectedDigest) {
        failures.push({
          category: 'DIGEST',
          table: tableName,
          message: `Digest mismatch for table "${tableName}": manifest expected ${expectedDigest}, but snapshot computed ${actualDigest}`,
          expected: expectedDigest,
          actual: actualDigest
        });
      }
    } catch (err: any) {
      failures.push({
        category: 'CORRUPTION',
        table: tableName,
        message: `Snapshot ETL conversion failed for table "${tableName}": ${err.message}`
      });
    }
  }

  const valid = failures.length === 0;
  return {
    valid,
    errors: failures.map(f => f.message),
    failures
  };
}

/**
 * Asserts that a recovery manifest is valid, throwing ManifestValidationError on failure.
 */
export function assertValidRecoveryManifest(
  manifest: RecoveryManifest,
  snapshot: RawSqliteSnapshot,
  options?: ValidateManifestOptions
): void {
  const result = validateRecoveryManifest(manifest, snapshot, options);
  if (!result.valid) {
    throw new ManifestValidationError(
      `Manifest validation failed (${result.errors.length} errors):\n- ${result.errors.join('\n- ')}`,
      result.failures
    );
  }
}
