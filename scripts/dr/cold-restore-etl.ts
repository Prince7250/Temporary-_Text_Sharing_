/**
 * Txtli Disaster Recovery — Cold-Restore ETL Translation Engine
 * 
 * Provides pure, deterministic conversion functions mapping Cloudflare D1
 * SQLite entities to Supabase / PostgreSQL target schemas.
 * 
 * Schema Authority:
 * - migrations/0001_initial.sql through 0008_add_sync_outbox.sql
 * - scripts/dr/init-postgres.ts
 * - scripts/dr/setup-read-only-verifier.candidate.sql
 * - worker/types.ts
 */

export class EtlValidationError extends Error {
  constructor(message: string, public readonly field?: string, public readonly value?: unknown) {
    super(message);
    this.name = 'EtlValidationError';
  }
}

export interface RawSqlitePaste {
  id?: unknown;
  content?: unknown;
  created_at?: unknown;
  expires_at?: unknown;
  password_hash?: unknown;
  password_salt?: unknown;
  max_views?: unknown;
  views_remaining?: unknown;
  version?: unknown;
  [key: string]: unknown;
}

export interface ConvertedPostgresPaste {
  id: string;
  content: string;
  created_at: number;
  expires_at: number | null;
  password_hash: string | null;
  password_salt: string | null;
  max_views: number | null;
  views_remaining: number | null;
  version: number;
}

export interface RawSqliteTombstone {
  id?: unknown;
  deleted_at?: unknown;
  epoch?: unknown;
  version?: unknown;
  [key: string]: unknown;
}

export interface ConvertedPostgresTombstone {
  id: string;
  deleted_at: number;
  epoch: number | null;
  version: number;
}

export interface RawSqliteSystemState {
  id?: unknown;
  epoch?: unknown;
  primary_db?: unknown;
  status?: unknown;
  updated_at?: unknown;
  [key: string]: unknown;
}

export interface ConvertedPostgresSystemState {
  id: 1;
  epoch: number;
  primary_db: 'POSTGRES' | 'D1';
  status: 'PRIMARY' | 'STANDBY' | 'READONLY';
  updated_at: number;
}

export interface ParameterizedInsert {
  text: string;
  values: unknown[];
}

/**
 * Table recovery filter.
 * 
 * In accordance with Phase 5L.103 architectural boundaries, `sync_outbox` is explicitly
 * excluded from the cold-restore dataset until its operational recovery role is established.
 */
export const RESTORABLE_TABLES = ['pastes', 'sync_tombstones', 'system_state'] as const;
export type RestorableTableName = typeof RESTORABLE_TABLES[number];

export function isRestorableTable(tableName: string): tableName is RestorableTableName {
  return (RESTORABLE_TABLES as readonly string[]).includes(tableName);
}

export function assertRestorableTable(tableName: string): void {
  if (!isRestorableTable(tableName)) {
    throw new EtlValidationError(
      `Table "${tableName}" is not authorized for cold-restore. sync_outbox is excluded from restoration. Authorized tables: ${RESTORABLE_TABLES.join(', ')}`,
      'table',
      tableName
    );
  }
}

function parseStrictInteger(val: unknown, fieldName: string, min?: number): number {
  if (typeof val === 'boolean') {
    throw new EtlValidationError(`${fieldName} must be an integer, got boolean (${val})`, fieldName, val);
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || !Number.isInteger(val)) {
      throw new EtlValidationError(`${fieldName} must be a valid integer, got ${val}`, fieldName, val);
    }
    if (min !== undefined && val < min) {
      throw new EtlValidationError(`${fieldName} must be >= ${min}, got ${val}`, fieldName, val);
    }
    return val;
  }
  if (typeof val === 'string' && /^-?\d+$/.test(val.trim())) {
    const parsed = Number(val.trim());
    if (Number.isSafeInteger(parsed)) {
      if (min !== undefined && parsed < min) {
        throw new EtlValidationError(`${fieldName} must be >= ${min}, got ${parsed}`, fieldName, val);
      }
      return parsed;
    }
  }
  throw new EtlValidationError(`${fieldName} must be an integer, got ${typeof val} (${String(val)})`, fieldName, val);
}

