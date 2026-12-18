/**
 * Txtli Disaster Recovery — Recovery Bundle Module
 * 
 * Packages synthetic D1 snapshots, Step 6 recovery manifests, and operational limits
 * into a deterministic, reproducible recovery bundle with fail-closed pre-restore validation.
 * 
 * Safety & Architecture Invariants:
 * - Cloudflare D1 remains Primary, Epoch 1.
 * - Supabase PostgreSQL remains strictly read-only Standby, Epoch 1.
 * - Synthetic data only; zero cloud APIs, remote database connections, or production deployments.
 * - Enforces explicit file-size and record-count limits to prevent resource exhaustion attacks.
 * - Canonically sorts rows and JSON keys to ensure byte-for-byte serialization determinism.
 * - Strictly excludes unauthorized tables (e.g. sync_outbox).
 * - Complete fail-closed pre-restore validation prior to any target DB initialization or SQL execution.
 */

import {
  RawSqlitePaste,
  RawSqliteTombstone,
  RawSqliteSystemState,
  isRestorableTable,
  RESTORABLE_TABLES
} from './cold-restore-etl';
import { compareOctetStrings } from './cold-restore-parity';
import {
  RecoveryManifest,
  RawSqliteSnapshot,
  generateRecoveryManifest,
  validateRecoveryManifest,
  CURRENT_MANIFEST_VERSION,
  CURRENT_SOURCE_SCHEMA_VERSION
} from './cold-restore-manifest';
import {
  ProvenanceMetadata,
  SignatureEnvelope,
  verifyRecoveryBundleSignature,
  KeyStore
} from './cold-restore-provenance';

export const CURRENT_BUNDLE_VERSION = 1;

/**
 * Documented default operational limits for the recovery bundle.
 */
export const DEFAULT_BUNDLE_LIMITS = {
  /** Maximum raw serialized bundle size in bytes: 50 MiB */
  maxSizeBytes: 50 * 1024 * 1024,
  /** Maximum records permitted in any single table: 100,000 */
  maxRecordCountPerTable: 100_000,
  /** Maximum total records permitted across all tables: 250,000 */
  maxTotalRecords: 250_000
} as const;

export interface BundleLimits {
  maxSizeBytes: number;
  maxRecordCountPerTable: number;
  maxTotalRecords: number;
}

export const ALLOWED_TOP_LEVEL_BUNDLE_KEYS = new Set<string>([
  'bundleVersion',
  'bundle_version',
  'snapshotId',
  'snapshot_id',
  'sourceSchemaVersion',
  'source_schema_version',
  'schema_version',
  'createdAt',
  'created_at',
  'created_at_utc',
  'limits',
  'tables',
  'manifest',
  'provenance',
  'signature'
]);

export interface RecoveryBundle {
  bundleVersion: number;
  snapshotId: string;
  sourceSchemaVersion: number;
  createdAt: string;
  limits: BundleLimits;
  tables: {
    pastes: RawSqlitePaste[];
    sync_tombstones: RawSqliteTombstone[];
    system_state: RawSqliteSystemState[];
    [tableName: string]: unknown;
  };
  manifest: RecoveryManifest;
  provenance?: ProvenanceMetadata;
  signature?: SignatureEnvelope;

  // Compatibility aliases
  bundle_version?: number;
  snapshot_id?: string;
  source_schema_version?: number;
  schema_version?: number;
  created_at?: string;
  created_at_utc?: string;
}

export interface CreateBundleOptions {
  snapshotId: string;
  createdAt: string; // Caller-supplied ISO timestamp
  sourceSchemaVersion?: number;
  bundleVersion?: number;
  limits?: Partial<BundleLimits>;
  manifest?: RecoveryManifest;
}

