/**
 * Txtli Disaster Recovery — Local Cold-Restore Data Parity Verifier
 * 
 * Provides deterministic canonical serialization, SHA-256 dataset digest verification,
 * and comprehensive relational divergence detection between source fixtures and
 * restored PostgreSQL (PGlite) tables.
 * 
 * Schema Authority:
 * - migrations/0001_initial.sql through 0008_add_sync_outbox.sql
 * - scripts/dr/init-postgres.ts
 * - scripts/dr/setup-read-only-verifier.candidate.sql
 * - worker/types.ts
 */

import { createHash } from 'crypto';
import {
  ConvertedPostgresPaste,
  ConvertedPostgresTombstone,
  ConvertedPostgresSystemState
} from './cold-restore-etl';
import { RestoreDatabaseClient, RestoreDataset } from './cold-restore-engine';

export interface FieldDifference {
  id: string;
  field: string;
  sourceValue: unknown;
  targetValue: unknown;
}

export interface TableParityResult {
  tableName: string;
  sourceCount: number;
  targetCount: number;
  missingInTarget: string[];
  unexpectedInTarget: string[];
  changedFields: FieldDifference[];
  sourceDigest: string;
  targetDigest: string;
  digestMatch: boolean;
}

export interface ViewAuditResult {
  viewName: string;
  columns: string[];
  isSecurityShielded: boolean;
  exposedForbiddenColumns: string[];
  rowCountMatchesPastes: boolean;
  hasPasswordEvaluationsClean: boolean;
  mismatchedPasswordRows: string[];
}

export interface ParityReport {
  success: boolean;
  tables: {
    pastes: TableParityResult;
    sync_tombstones: TableParityResult;
    system_state: TableParityResult;
  };
  viewAudit: ViewAuditResult;
  totalDifferences: number;
  durationMs: number;
}

/**
 * Pure, deterministic serialization of individual table field values.
 * 
 * Framing Rules (Injective & Delimiter-Safe):
 * - NULL:        'N;'
 * - Number:      'I:<decimal_string>;'
 * - String:      'S:<byte_length_utf8>:<raw_utf8_string>;'
 */
export function serializeCanonicalField(val: unknown, fieldName: string): string {
  if (val === null || val === undefined) {
    return 'N;';
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new Error(`Cannot serialize non-finite number in field "${fieldName}": ${val}`);
    }
    return `I:${val.toString(10)};`;
  }
  if (typeof val === 'string') {
    const byteLength = Buffer.byteLength(val, 'utf8');
    return `S:${byteLength}:${val};`;
  }
  throw new Error(`Unsupported type for canonical field serialization in "${fieldName}": ${typeof val}`);
}

/**
 * Unsigned raw octet comparator (memcmp) for deterministic client-side primary key sorting.
 */