function parseNullableInteger(val: unknown, fieldName: string, min?: number): number | null {
  if (val === null || val === undefined) return null;
  return parseStrictInteger(val, fieldName, min);
}

function parseNonEmptyString(val: unknown, fieldName: string): string {
  if (typeof val !== 'string' || val.length === 0) {
    throw new EtlValidationError(`${fieldName} must be a non-empty string, got ${typeof val} (${String(val)})`, fieldName, val);
  }
  return val;
}

function parseContentString(val: unknown, fieldName: string): string {
  if (typeof val !== 'string') {
    throw new EtlValidationError(`${fieldName} must be a string, got ${typeof val} (${String(val)})`, fieldName, val);
  }
  // Empty string is preserved
  return val;
}

function parseNullableString(val: unknown, fieldName: string): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'string') {
    throw new EtlValidationError(`${fieldName} must be a string or null, got ${typeof val} (${String(val)})`, fieldName, val);
  }
  // Empty string "" is preserved as ""
  return val;
}

/**
 * Deterministically converts a raw SQLite `pastes` record to a verified PostgreSQL paste entity.
 */
export function convertPasteRow(raw: RawSqlitePaste): ConvertedPostgresPaste {
  if (!raw || typeof raw !== 'object') {
    throw new EtlValidationError('Raw paste record must be an object', 'paste', raw);
  }

  const id = parseNonEmptyString(raw.id, 'pastes.id');
  const content = parseContentString(raw.content, 'pastes.content');
  const created_at = parseStrictInteger(raw.created_at, 'pastes.created_at', 0);
  const expires_at = parseNullableInteger(raw.expires_at, 'pastes.expires_at', 0);
  const password_hash = parseNullableString(raw.password_hash, 'pastes.password_hash');
  const password_salt = parseNullableString(raw.password_salt, 'pastes.password_salt');
  const max_views = parseNullableInteger(raw.max_views, 'pastes.max_views', 1);
  const views_remaining = parseNullableInteger(raw.views_remaining, 'pastes.views_remaining', 0);

  // version defaults to 1 per migration 0008: ALTER TABLE pastes ADD COLUMN version INTEGER DEFAULT 1
  let version = 1;
  if (raw.version !== undefined && raw.version !== null) {
    version = parseStrictInteger(raw.version, 'pastes.version', 1);
  }

  return {
    id,
    content,
    created_at,
    expires_at,
    password_hash,
    password_salt,
    max_views,
    views_remaining,
    version
  };
}

/**
 * Deterministically converts a raw SQLite `sync_tombstones` record to a verified PostgreSQL tombstone entity.
 */
export function convertTombstoneRow(raw: RawSqliteTombstone): ConvertedPostgresTombstone {
  if (!raw || typeof raw !== 'object') {
    throw new EtlValidationError('Raw tombstone record must be an object', 'tombstone', raw);
  }

  const id = parseNonEmptyString(raw.id, 'sync_tombstones.id');
  const deleted_at = parseStrictInteger(raw.deleted_at, 'sync_tombstones.deleted_at', 0);
  const epoch = parseNullableInteger(raw.epoch, 'sync_tombstones.epoch', 1);

  // version defaults to 1 per migration 0008: ALTER TABLE sync_tombstones ADD COLUMN version INTEGER DEFAULT 1
  let version = 1;
  if (raw.version !== undefined && raw.version !== null) {
    version = parseStrictInteger(raw.version, 'sync_tombstones.version', 1);
  }

  return {
    id,
    deleted_at,
    epoch,
    version
  };
}

/**
 * Deterministically converts a raw SQLite `system_state` record to a verified PostgreSQL system state entity.
 */