export type BundleFailureCategory =
  | 'MALFORMED_JSON'
  | 'PAYLOAD_OVERSIZED'
  | 'UNEXPECTED_FIELD'
  | 'MISSING_FIELD'
  | 'VERSION'
  | 'SNAPSHOT_ID'
  | 'SCHEMA_VERSION'
  | 'TIMESTAMP'
  | 'LIMIT_EXCEEDED'
  | 'MISSING_TABLE'
  | 'UNAUTHORIZED_TABLE'
  | 'DUPLICATE_KEY'
  | 'MALFORMED_RECORD'
  | 'ROW_COUNT'
  | 'MANIFEST_MISMATCH'
  | 'DIGEST'
  | 'CORRUPTION'
  | 'MISSING_SIGNATURE'
  | 'SIGNATURE_INVALID'
  | 'UNKNOWN_KEY_ID'
  | 'UNSUPPORTED_ALGORITHM'
  | 'PROVENANCE_INVALID'
  | 'INCOMPLETE_EXPORT';

export interface BundleValidationFailure {
  category: BundleFailureCategory;
  field?: string;
  table?: string;
  message: string;
  expected?: unknown;
  actual?: unknown;
}

export interface BundleValidationResult {
  valid: boolean;
  bundle?: RecoveryBundle;
  errors: string[];
  failures: BundleValidationFailure[];
}

export interface ValidateBundleOptions {
  expectedSnapshotId?: string;
  expectedSchemaVersion?: number;
  supportedBundleVersions?: number[];
  limits?: Partial<BundleLimits>;
  allowUnexpectedFields?: boolean;
  /** If true, asserts bundle contains a valid signature envelope and trustedKeys */
  requireSignature?: boolean;
  /** Map of trusted key IDs to public keys for signature verification */
  trustedKeys?: KeyStore;
  /** If provided, asserts provenance environment matches this string */
  expectedEnvironment?: string;
  /** If true, asserts provenance pointInTimeConsistent is true */
  requirePointInTimeConsistency?: boolean;
}

export class BundleValidationError extends Error {
  constructor(
    message: string,
    public readonly failures: BundleValidationFailure[] = []
  ) {
    super(message);
    this.name = 'BundleValidationError';
  }
}

/**
 * Recursively sorts all object keys in lexicographical order.
 * Guarantees that JSON.stringify produces deterministic key ordering.
 */
export function sortObjectKeysRecursively(obj: unknown): unknown {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(sortObjectKeysRecursively);
  }
  const keys = Object.keys(obj as Record<string, unknown>).sort();
  const sortedObj: Record<string, unknown> = {};
  for (const k of keys) {
    sortedObj[k] = sortObjectKeysRecursively((obj as Record<string, unknown>)[k]);
  }
  return sortedObj;
}

/**
 * Canonically sorts raw snapshot tables by their primary keys using raw unsigned octet ordering.
 */
export function canonicalSortSnapshotTables(tables: {
  pastes?: RawSqlitePaste[];
  sync_tombstones?: RawSqliteTombstone[];
  system_state?: RawSqliteSystemState[];
}): {
  pastes: RawSqlitePaste[];
  sync_tombstones: RawSqliteTombstone[];
  system_state: RawSqliteSystemState[];
} {
  const sortedPastes = [...(tables.pastes ?? [])].sort((a, b) =>
    compareOctetStrings(String(a.id ?? ''), String(b.id ?? ''))
  );

  const sortedTombstones = [...(tables.sync_tombstones ?? [])].sort((a, b) =>
    compareOctetStrings(String(a.id ?? ''), String(b.id ?? ''))
  );

  const sortedState = [...(tables.system_state ?? [])].sort((a, b) => {
    const idA = Number(a.id) || 1;
    const idB = Number(b.id) || 1;
    return idA - idB;
  });

  return {
    pastes: sortedPastes,
    sync_tombstones: sortedTombstones,
    system_state: sortedState
  };
}

/**
 * Serializes a recovery bundle into a canonical, deterministic JSON string.
 */