export function compareOctetStrings(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Serializes a collection of converted paste records into a canonical byte stream.
 */
export function serializePastesTable(pastes: ConvertedPostgresPaste[]): string {
  // Sort rows strictly by raw unsigned octet ID order
  const sorted = [...pastes].sort((a, b) => compareOctetStrings(a.id, b.id));

  let out = `TABLE:pastes:COUNT:${sorted.length}\n`;
  for (const p of sorted) {
    out += 'R:9:';
    out += serializeCanonicalField(p.id, 'id');
    out += serializeCanonicalField(p.content, 'content');
    out += serializeCanonicalField(p.created_at, 'created_at');
    out += serializeCanonicalField(p.expires_at, 'expires_at');
    out += serializeCanonicalField(p.password_hash, 'password_hash');
    out += serializeCanonicalField(p.password_salt, 'password_salt');
    out += serializeCanonicalField(p.max_views, 'max_views');
    out += serializeCanonicalField(p.views_remaining, 'views_remaining');
    out += serializeCanonicalField(p.version, 'version');
    out += '\n';
  }
  out += 'END:pastes\n';
  return out;
}

/**
 * Serializes a collection of converted tombstone records into a canonical byte stream.
 */
export function serializeTombstonesTable(tombstones: ConvertedPostgresTombstone[]): string {
  // Sort rows strictly by raw unsigned octet ID order
  const sorted = [...tombstones].sort((a, b) => compareOctetStrings(a.id, b.id));

  let out = `TABLE:sync_tombstones:COUNT:${sorted.length}\n`;
  for (const t of sorted) {
    out += 'R:4:';
    out += serializeCanonicalField(t.id, 'id');
    out += serializeCanonicalField(t.deleted_at, 'deleted_at');
    out += serializeCanonicalField(t.epoch, 'epoch');
    out += serializeCanonicalField(t.version, 'version');
    out += '\n';
  }
  out += 'END:sync_tombstones\n';
  return out;
}

/**
 * Serializes a system_state record into a canonical byte stream.
 */
export function serializeSystemStateTable(states: ConvertedPostgresSystemState[]): string {
  // Sort rows by id (typically id = 1)
  const sorted = [...states].sort((a, b) => a.id - b.id);

  let out = `TABLE:system_state:COUNT:${sorted.length}\n`;
  for (const s of sorted) {
    out += 'R:5:';
    out += serializeCanonicalField(s.id, 'id');
    out += serializeCanonicalField(s.epoch, 'epoch');
    out += serializeCanonicalField(s.primary_db, 'primary_db');
    out += serializeCanonicalField(s.status, 'status');
    out += serializeCanonicalField(s.updated_at, 'updated_at');
    out += '\n';
  }
  out += 'END:system_state\n';
  return out;
}

/**
 * Computes the SHA-256 hexadecimal digest of a canonical serialization stream.
 */
export function computeCanonicalSha256(canonicalStream: string): string {
  return createHash('sha256').update(canonicalStream, 'utf8').digest('hex');
}

/**
 * Compares two paste entities field-by-field and records any discrepancies.
 */
function comparePasteFields(id: string, src: ConvertedPostgresPaste, tgt: ConvertedPostgresPaste): FieldDifference[] {
  const diffs: FieldDifference[] = [];
  const fields: (keyof ConvertedPostgresPaste)[] = [
    'content',
    'created_at',
    'expires_at',
    'password_hash',
    'password_salt',
    'max_views',
    'views_remaining',
    'version'
  ];

  for (const f of fields) {
    if (src[f] !== tgt[f]) {
      diffs.push({
        id,
        field: f,
        sourceValue: src[f],
        targetValue: tgt[f]
      });
    }
  }
  return diffs;
}

/**
 * Compares two tombstone entities field-by-field.
 */
function compareTombstoneFields(id: string, src: ConvertedPostgresTombstone, tgt: ConvertedPostgresTombstone): FieldDifference[] {
  const diffs: FieldDifference[] = [];
  const fields: (keyof ConvertedPostgresTombstone)[] = ['deleted_at', 'epoch', 'version'];

  for (const f of fields) {
    if (src[f] !== tgt[f]) {
      diffs.push({
        id,
        field: f,
        sourceValue: src[f],
        targetValue: tgt[f]
      });
    }
  }
  return diffs;
}

/**
 * Compares two system_state entities field-by-field.
 */
function compareSystemStateFields(id: string, src: ConvertedPostgresSystemState, tgt: ConvertedPostgresSystemState): FieldDifference[] {
  const diffs: FieldDifference[] = [];
  const fields: (keyof ConvertedPostgresSystemState)[] = ['epoch', 'primary_db', 'status', 'updated_at'];

  for (const f of fields) {
    if (src[f] !== tgt[f]) {
      diffs.push({
        id,
        field: f,
        sourceValue: src[f],
        targetValue: tgt[f]
      });
    }
  }
  return diffs;
}

/**
 * Audits the security and data projection properties of public.pastes_metadata_vw.
 */
async function auditMetadataView(
  db: RestoreDatabaseClient,
  targetPastesMap: Map<string, ConvertedPostgresPaste>
): Promise<ViewAuditResult> {
  // 1. Inspect view columns from information_schema
  const colRes = await db.query<{ column_name: string }>(`
    SELECT column_name 
    FROM information_schema.columns 
    WHERE table_schema = 'public' AND table_name = 'pastes_metadata_vw'
    ORDER BY ordinal_position ASC
  `);

  const columns = colRes.rows.map(r => r.column_name);
  const forbiddenColumns = ['content', 'password_hash', 'password_salt'];
  const exposedForbiddenColumns = columns.filter(c => forbiddenColumns.includes(c));
  const isSecurityShielded = exposedForbiddenColumns.length === 0;

  // 2. Query all view rows
  const viewRowsRes = await db.query<{
    id: string;
    version: number | string;
    views_remaining: number | string | null;
    expires_at: number | string | null;
    has_password: boolean;
  }>('SELECT id, version, views_remaining, expires_at, has_password FROM pastes_metadata_vw ORDER BY id ASC');

  const rowCountMatchesPastes = viewRowsRes.rows.length === targetPastesMap.size;
  const mismatchedPasswordRows: string[] = [];

  for (const vr of viewRowsRes.rows) {
    const paste = targetPastesMap.get(vr.id);
    if (!paste) continue;

    // In candidate SQL: (password_hash IS NOT NULL) AS has_password
    const expectedHasPassword = paste.password_hash !== null;
    const actualHasPassword = Boolean(vr.has_password);

    if (actualHasPassword !== expectedHasPassword) {
      mismatchedPasswordRows.push(vr.id);
    }
  }

  return {
    viewName: 'public.pastes_metadata_vw',
    columns,
    isSecurityShielded,
    exposedForbiddenColumns,
    rowCountMatchesPastes,
    hasPasswordEvaluationsClean: mismatchedPasswordRows.length === 0,
    mismatchedPasswordRows
  };
}

/**
 * Executes comprehensive data parity verification between the source fixture dataset
 * and the target PostgreSQL database.
 */
export async function verifyColdRestoreParity(
  db: RestoreDatabaseClient,
  source: RestoreDataset
): Promise<ParityReport> {
  const startTime = Date.now();

  // 1. Normalize source entities
  const sourcePastes: ConvertedPostgresPaste[] = source.pastes ?? [];
  const sourceTombstones: ConvertedPostgresTombstone[] = source.tombstones ?? [];
  const sourceStates: ConvertedPostgresSystemState[] = source.systemState ? [source.systemState] : [];

  // 2. Query target tables from PostgreSQL
  const tgtPastesRes = await db.query<{
    id: string;
    content: string;
    created_at: number | string;
    expires_at: number | string | null;
    password_hash: string | null;
    password_salt: string | null;
    max_views: number | string | null;
    views_remaining: number | string | null;
    version: number | string;
  }>('SELECT id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version FROM pastes');

  const targetPastes: ConvertedPostgresPaste[] = tgtPastesRes.rows.map(r => ({
    id: String(r.id),
    content: String(r.content),
    created_at: Number(r.created_at),
    expires_at: r.expires_at !== null ? Number(r.expires_at) : null,
    password_hash: r.password_hash !== null ? String(r.password_hash) : null,
    password_salt: r.password_salt !== null ? String(r.password_salt) : null,
    max_views: r.max_views !== null ? Number(r.max_views) : null,
    views_remaining: r.views_remaining !== null ? Number(r.views_remaining) : null,
    version: Number(r.version)
  }));

  const tgtTombRes = await db.query<{
    id: string;
    deleted_at: number | string;
    epoch: number | string | null;
    version: number | string;
  }>('SELECT id, deleted_at, epoch, version FROM sync_tombstones');

  const targetTombstones: ConvertedPostgresTombstone[] = tgtTombRes.rows.map(r => ({
    id: String(r.id),
    deleted_at: Number(r.deleted_at),
    epoch: r.epoch !== null ? Number(r.epoch) : null,
    version: Number(r.version)
  }));

  const tgtStateRes = await db.query<{
    id: number | string;
    epoch: number | string;
    primary_db: string;
    status: string;
    updated_at: number | string;
  }>('SELECT id, epoch, primary_db, status, updated_at FROM system_state');

  const targetStates: ConvertedPostgresSystemState[] = tgtStateRes.rows.map(r => ({
    id: 1,
    epoch: Number(r.epoch),
    primary_db: r.primary_db as 'POSTGRES' | 'D1',
    status: r.status as 'PRIMARY' | 'STANDBY' | 'READONLY',
    updated_at: Number(r.updated_at)
  }));

  // 3. Parity comparison for `pastes`
  const srcPasteMap = new Map<string, ConvertedPostgresPaste>(sourcePastes.map(p => [p.id, p]));
  const tgtPasteMap = new Map<string, ConvertedPostgresPaste>(targetPastes.map(p => [p.id, p]));

  const missingPastes = sourcePastes.filter(p => !tgtPasteMap.has(p.id)).map(p => p.id);
  const unexpectedPastes = targetPastes.filter(p => !srcPasteMap.has(p.id)).map(p => p.id);
  const changedPasteFields: FieldDifference[] = [];

  for (const src of sourcePastes) {
    const tgt = tgtPasteMap.get(src.id);
    if (tgt) {
      changedPasteFields.push(...comparePasteFields(src.id, src, tgt));
    }
  }

  const srcPasteDigest = computeCanonicalSha256(serializePastesTable(sourcePastes));
  const tgtPasteDigest = computeCanonicalSha256(serializePastesTable(targetPastes));

  const pastesResult: TableParityResult = {
    tableName: 'pastes',
    sourceCount: sourcePastes.length,
    targetCount: targetPastes.length,
    missingInTarget: missingPastes,
    unexpectedInTarget: unexpectedPastes,
    changedFields: changedPasteFields,
    sourceDigest: srcPasteDigest,
    targetDigest: tgtPasteDigest,
    digestMatch: srcPasteDigest === tgtPasteDigest
  };

  // 4. Parity comparison for `sync_tombstones`
  const srcTombMap = new Map<string, ConvertedPostgresTombstone>(sourceTombstones.map(t => [t.id, t]));
  const tgtTombMap = new Map<string, ConvertedPostgresTombstone>(targetTombstones.map(t => [t.id, t]));

  const missingTombs = sourceTombstones.filter(t => !tgtTombMap.has(t.id)).map(t => t.id);
  const unexpectedTombs = targetTombstones.filter(t => !srcTombMap.has(t.id)).map(t => t.id);
  const changedTombFields: FieldDifference[] = [];

  for (const src of sourceTombstones) {
    const tgt = tgtTombMap.get(src.id);
    if (tgt) {
      changedTombFields.push(...compareTombstoneFields(src.id, src, tgt));
    }
  }

  const srcTombDigest = computeCanonicalSha256(serializeTombstonesTable(sourceTombstones));
  const tgtTombDigest = computeCanonicalSha256(serializeTombstonesTable(targetTombstones));

  const tombstonesResult: TableParityResult = {
    tableName: 'sync_tombstones',
    sourceCount: sourceTombstones.length,
    targetCount: targetTombstones.length,
    missingInTarget: missingTombs,
    unexpectedInTarget: unexpectedTombs,
    changedFields: changedTombFields,
    sourceDigest: srcTombDigest,
    targetDigest: tgtTombDigest,
    digestMatch: srcTombDigest === tgtTombDigest
  };

  // 5. Parity comparison for `system_state`
  const srcStateMap = new Map<number, ConvertedPostgresSystemState>(sourceStates.map(s => [s.id, s]));
  const tgtStateMap = new Map<number, ConvertedPostgresSystemState>(targetStates.map(s => [s.id, s]));

  const missingStates = sourceStates.filter(s => !tgtStateMap.has(s.id)).map(s => String(s.id));
  const unexpectedStates = targetStates.filter(s => !srcStateMap.has(s.id)).map(s => String(s.id));
  const changedStateFields: FieldDifference[] = [];

  for (const src of sourceStates) {
    const tgt = tgtStateMap.get(src.id);
    if (tgt) {
      changedStateFields.push(...compareSystemStateFields(String(src.id), src, tgt));
    }
  }

  const srcStateDigest = computeCanonicalSha256(serializeSystemStateTable(sourceStates));
  const tgtStateDigest = computeCanonicalSha256(serializeSystemStateTable(targetStates));

  const systemStateResult: TableParityResult = {
    tableName: 'system_state',
    sourceCount: sourceStates.length,
    targetCount: targetStates.length,
    missingInTarget: missingStates,
    unexpectedInTarget: unexpectedStates,
    changedFields: changedStateFields,
    sourceDigest: srcStateDigest,
    targetDigest: tgtStateDigest,
    digestMatch: srcStateDigest === tgtStateDigest
  };

  // 6. View Security & Projection Audit
  const viewAudit = await auditMetadataView(db, tgtPasteMap);

  // 7. Calculate overall parity health
  const totalDifferences =
    missingPastes.length +
    unexpectedPastes.length +
    changedPasteFields.length +
    missingTombs.length +
    unexpectedTombs.length +
    changedTombFields.length +
    missingStates.length +
    unexpectedStates.length +
    changedStateFields.length;

  const allDigestsMatch =
    pastesResult.digestMatch &&
    tombstonesResult.digestMatch &&
    systemStateResult.digestMatch;

  const viewPassed =
    viewAudit.isSecurityShielded &&
    viewAudit.rowCountMatchesPastes &&
    viewAudit.hasPasswordEvaluationsClean;

  const durationMs = Date.now() - startTime;

  return {
    success: totalDifferences === 0 && allDigestsMatch && viewPassed,
    tables: {
      pastes: pastesResult,
      sync_tombstones: tombstonesResult,
      system_state: systemStateResult
    },
    viewAudit,
    totalDifferences,
    durationMs
  };
}