export function convertSystemStateRow(raw: RawSqliteSystemState): ConvertedPostgresSystemState {
  if (!raw || typeof raw !== 'object') {
    throw new EtlValidationError('Raw system_state record must be an object', 'system_state', raw);
  }

  const id = parseStrictInteger(raw.id, 'system_state.id');
  if (id !== 1) {
    throw new EtlValidationError(`system_state.id must be 1 per check constraint, got ${id}`, 'system_state.id', id);
  }

  const epoch = parseStrictInteger(raw.epoch, 'system_state.epoch', 1);

  if (raw.primary_db !== 'POSTGRES' && raw.primary_db !== 'D1') {
    throw new EtlValidationError(`system_state.primary_db must be 'POSTGRES' or 'D1', got: ${raw.primary_db}`, 'system_state.primary_db', raw.primary_db);
  }
  const primary_db = raw.primary_db;

  if (raw.status !== 'PRIMARY' && raw.status !== 'STANDBY' && raw.status !== 'READONLY') {
    throw new EtlValidationError(`system_state.status must be 'PRIMARY', 'STANDBY', or 'READONLY', got: ${raw.status}`, 'system_state.status', raw.status);
  }
  const status = raw.status;

  const updated_at = parseStrictInteger(raw.updated_at, 'system_state.updated_at', 0);

  return {
    id: 1,
    epoch,
    primary_db,
    status,
    updated_at
  };
}

/**
 * Generates a parameterized SQL query object for inserting a converted paste.
 */
export function buildPasteInsert(row: ConvertedPostgresPaste): ParameterizedInsert {
  return {
    text: `INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    values: [
      row.id,
      row.content,
      row.created_at,
      row.expires_at,
      row.password_hash,
      row.password_salt,
      row.max_views,
      row.views_remaining,
      row.version
    ]
  };
}

/**
 * Generates a parameterized SQL query object for inserting a converted tombstone.
 */
export function buildTombstoneInsert(row: ConvertedPostgresTombstone): ParameterizedInsert {
  return {
    text: `INSERT INTO sync_tombstones (id, deleted_at, epoch, version) VALUES ($1, $2, $3, $4)`,
    values: [
      row.id,
      row.deleted_at,
      row.epoch,
      row.version
    ]
  };
}

/**
 * Generates a parameterized SQL query object for inserting a converted system_state record.
 */
export function buildSystemStateInsert(row: ConvertedPostgresSystemState): ParameterizedInsert {
  return {
    text: `INSERT INTO system_state (id, epoch, primary_db, status, updated_at) VALUES ($1, $2, $3, $4, $5)`,
    values: [
      row.id,
      row.epoch,
      row.primary_db,
      row.status,
      row.updated_at
    ]
  };
}

/**
 * Batch conversion helper for pastes.
 */
export function convertPasteDataset(rows: unknown[]): ConvertedPostgresPaste[] {
  if (!Array.isArray(rows)) {
    throw new EtlValidationError('convertPasteDataset requires an array of rows', 'rows', rows);
  }
  return rows.map((r, i) => {
    try {
      return convertPasteRow(r as RawSqlitePaste);
    } catch (err: any) {
      throw new EtlValidationError(`Error converting paste at index ${i}: ${err.message}`, `pastes[${i}]`, r);
    }
  });
}

/**
 * Batch conversion helper for tombstones.
 */
export function convertTombstoneDataset(rows: unknown[]): ConvertedPostgresTombstone[] {
  if (!Array.isArray(rows)) {
    throw new EtlValidationError('convertTombstoneDataset requires an array of rows', 'rows', rows);
  }
  return rows.map((r, i) => {
    try {
      return convertTombstoneRow(r as RawSqliteTombstone);
    } catch (err: any) {
      throw new EtlValidationError(`Error converting tombstone at index ${i}: ${err.message}`, `sync_tombstones[${i}]`, r);
    }
  });
}

/**
 * Batch conversion helper for system_state.
 */
export function convertSystemStateDataset(rows: unknown[]): ConvertedPostgresSystemState[] {
  if (!Array.isArray(rows)) {
    throw new EtlValidationError('convertSystemStateDataset requires an array of rows', 'rows', rows);
  }
  return rows.map((r, i) => {
    try {
      return convertSystemStateRow(r as RawSqliteSystemState);
    } catch (err: any) {
      throw new EtlValidationError(`Error converting system_state at index ${i}: ${err.message}`, `system_state[${i}]`, r);
    }
  });
}