export function serializeRecoveryBundle(bundle: RecoveryBundle): string {
  // 1. Ensure tables are canonically sorted
  const sortedTables = canonicalSortSnapshotTables(bundle.tables);

  const canonicalBundle: RecoveryBundle = {
    bundleVersion: bundle.bundleVersion ?? bundle.bundle_version ?? CURRENT_BUNDLE_VERSION,
    snapshotId: bundle.snapshotId ?? bundle.snapshot_id,
    sourceSchemaVersion: bundle.sourceSchemaVersion ?? bundle.source_schema_version ?? bundle.schema_version ?? CURRENT_SOURCE_SCHEMA_VERSION,
    createdAt: bundle.createdAt ?? bundle.created_at ?? bundle.created_at_utc,
    limits: {
      maxSizeBytes: bundle.limits.maxSizeBytes,
      maxRecordCountPerTable: bundle.limits.maxRecordCountPerTable,
      maxTotalRecords: bundle.limits.maxTotalRecords
    },
    tables: sortedTables,
    manifest: bundle.manifest
  };

  if (bundle.provenance) {
    canonicalBundle.provenance = bundle.provenance;
  }
  if (bundle.signature) {
    canonicalBundle.signature = bundle.signature;
  }

  // 2. Sort all object keys recursively
  const sortedStructure = sortObjectKeysRecursively(canonicalBundle);

  // 3. Stringify with standard 2-space indentation
  return JSON.stringify(sortedStructure, null, 2);
}

/**
 * Packages a synthetic snapshot and its Step 6 recovery manifest into a RecoveryBundle.
 */
export function createRecoveryBundle(
  snapshot: RawSqliteSnapshot,
  options: CreateBundleOptions
): RecoveryBundle {
  if (!options || typeof options !== 'object') {
    throw new BundleValidationError('CreateBundleOptions must be an object');
  }

  if (typeof options.snapshotId !== 'string' || options.snapshotId.trim() === '') {
    throw new BundleValidationError('snapshotId must be a non-empty string');
  }

  if (typeof options.createdAt !== 'string' || options.createdAt.trim() === '') {
    throw new BundleValidationError(
      'createdAt must be explicitly supplied by the caller (nondeterministic timestamps are disallowed)'
    );
  }

  const bundleVersion = options.bundleVersion ?? CURRENT_BUNDLE_VERSION;
  const sourceSchemaVersion = options.sourceSchemaVersion ?? CURRENT_SOURCE_SCHEMA_VERSION;

  const limits: BundleLimits = {
    maxSizeBytes: options.limits?.maxSizeBytes ?? DEFAULT_BUNDLE_LIMITS.maxSizeBytes,
    maxRecordCountPerTable: options.limits?.maxRecordCountPerTable ?? DEFAULT_BUNDLE_LIMITS.maxRecordCountPerTable,
    maxTotalRecords: options.limits?.maxTotalRecords ?? DEFAULT_BUNDLE_LIMITS.maxTotalRecords
  };

  // 1. Canonically sort tables
  const sortedTables = canonicalSortSnapshotTables(snapshot);

  // 2. Use existing manifest or generate one deterministically from the canonical tables
  let manifest = options.manifest;
  if (!manifest) {
    manifest = generateRecoveryManifest(sortedTables, {
      snapshotId: options.snapshotId,
      createdAt: options.createdAt,
      sourceSchemaVersion
    });
  }

  return {
    bundleVersion,
    snapshotId: options.snapshotId,
    sourceSchemaVersion,
    createdAt: options.createdAt,
    limits,
    tables: sortedTables,
    manifest,

    // Aliases
    bundle_version: bundleVersion,
    snapshot_id: options.snapshotId,
    source_schema_version: sourceSchemaVersion,
    schema_version: sourceSchemaVersion,
    created_at: options.createdAt,
    created_at_utc: options.createdAt
  };
}

/**
 * Helper that creates and serializes a recovery bundle in one call.
 */
export function exportRecoveryBundle(
  snapshot: RawSqliteSnapshot,
  options: CreateBundleOptions
): { bundle: RecoveryBundle; serialized: string } {
  const bundle = createRecoveryBundle(snapshot, options);
  const serialized = serializeRecoveryBundle(bundle);
  return { bundle, serialized };
}

/**
 * Performs rigorous, fail-closed validation of a recovery bundle before database initialization.
 */
export function validateRecoveryBundle(
  rawInput: string | Buffer | unknown,
  options?: ValidateBundleOptions
): BundleValidationResult {
  const failures: BundleValidationFailure[] = [];

  const maxSizeBytes = options?.limits?.maxSizeBytes ?? DEFAULT_BUNDLE_LIMITS.maxSizeBytes;

  // 1. Size Check before JSON parsing (Defends against memory bombs)
  if (typeof rawInput === 'string' || Buffer.isBuffer(rawInput)) {
    const byteLength = typeof rawInput === 'string' ? Buffer.byteLength(rawInput, 'utf8') : rawInput.length;
    if (byteLength > maxSizeBytes) {
      failures.push({
        category: 'PAYLOAD_OVERSIZED',
        message: `Bundle payload size (${byteLength} bytes) exceeds maximum permitted limit (${maxSizeBytes} bytes)`,
        expected: `<= ${maxSizeBytes}`,
        actual: byteLength
      });
      return {
        valid: false,
        errors: failures.map(f => f.message),
        failures
      };
    }
  }

  // 2. Safe JSON Parsing
  let parsed: any;
  if (typeof rawInput === 'string' || Buffer.isBuffer(rawInput)) {
    try {
      const text = typeof rawInput === 'string' ? rawInput : rawInput.toString('utf8');
      parsed = JSON.parse(text);
    } catch (err: any) {
      failures.push({
        category: 'MALFORMED_JSON',
        message: `Malformed JSON payload: ${err.message}`
      });
      return {
        valid: false,
        errors: failures.map(f => f.message),
        failures
      };
    }
  } else {
    parsed = rawInput;
  }

  // 3. Object Shape Validation
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    failures.push({
      category: 'MALFORMED_RECORD',
      message: 'Recovery bundle must be a valid non-null JSON object'
    });
    return {
      valid: false,
      errors: failures.map(f => f.message),
      failures
    };
  }

  // 4. Unexpected Fields Check
  if (!options?.allowUnexpectedFields) {
    for (const key of Object.keys(parsed)) {
      if (!ALLOWED_TOP_LEVEL_BUNDLE_KEYS.has(key)) {
        failures.push({
          category: 'UNEXPECTED_FIELD',
          field: key,
          message: `Unexpected top-level field "${key}" detected in recovery bundle`,
          expected: Array.from(ALLOWED_TOP_LEVEL_BUNDLE_KEYS)
        });
      }
    }
  }

  // 5. Version Checks
  const bundleVersion = parsed.bundleVersion ?? parsed.bundle_version;
  const supportedBundleVersions = options?.supportedBundleVersions ?? [CURRENT_BUNDLE_VERSION];
  if (typeof bundleVersion !== 'number' || !supportedBundleVersions.includes(bundleVersion)) {
    failures.push({
      category: 'VERSION',
      message: `Unsupported bundle version: ${bundleVersion}. Supported versions: ${supportedBundleVersions.join(', ')}`,
      expected: supportedBundleVersions,
      actual: bundleVersion
    });
  }

  // 6. Snapshot ID Check
  const snapshotId = parsed.snapshotId ?? parsed.snapshot_id;
  if (typeof snapshotId !== 'string' || snapshotId.trim() === '') {
    failures.push({
      category: 'SNAPSHOT_ID',
      message: 'Bundle snapshotId must be a non-empty string'
    });
  } else if (options?.expectedSnapshotId && snapshotId !== options.expectedSnapshotId) {
    failures.push({
      category: 'SNAPSHOT_ID',
      message: `Snapshot ID mismatch: bundle contains "${snapshotId}", but expected "${options.expectedSnapshotId}"`,
      expected: options.expectedSnapshotId,
      actual: snapshotId
    });
  }

  // 7. Schema Version Check
  const schemaVersion = parsed.sourceSchemaVersion ?? parsed.source_schema_version ?? parsed.schema_version;
  const expectedSchemaVersion = options?.expectedSchemaVersion ?? CURRENT_SOURCE_SCHEMA_VERSION;
  if (typeof schemaVersion !== 'number' || schemaVersion !== expectedSchemaVersion) {
    failures.push({
      category: 'SCHEMA_VERSION',
      message: `Unsupported source schema version: ${schemaVersion}. Expected: ${expectedSchemaVersion}`,
      expected: expectedSchemaVersion,
      actual: schemaVersion
    });
  }

  // 8. Creation Timestamp Check
  const createdAt = parsed.createdAt ?? parsed.created_at ?? parsed.created_at_utc;
  if (typeof createdAt !== 'string' || createdAt.trim() === '') {
    failures.push({
      category: 'TIMESTAMP',
      message: 'Bundle creation timestamp (createdAt) is missing or invalid'
    });
  }

  // 9. Operational Limits Validation
  if (!parsed.limits || typeof parsed.limits !== 'object') {
    failures.push({
      category: 'MISSING_FIELD',
      field: 'limits',
      message: 'Bundle limits metadata is missing or invalid'
    });
  }

  const effectiveMaxPerTable =
    options?.limits?.maxRecordCountPerTable ??
    parsed.limits?.maxRecordCountPerTable ??
    DEFAULT_BUNDLE_LIMITS.maxRecordCountPerTable;

  const effectiveMaxTotalRecords =
    options?.limits?.maxTotalRecords ??
    parsed.limits?.maxTotalRecords ??
    DEFAULT_BUNDLE_LIMITS.maxTotalRecords;

  // 10. Tables Container Check
  if (!parsed.tables || typeof parsed.tables !== 'object' || Array.isArray(parsed.tables)) {
    failures.push({
      category: 'MISSING_TABLE',
      field: 'tables',
      message: 'Bundle tables container is missing or not an object'
    });
    return {
      valid: false,
      errors: failures.map(f => f.message),
      failures
    };
  }

  // Check for unauthorized tables in `tables`
  for (const tableName of Object.keys(parsed.tables)) {
    if (tableName === 'sync_outbox' || !isRestorableTable(tableName)) {
      failures.push({
        category: 'UNAUTHORIZED_TABLE',
        table: tableName,
        message: `Unauthorized table "${tableName}" present in bundle. sync_outbox and arbitrary tables are strictly forbidden from cold restore.`
      });
    }
  }

  // Required tables check
  for (const reqTable of RESTORABLE_TABLES) {
    if (!Array.isArray(parsed.tables[reqTable])) {
      failures.push({
        category: 'MISSING_TABLE',
        table: reqTable,
        message: `Required table "${reqTable}" is missing or not an array in bundle tables`
      });
    }
  }

  // If missing tables, halt detailed row inspection
  if (failures.some(f => f.category === 'MISSING_TABLE')) {
    return {
      valid: false,
      errors: failures.map(f => f.message),
      failures
    };
  }

  const rawPastes: unknown[] = parsed.tables.pastes;
  const rawTombstones: unknown[] = parsed.tables.sync_tombstones;
  const rawState: unknown[] = parsed.tables.system_state;

  const totalRecords = rawPastes.length + rawTombstones.length + rawState.length;

  if (rawPastes.length > effectiveMaxPerTable) {
    failures.push({
      category: 'LIMIT_EXCEEDED',
      table: 'pastes',
      message: `Pastes record count (${rawPastes.length}) exceeds maximum permitted per table (${effectiveMaxPerTable})`,
      expected: `<= ${effectiveMaxPerTable}`,
      actual: rawPastes.length
    });
  }

  if (rawTombstones.length > effectiveMaxPerTable) {
    failures.push({
      category: 'LIMIT_EXCEEDED',
      table: 'sync_tombstones',
      message: `Tombstones record count (${rawTombstones.length}) exceeds maximum permitted per table (${effectiveMaxPerTable})`,
      expected: `<= ${effectiveMaxPerTable}`,
      actual: rawTombstones.length
    });
  }

  if (totalRecords > effectiveMaxTotalRecords) {
    failures.push({
      category: 'LIMIT_EXCEEDED',
      message: `Total record count (${totalRecords}) exceeds maximum permitted limit (${effectiveMaxTotalRecords})`,
      expected: `<= ${effectiveMaxTotalRecords}`,
      actual: totalRecords
    });
  }

  // 11. Duplicate Primary Key & Record Shape Inspection for `pastes`
  const seenPasteIds = new Set<string>();
  for (let i = 0; i < rawPastes.length; i++) {
    const row = rawPastes[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'pastes',
        message: `Record at pastes[${i}] must be an object`
      });
      continue;
    }
    const r = row as Record<string, unknown>;
    if (typeof r.id !== 'string' || r.id.trim() === '') {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'pastes',
        field: 'id',
        message: `Record at pastes[${i}] has missing or invalid string id`
      });
      continue;
    }
    if (seenPasteIds.has(r.id)) {
      failures.push({
        category: 'DUPLICATE_KEY',
        table: 'pastes',
        field: 'id',
        message: `Duplicate primary key "${r.id}" detected in pastes table at index ${i}`,
        actual: r.id
      });
    } else {
      seenPasteIds.add(r.id);
    }

    if (typeof r.content !== 'string') {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'pastes',
        field: 'content',
        message: `Record at pastes[${i}] content must be a string`
      });
    }

    if (typeof r.created_at !== 'number' || !Number.isInteger(r.created_at) || r.created_at < 0) {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'pastes',
        field: 'created_at',
        message: `Record at pastes[${i}] created_at must be a non-negative integer, got ${r.created_at}`
      });
    }

    if (r.expires_at !== null && r.expires_at !== undefined) {
      if (typeof r.expires_at !== 'number' || !Number.isInteger(r.expires_at) || r.expires_at < 0) {
        failures.push({
          category: 'MALFORMED_RECORD',
          table: 'pastes',
          field: 'expires_at',
          message: `Record at pastes[${i}] expires_at must be an integer >= 0 or null, got ${r.expires_at}`
        });
      }
    }

    if (r.max_views !== null && r.max_views !== undefined) {
      if (typeof r.max_views !== 'number' || !Number.isInteger(r.max_views) || r.max_views < 1) {
        failures.push({
          category: 'MALFORMED_RECORD',
          table: 'pastes',
          field: 'max_views',
          message: `Record at pastes[${i}] max_views must be an integer >= 1 or null, got ${r.max_views}`
        });
      }
    }

    if (r.views_remaining !== null && r.views_remaining !== undefined) {
      if (typeof r.views_remaining !== 'number' || !Number.isInteger(r.views_remaining) || r.views_remaining < 0) {
        failures.push({
          category: 'MALFORMED_RECORD',
          table: 'pastes',
          field: 'views_remaining',
          message: `Record at pastes[${i}] views_remaining must be an integer >= 0 or null, got ${r.views_remaining}`
        });
      }
    }

    if (r.version !== null && r.version !== undefined) {
      if (typeof r.version !== 'number' || !Number.isInteger(r.version) || r.version < 1) {
        failures.push({
          category: 'MALFORMED_RECORD',
          table: 'pastes',
          field: 'version',
          message: `Record at pastes[${i}] version must be an integer >= 1, got ${r.version}`
        });
      }
    }
  }

  // 12. Duplicate Primary Key & Record Shape Inspection for `sync_tombstones`
  const seenTombstoneIds = new Set<string>();
  for (let i = 0; i < rawTombstones.length; i++) {
    const row = rawTombstones[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'sync_tombstones',
        message: `Record at sync_tombstones[${i}] must be an object`
      });
      continue;
    }
    const r = row as Record<string, unknown>;
    if (typeof r.id !== 'string' || r.id.trim() === '') {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'sync_tombstones',
        field: 'id',
        message: `Record at sync_tombstones[${i}] has missing or invalid string id`
      });
      continue;
    }
    if (seenTombstoneIds.has(r.id)) {
      failures.push({
        category: 'DUPLICATE_KEY',
        table: 'sync_tombstones',
        field: 'id',
        message: `Duplicate primary key "${r.id}" detected in sync_tombstones at index ${i}`,
        actual: r.id
      });
    } else {
      seenTombstoneIds.add(r.id);
    }

    if (typeof r.deleted_at !== 'number' || !Number.isInteger(r.deleted_at) || r.deleted_at < 0) {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'sync_tombstones',
        field: 'deleted_at',
        message: `Record at sync_tombstones[${i}] deleted_at must be an integer >= 0, got ${r.deleted_at}`
      });
    }

    if (r.epoch !== null && r.epoch !== undefined) {
      if (typeof r.epoch !== 'number' || !Number.isInteger(r.epoch) || r.epoch < 1) {
        failures.push({
          category: 'MALFORMED_RECORD',
          table: 'sync_tombstones',
          field: 'epoch',
          message: `Record at sync_tombstones[${i}] epoch must be an integer >= 1 or null, got ${r.epoch}`
        });
      }
    }

    if (r.version !== null && r.version !== undefined) {
      if (typeof r.version !== 'number' || !Number.isInteger(r.version) || r.version < 1) {
        failures.push({
          category: 'MALFORMED_RECORD',
          table: 'sync_tombstones',
          field: 'version',
          message: `Record at sync_tombstones[${i}] version must be an integer >= 1, got ${r.version}`
        });
      }
    }
  }

  // 13. System State Shape & Constraint Inspection
  if (rawState.length > 1) {
    failures.push({
      category: 'ROW_COUNT',
      table: 'system_state',
      message: `system_state table must contain at most 1 record (id = 1 check constraint), found ${rawState.length}`,
      expected: '<= 1',
      actual: rawState.length
    });
  } else if (rawState.length === 1) {
    const s = rawState[0] as Record<string, unknown>;
    if (s.id !== 1) {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'system_state',
        field: 'id',
        message: `system_state.id must be 1 per check constraint, got ${s.id}`
      });
    }
    if (typeof s.epoch !== 'number' || !Number.isInteger(s.epoch) || s.epoch < 1) {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'system_state',
        field: 'epoch',
        message: `system_state.epoch must be an integer >= 1, got ${s.epoch}`
      });
    }
    if (s.primary_db !== 'POSTGRES' && s.primary_db !== 'D1') {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'system_state',
        field: 'primary_db',
        message: `system_state.primary_db must be 'POSTGRES' or 'D1', got ${s.primary_db}`
      });
    }
    if (s.status !== 'PRIMARY' && s.status !== 'STANDBY' && s.status !== 'READONLY') {
      failures.push({
        category: 'MALFORMED_RECORD',
        table: 'system_state',
        field: 'status',
        message: `system_state.status must be 'PRIMARY', 'STANDBY', or 'READONLY', got ${s.status}`
      });
    }
  }

  // 14. Manifest Cross-Validation & Digest Verification
  if (!parsed.manifest || typeof parsed.manifest !== 'object') {
    failures.push({
      category: 'MISSING_FIELD',
      field: 'manifest',
      message: 'Bundle is missing the required Step 6 recovery manifest'
    });
  } else {
    const manifest = parsed.manifest as RecoveryManifest;
    const manifestSnapId = manifest.snapshotId ?? manifest.snapshot_id;
    if (manifestSnapId !== snapshotId) {
      failures.push({
        category: 'MANIFEST_MISMATCH',
        field: 'snapshotId',
        message: `Manifest snapshotId ("${manifestSnapId}") does not match bundle snapshotId ("${snapshotId}")`
      });
    }

    const manifestSchemaVer = manifest.sourceSchemaVersion ?? manifest.source_schema_version ?? manifest.schema_version;
    if (manifestSchemaVer !== schemaVersion) {
      failures.push({
        category: 'MANIFEST_MISMATCH',
        field: 'sourceSchemaVersion',
        message: `Manifest schemaVersion (${manifestSchemaVer}) does not match bundle schemaVersion (${schemaVersion})`
      });
    }

    // Validate manifest row counts and canonical digests against actual bundle tables
    const manifestRes = validateRecoveryManifest(manifest, parsed.tables, {
      expectedSnapshotId: snapshotId,
      expectedSchemaVersion: schemaVersion
    });

    if (!manifestRes.valid) {
      for (const mf of manifestRes.failures) {
        failures.push({
          category: mf.category as BundleFailureCategory,
          table: mf.table,
          message: `Manifest validation failure: ${mf.message}`,
          expected: mf.expected,
          actual: mf.actual
        });
      }
    }
  }

  // 15. Export Completeness Check (Step 26)
  if (parsed.provenance && typeof parsed.provenance === 'object') {
    const prov = parsed.provenance as ProvenanceMetadata;
    if (prov.exportStatus && prov.exportStatus !== 'COMPLETED') {
      failures.push({
        category: 'INCOMPLETE_EXPORT',
        field: 'exportStatus',
        message: `Recovery bundle snapshot export is marked as "${prov.exportStatus}"; incomplete or failed exports are strictly rejected`,
        expected: 'COMPLETED',
        actual: prov.exportStatus
      });
    }
  }

  // 16. Signature and Provenance Verification (Step 18)
  if (parsed.signature || options?.requireSignature || (options?.trustedKeys && parsed.signature)) {
    if (!parsed.signature) {
      failures.push({
        category: 'MISSING_SIGNATURE',
        message: 'Recovery bundle is missing required cryptographic signature envelope'
      });
    } else if (options?.trustedKeys) {
      const sigRes = verifyRecoveryBundleSignature(parsed, {
        trustedKeys: options.trustedKeys,
        expectedEnvironment: options.expectedEnvironment,
        requirePointInTimeConsistency: options.requirePointInTimeConsistency
      });
      if (!sigRes.valid) {
        for (const sf of sigRes.failures) {
          let category: BundleFailureCategory = 'SIGNATURE_INVALID';
          if (sf.category === 'UNKNOWN_KEY_ID') category = 'UNKNOWN_KEY_ID';
          else if (sf.category === 'UNSUPPORTED_ALGORITHM') category = 'UNSUPPORTED_ALGORITHM';
          else if (sf.category === 'MISSING_SIGNATURE') category = 'MISSING_SIGNATURE';
          else if (sf.category === 'MISSING_PROVENANCE') category = 'PROVENANCE_INVALID';
          else if (sf.category === 'CONSISTENCY_VIOLATION') category = 'PROVENANCE_INVALID';
          else if (sf.category === 'METADATA_MISMATCH') category = 'PROVENANCE_INVALID';
          else if (sf.category === 'UNSUPPORTED_VERSION') category = 'VERSION';
          else if (sf.category === 'INCOMPLETE_EXPORT') category = 'INCOMPLETE_EXPORT';

          failures.push({
            category,
            field: sf.field,
            message: sf.message,
            expected: sf.expected,
            actual: sf.actual
          });
        }
      }
    } else {
      // If signature is present but no trustedKeys provided, validate envelope structure
      if (typeof parsed.signature !== 'object' || Array.isArray(parsed.signature)) {
        failures.push({
          category: 'SIGNATURE_INVALID',
          message: 'Signature envelope must be an object'
        });
      } else {
        const algo = (parsed.signature.algorithm || '').toLowerCase();
        if (algo !== 'ed25519') {
          failures.push({
            category: 'UNSUPPORTED_ALGORITHM',
            field: 'algorithm',
            message: `Unsupported signature algorithm: "${parsed.signature.algorithm}". Only "ed25519" is allowed.`,
            expected: 'ed25519',
            actual: parsed.signature.algorithm
          });
        }
        if (!parsed.signature.keyId) {
          failures.push({
            category: 'UNKNOWN_KEY_ID',
            field: 'keyId',
            message: 'Signature envelope keyId is missing or empty'
          });
        }
        if (!parsed.signature.signature || !/^[0-9a-fA-F]{128}$/.test(String(parsed.signature.signature).trim())) {
          failures.push({
            category: 'SIGNATURE_INVALID',
            field: 'signature',
            message: 'Ed25519 signature must be exactly 128 hex characters (64 bytes)'
          });
        }
      }
    }
  }

  const valid = failures.length === 0;
  return {
    valid,
    bundle: valid ? (parsed as RecoveryBundle) : undefined,
    errors: failures.map(f => f.message),
    failures
  };
}

/**
 * Asserts that a recovery bundle is valid, throwing BundleValidationError on failure.
 */
export function assertValidRecoveryBundle(
  rawInput: string | Buffer | unknown,
  options?: ValidateBundleOptions
): RecoveryBundle {
  const result = validateRecoveryBundle(rawInput, options);
  if (!result.valid || !result.bundle) {
    throw new BundleValidationError(
      `Recovery bundle validation failed (${result.errors.length} errors):\n- ${result.errors.join('\n- ')}`,
      result.failures
    );
  }
  return result.bundle;
}
