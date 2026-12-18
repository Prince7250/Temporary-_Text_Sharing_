/** Offline SQLite outbox cleanup. Never import this in a Worker.
 * The JSON artifact is an operator attestation, not independent proof of the
 * owner's identity. A separately documented human approval plus this Windows
 * account's private ACLs form the local trust boundary. No cryptographic trust
 * anchor is configured here.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { MAX_CLEANUP_BATCH_LIMIT } from './outbox-cleanup';

// Fixed from migrations/0008_add_sync_outbox.sql. These values are never
// calculated from the database being inspected.
const TABLE_SQL = `CREATE TABLE sync_outbox (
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
)`;
const INDEX_SQL = 'CREATE INDEX idx_sync_outbox_status_created ON sync_outbox(status, created_at)';
const COLUMNS = [
  ['sequence_id', 'INTEGER', 0, null, 1],
  ['operation', 'TEXT', 1, null, 0],
  ['paste_id', 'TEXT', 1, null, 0],
  ['payload', 'TEXT', 0, null, 0],
  ['epoch', 'INTEGER', 1, null, 0],
  ['version', 'INTEGER', 1, null, 0],
  ['created_at', 'INTEGER', 1, null, 0],
  ['status', 'TEXT', 0, "'PENDING'", 0],
  ['locked_at', 'INTEGER', 0, null, 0],
  ['retry_count', 'INTEGER', 0, '0', 0],
] as const;
const canonicalSql = (sql: string) => sql.trim().replace(/;$/, '').replace(/\s+/g, ' ');
export const OUTBOX_SCHEMA_FINGERPRINT = createHash('sha256')
  .update(JSON.stringify({ table: canonicalSql(TABLE_SQL), index: canonicalSql(INDEX_SQL), columns: COLUMNS }))
  .digest('hex');

export class CleanupSafetyError extends Error {
  constructor(public readonly code: string) {
    super(code); // No raw SQLite, filesystem, or credential details in errors.
    this.name = 'CleanupSafetyError';
  }
}

export interface OwnerApproval {
  kind: 'LOCAL_OPERATOR_ATTESTED_APPROVAL';
  approvalId: string;
  operation: 'DELETE_DONE_OUTBOX';
  scope: 'ONE_OFFLINE_LOCAL_COPY';
  replayPolicy: 'ONE_TIME_DESTRUCTIVE';
  expiresAt: string;
  approvedDatabasePath: string;
  privateDirectoryPath: string;
  journalDirectoryPath: string;
  cutoffTimestamp: number;
  batchLimit: number;
  maxTotalRows: number;
  maxTotalBatches: number;
}
export interface ReconciliationApproval {
  kind: 'LOCAL_OPERATOR_ATTESTED_RECONCILIATION';
  approvalId: string;
  originalRunId: string;
  originalApprovalId: string;
  operation: 'READ_ONLY_RECONCILE';
  scope: 'EXACT_RUN_IDS_ONLY';
  replayPolicy: 'ONE_TIME';
  issuedAt: string;
  expiresAt: string;
  approvedDatabasePath: string;
  privateDirectoryPath: string;
  journalDirectoryPath: string;
}
export interface ExecutionChoice { dryRun: boolean; requestedBatchLimit?: number; requestedMaxBatches?: number }
export type Phase = 'PREPARED' | 'DELETE_STARTED' | 'DELETE_RETURNED' |
  'COMMIT_STARTED' | 'COMMIT_CONFIRMED' | 'ROLLBACK_CONFIRMED';
export type Outcome = 'COMMITTED' | 'NO_ELIGIBLE_ROWS' | 'ROLLED_BACK' | 'UNKNOWN' | 'DRY_RUN' | 'REJECTED';
export interface BatchResult {
  runId: string | null;
  approvalId: string;
  journalPath: string | null;
  outcome: Outcome;
  candidateIds: number[];
  deletedCount: number | null;
  deletedIds: number[] | null;
  schemaFingerprint: string;
  errorCode?: string;
  failureStage?: string;
}
interface Journal {
  append(phase: Phase, candidates: number[], deleted?: number[], outcome?: Outcome): void;
}
interface FileIdentity { dev: string; ino: string; nlink: string; size: string; mtimeNs: string }

function assert(condition: unknown, code: string): asserts condition {
  if (!condition) throw new CleanupSafetyError(code);
}
function isSafeId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}
function validateLimits(approval: OwnerApproval): void {
  assert(Number.isSafeInteger(approval.cutoffTimestamp) && approval.cutoffTimestamp > 0, 'INVALID_CUTOFF');
  assert(Number.isSafeInteger(approval.batchLimit) && approval.batchLimit >= 1 && approval.batchLimit <= MAX_CLEANUP_BATCH_LIMIT, 'INVALID_BATCH_LIMIT');
  assert(Number.isSafeInteger(approval.maxTotalRows) && approval.maxTotalRows >= 1 && approval.maxTotalRows <= 100000, 'INVALID_TOTAL_ROWS');
  assert(Number.isSafeInteger(approval.maxTotalBatches) && approval.maxTotalBatches >= 1 && approval.maxTotalBatches <= 100, 'INVALID_TOTAL_BATCHES');
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
function validExpiry(value: unknown, nowMs: number): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString() === value && Date.parse(value) > nowMs;
}
function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}
export function parseOwnerApproval(value: unknown): OwnerApproval {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), 'INVALID_APPROVAL');
  const obj = value as Record<string, unknown>;
  const required = ['kind', 'approvalId', 'operation', 'scope', 'replayPolicy', 'expiresAt', 'approvedDatabasePath', 'privateDirectoryPath', 'journalDirectoryPath', 'cutoffTimestamp', 'batchLimit', 'maxTotalRows', 'maxTotalBatches'];
  assert(Object.keys(obj).sort().join('|') === required.sort().join('|'), 'INVALID_APPROVAL_FIELDS');
  assert(obj.kind === 'LOCAL_OPERATOR_ATTESTED_APPROVAL', 'INVALID_APPROVAL_KIND');
  assert(validId(obj.approvalId), 'INVALID_APPROVAL_ID');
  assert(obj.operation === 'DELETE_DONE_OUTBOX' && obj.scope === 'ONE_OFFLINE_LOCAL_COPY' &&
    obj.replayPolicy === 'ONE_TIME_DESTRUCTIVE', 'UNSUPPORTED_APPROVAL_SCOPE');
  assert(validExpiry(obj.expiresAt, Date.now()), 'EXPIRED_APPROVAL');
  assert(typeof obj.approvedDatabasePath === 'string' && typeof obj.privateDirectoryPath === 'string' &&
    typeof obj.journalDirectoryPath === 'string', 'INVALID_APPROVAL_PATH');
  absoluteLocalPath(obj.approvedDatabasePath);
  absoluteLocalPath(obj.privateDirectoryPath);
  absoluteLocalPath(obj.journalDirectoryPath);
  const approval = obj as unknown as OwnerApproval;
  validateLimits(approval);
  return approval;
}
export function parseReconciliationApproval(value: unknown): ReconciliationApproval {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), 'INVALID_RECONCILIATION_APPROVAL');
  const obj = value as Record<string, unknown>;
  const required = ['kind', 'approvalId', 'originalRunId', 'originalApprovalId', 'operation', 'scope', 'replayPolicy', 'issuedAt', 'expiresAt', 'approvedDatabasePath', 'privateDirectoryPath', 'journalDirectoryPath'];
  assert(Object.keys(obj).sort().join('|') === required.sort().join('|'), 'INVALID_RECONCILIATION_FIELDS');
  assert(obj.kind === 'LOCAL_OPERATOR_ATTESTED_RECONCILIATION' && obj.operation === 'READ_ONLY_RECONCILE' &&
    obj.scope === 'EXACT_RUN_IDS_ONLY' && obj.replayPolicy === 'ONE_TIME', 'UNSUPPORTED_RECONCILIATION_SCOPE');
  assert(validId(obj.approvalId) && validId(obj.originalRunId) && validId(obj.originalApprovalId) &&
    obj.approvalId !== obj.originalApprovalId, 'INVALID_RECONCILIATION_ID');
  assert(validExpiry(obj.expiresAt, Date.now()), 'EXPIRED_RECONCILIATION_APPROVAL');
  assert(validTimestamp(obj.issuedAt) && Date.parse(obj.issuedAt) <= Date.now() &&
    Date.parse(obj.issuedAt) < Date.parse(obj.expiresAt as string), 'INVALID_RECONCILIATION_ISSUANCE');
  for (const field of ['approvedDatabasePath', 'privateDirectoryPath', 'journalDirectoryPath']) {
    assert(typeof obj[field] === 'string', 'INVALID_RECONCILIATION_PATH');
    absoluteLocalPath(obj[field]);
  }
  return obj as unknown as ReconciliationApproval;
}
function validateChoice(choice: unknown, approval: OwnerApproval): ExecutionChoice {
  assert(choice !== null && typeof choice === 'object' && !Array.isArray(choice), 'EXECUTION_CHOICE_REQUIRED');
  const x = choice as Record<string, unknown>;
  assert(Object.keys(x).every(k => ['dryRun', 'requestedBatchLimit', 'requestedMaxBatches'].includes(k)) &&
    typeof x.dryRun === 'boolean', 'EXECUTION_CHOICE_REQUIRED');
  if (x.requestedBatchLimit !== undefined) assert(Number.isSafeInteger(x.requestedBatchLimit) &&
    (x.requestedBatchLimit as number) >= 1 && (x.requestedBatchLimit as number) <= approval.batchLimit, 'CALLER_BATCH_LIMIT_EXCEEDED');
  if (x.requestedMaxBatches !== undefined) assert(Number.isSafeInteger(x.requestedMaxBatches) &&
    (x.requestedMaxBatches as number) >= 1 && (x.requestedMaxBatches as number) <= approval.maxTotalBatches, 'CALLER_TOTAL_BATCHES_EXCEEDED');
  return x as unknown as ExecutionChoice;
}

function rows<T = Record<string, unknown>>(db: DatabaseSync, sql: string): T[] {
  return db.prepare(sql).all() as T[];
}
export function assertExactOutboxSchema(db: DatabaseSync): string {
  // Query temp first: SQLite may create the temp schema on first reference.
  const temp = rows<{ name: string }>(db, "SELECT name FROM temp.sqlite_schema WHERE name='sync_outbox'");
  assert(temp.length === 0, 'TEMP_OUTBOX_SHADOW');
  const databases = rows<{ name: string }>(db, 'PRAGMA database_list');
  assert(databases.length >= 1 && databases.every(r => r.name === 'main' || r.name === 'temp') && databases.some(r => r.name === 'main'), 'ATTACHED_DATABASE');
  const tables = rows<{ name: string; type: string; ncol: number; wr: number; strict: number }>(db, "PRAGMA main.table_list('sync_outbox')");
  assert(tables.length === 1 && tables[0].name === 'sync_outbox' && tables[0].type === 'table' && tables[0].ncol === 10 && tables[0].wr === 0 && tables[0].strict === 0, 'OUTBOX_TABLE_MISMATCH');
  const cols = rows<{ cid: number; name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number }>(db, "PRAGMA main.table_xinfo('sync_outbox')");
  assert(cols.length === COLUMNS.length && cols.every((c, i) => c.cid === i && c.hidden === 0 &&
    c.name === COLUMNS[i][0] && c.type === COLUMNS[i][1] && c.notnull === COLUMNS[i][2] &&
    c.dflt_value === COLUMNS[i][3] && c.pk === COLUMNS[i][4]), 'OUTBOX_COLUMNS_MISMATCH');
  const indexes = rows<{ name: string; unique: number; origin: string; partial: number }>(db, "PRAGMA main.index_list('sync_outbox')");
  assert(indexes.length === 1 && indexes[0].name === 'idx_sync_outbox_status_created' &&
    indexes[0].unique === 0 && indexes[0].origin === 'c' && indexes[0].partial === 0, 'OUTBOX_INDEX_MISMATCH');
  const indexCols = rows<{ cid: number; name: string | null; key: number; seqno: number }>(db, "PRAGMA main.index_xinfo('idx_sync_outbox_status_created')").filter(r => r.key === 1);
  assert(indexCols.length === 2 && indexCols[0].seqno === 0 && indexCols[0].name === 'status' && indexCols[0].cid === 7 &&
    indexCols[1].seqno === 1 && indexCols[1].name === 'created_at' && indexCols[1].cid === 6, 'OUTBOX_INDEX_COLUMNS_MISMATCH');
  assert(rows(db, "PRAGMA main.foreign_key_list('sync_outbox')").length === 0, 'OUTBOX_FOREIGN_KEY');
  const definitions = rows<{ type: string; name: string; tbl_name: string; sql: string | null }>(db,
    "SELECT type,name,tbl_name,sql FROM main.sqlite_schema WHERE tbl_name='sync_outbox' OR name='idx_sync_outbox_status_created'");
  assert(definitions.length === 2, 'OUTBOX_EXTRA_SCHEMA');
  const table = definitions.find(r => r.type === 'table' && r.name === 'sync_outbox' && r.tbl_name === 'sync_outbox');
  const index = definitions.find(r => r.type === 'index' && r.name === 'idx_sync_outbox_status_created' && r.tbl_name === 'sync_outbox');
  assert(table?.sql !== null && table?.sql !== undefined && canonicalSql(table.sql) === canonicalSql(TABLE_SQL), 'OUTBOX_TABLE_DDL_MISMATCH');
  assert(index?.sql !== null && index?.sql !== undefined && canonicalSql(index.sql) === canonicalSql(INDEX_SQL), 'OUTBOX_INDEX_DDL_MISMATCH');
  return OUTBOX_SCHEMA_FINGERPRINT;
}

function safeErrorCode(err: unknown): string {
  return err instanceof CleanupSafetyError ? err.code : 'LOCAL_OPERATION_FAILED';
}

interface RunContext { runId: string; approvalId: string; journalPath: string | null }
function runBatch(db: DatabaseSync, approval: OwnerApproval, journal: Journal | null, dryRun: boolean, context: RunContext): BatchResult {
  const empty = (outcome: Outcome, code?: string): BatchResult => ({
    ...context,
    outcome, candidateIds: [], deletedCount: outcome === 'UNKNOWN' ? null : 0,
    deletedIds: outcome === 'UNKNOWN' ? null : [], schemaFingerprint: OUTBOX_SCHEMA_FINGERPRINT,
    ...(code ? { errorCode: code } : {}),
  });
  let began = false;
  let commitStarted = false;
  let commitSucceeded = false;
  let candidates: number[] = [];
  let stage = 'BEGIN';
  try {
    db.exec(dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
    began = true;
    stage = 'SCHEMA_PREFLIGHT';
    assertExactOutboxSchema(db);
    stage = 'CANDIDATE_SELECTION';
    candidates = (db.prepare("SELECT sequence_id FROM main.sync_outbox WHERE status='DONE' AND created_at < ? ORDER BY sequence_id ASC LIMIT ?")
      .all(approval.cutoffTimestamp, approval.batchLimit) as { sequence_id: number }[]).map(r => r.sequence_id);
    assert(candidates.length <= approval.batchLimit && candidates.every(isSafeId) &&
      candidates.every((id, i) => i === 0 || candidates[i - 1] < id), 'INVALID_CANDIDATE_IDS');
    if (dryRun) {
      stage = 'DRY_RUN_ROLLBACK';
      db.exec('ROLLBACK'); began = false;
      return { ...context, outcome: 'DRY_RUN', candidateIds: candidates, deletedCount: 0, deletedIds: [], schemaFingerprint: OUTBOX_SCHEMA_FINGERPRINT };
    }
    assert(journal !== null, 'JOURNAL_REQUIRED');
    stage = 'JOURNAL_PREPARED';
    journal.append('PREPARED', candidates);
    if (candidates.length === 0) {
      stage = 'JOURNAL_COMMIT_STARTED';
      journal.append('COMMIT_STARTED', candidates); commitStarted = true;
      stage = 'COMMIT';
      db.exec('COMMIT'); began = false; commitSucceeded = true;
      stage = 'JOURNAL_COMMIT_CONFIRMED';
      journal.append('COMMIT_CONFIRMED', candidates, [], 'NO_ELIGIBLE_ROWS');
      return empty('NO_ELIGIBLE_ROWS');
    }
    stage = 'JOURNAL_DELETE_STARTED';
    journal.append('DELETE_STARTED', candidates);
    const placeholders = candidates.map(() => '?').join(',');
    stage = 'DELETE_RETURNING';
    const deleted = (db.prepare(`DELETE FROM main.sync_outbox WHERE sequence_id IN (${placeholders}) AND status='DONE' AND created_at < ? RETURNING sequence_id`)
      .all(...candidates, approval.cutoffTimestamp) as { sequence_id: number }[]).map(r => r.sequence_id).sort((a, b) => a - b);
    assert(deleted.length === candidates.length && deleted.every((id, i) => isSafeId(id) && id === candidates[i]), 'RETURNING_CANDIDATE_MISMATCH');
    stage = 'JOURNAL_DELETE_RETURNED';
    journal.append('DELETE_RETURNED', candidates, deleted);
    stage = 'JOURNAL_COMMIT_STARTED';
    journal.append('COMMIT_STARTED', candidates, deleted); commitStarted = true;
    stage = 'COMMIT';
    db.exec('COMMIT'); began = false; commitSucceeded = true;
    stage = 'JOURNAL_COMMIT_CONFIRMED';
    journal.append('COMMIT_CONFIRMED', candidates, deleted, 'COMMITTED');
    return { ...context, outcome: 'COMMITTED', candidateIds: candidates, deletedCount: deleted.length, deletedIds: deleted, schemaFingerprint: OUTBOX_SCHEMA_FINGERPRINT };
  } catch (err) {
    const code = safeErrorCode(err);
    let rolledBack = false;
    if (began) {
      try { db.exec('ROLLBACK'); rolledBack = true; } catch { /* Preserve original failure category. */ }
    }
    if (!began && !commitStarted && !commitSucceeded) {
      return { ...empty('ROLLED_BACK', code), candidateIds: candidates, failureStage: stage };
    }
    if (rolledBack && !commitStarted) {
      try { journal?.append('ROLLBACK_CONFIRMED', candidates, [], 'ROLLED_BACK'); }
      catch { return { ...empty('ROLLED_BACK', 'JOURNAL_CONFIRMATION_FAILED'), candidateIds: candidates, failureStage: stage }; }
      return { ...empty('ROLLED_BACK', code), candidateIds: candidates, failureStage: stage };
    }
    // A COMMIT exception or missing durable confirmation is never retried.
    return { ...empty('UNKNOWN', commitSucceeded ? 'JOURNAL_CONFIRMATION_FAILED' : code), candidateIds: candidates, failureStage: stage };
  }
}

/** Test seam: it cannot accept file-backed handles. It never creates an approval record. */
export function runSyntheticBatchForTest(db: DatabaseSync, options: { cutoffTimestamp: number; batchLimit: number; dryRun?: boolean }, journal?: Journal): BatchResult {
  assert(db instanceof DatabaseSync && DatabaseSync.prototype.location.call(db, 'main') === null, 'SYNTHETIC_MEMORY_ONLY');
  validateLimits({ ...options, maxTotalRows: options.batchLimit, maxTotalBatches: 1 } as OwnerApproval);
  return runBatch(db, options as OwnerApproval, journal ?? null, options.dryRun === true,
    { runId: randomUUID(), approvalId: 'synthetic-only', journalPath: journal ? 'memory:mock-journal' : null });
}

function boundedBatches(run: (limit: number, batchIndex: number) => BatchResult, batchLimit: number,
  maxBatches: number, maxTotalRows: number, approvalId: string): { results: BatchResult[]; confirmedDeleted: number; exhausted: boolean; limitReached: boolean } {
  assert(Number.isSafeInteger(maxBatches) && maxBatches >= 1 && maxBatches <= 100, 'INVALID_MAX_BATCHES');
  assert(Number.isSafeInteger(maxTotalRows) && maxTotalRows >= 1, 'INVALID_TOTAL_ROWS');
  const results: BatchResult[] = [];
  let confirmedDeleted = 0;
  let exhausted = false;
  for (let i = 0; i < maxBatches; i++) {
    const remaining = maxTotalRows - confirmedDeleted;
    if (remaining <= 0) break;
    const limit = Math.min(batchLimit, remaining);
    let result: BatchResult;
    try { result = run(limit, i); }
    catch (err) {
      results.push({ runId: null, approvalId, journalPath: null, outcome: 'REJECTED', candidateIds: [],
        deletedCount: 0, deletedIds: [], schemaFingerprint: OUTBOX_SCHEMA_FINGERPRINT,
        errorCode: safeErrorCode(err), failureStage: 'BATCH_PREPARATION' });
      break;
    }
    results.push(result);
    if (result.outcome !== 'COMMITTED' && result.outcome !== 'NO_ELIGIBLE_ROWS') break;
    confirmedDeleted += result.deletedCount ?? 0;
    if (result.outcome === 'NO_ELIGIBLE_ROWS' || result.deletedCount === 0 || result.candidateIds.length < limit) {
      exhausted = result.outcome === 'NO_ELIGIBLE_ROWS' ||
        (result.candidateIds.length < limit && result.deletedCount === result.candidateIds.length);
      break;
    }
  }
  return { results, confirmedDeleted, exhausted, limitReached: confirmedDeleted >= maxTotalRows || results.length >= maxBatches };
}
/** Synthetic multi-batch seam; never accepts a file-backed handle. */
export function runSyntheticBatchesForTest(db: DatabaseSync, options: { cutoffTimestamp: number; batchLimit: number },
  journalFactory: () => Journal, maxBatches: number): { results: BatchResult[]; confirmedDeleted: number; exhausted: boolean; limitReached: boolean } {
  assert(db instanceof DatabaseSync && DatabaseSync.prototype.location.call(db, 'main') === null, 'SYNTHETIC_MEMORY_ONLY');
  validateLimits({ ...options, maxTotalRows: options.batchLimit * maxBatches, maxTotalBatches: maxBatches } as OwnerApproval);
  return boundedBatches((limit) => runBatch(db, { ...options, batchLimit: limit } as OwnerApproval, journalFactory(), false,
    { runId: randomUUID(), approvalId: 'synthetic-only', journalPath: 'memory:mock-journal' }),
    options.batchLimit, maxBatches, options.batchLimit * maxBatches, 'synthetic-only');
}
/** Synthetic-only authorization exercise. The Set models an exclusive local claim. */
export function runSyntheticApprovedForTest(db: DatabaseSync, value: unknown, target: string,
  choice: unknown, consumed: Set<string>, journalFactory: () => Journal,
): { results: BatchResult[]; confirmedDeleted: number; exhausted: boolean; limitReached: boolean } {
  assert(db instanceof DatabaseSync && DatabaseSync.prototype.location.call(db, 'main') === null, 'SYNTHETIC_MEMORY_ONLY');
  const approval = parseOwnerApproval(value);
  assert(absoluteLocalPath(target).toLowerCase() === absoluteLocalPath(approval.approvedDatabasePath).toLowerCase(), 'APPROVED_TARGET_MISMATCH');
  const execution = validateChoice(choice, approval);
  if (!execution.dryRun) {
    assert(!consumed.has(approval.approvalId), 'APPROVAL_REUSED');
    consumed.add(approval.approvalId);
  }
  const maxBatches = execution.dryRun ? 1 : execution.requestedMaxBatches ?? approval.maxTotalBatches;
  const perBatch = execution.requestedBatchLimit ?? approval.batchLimit;
  return boundedBatches((limit) => {
    const runId = randomUUID();
    const context = { runId, approvalId: approval.approvalId,
      journalPath: execution.dryRun ? null : `memory:${runId}.jsonl` };
    return runBatch(db, { ...approval, batchLimit: limit }, execution.dryRun ? null : journalFactory(), execution.dryRun, context);
  }, perBatch, maxBatches, approval.maxTotalRows, approval.approvalId);
}

function absoluteLocalPath(input: string): string {
  assert(typeof input === 'string' && /^[a-zA-Z]:\\/.test(input) && path.win32.isAbsolute(input) &&
    !input.includes('\0') && !input.slice(2).includes(':') && !input.includes('/') &&
    input.slice(3).split('\\').every(part => part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
      !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)), 'ABSOLUTE_LOCAL_PATH_REQUIRED');
  return path.win32.normalize(input);
}
// PowerShell reads Windows ACL and reparse metadata; Node's stat/mode cannot
// establish an owner-only ACL or detect every reparse-point class. Any probe
// failure blocks the operational path. This is still a path-time check, not a
// check of SQLite's underlying OS handle.
function assertWindowsPathMetadata(canonical: string, requirePrivateDirectory: boolean): void {
  const script = `
$ErrorActionPreference = 'Stop'
$p = $env:TXTLI_SAFETY_PATH
$root = [IO.Path]::GetPathRoot($p)
if (([IO.DriveInfo]::new($root)).DriveType -ne [IO.DriveType]::Fixed) { exit 11 }
$cursor = $root
foreach ($part in $p.Substring($root.Length).Split([char]'\\', [StringSplitOptions]::RemoveEmptyEntries)) {
  $cursor = [IO.Path]::Combine($cursor, $part)
  $item = Get-Item -LiteralPath $cursor -Force
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 12 }
}
if ($env:TXTLI_REQUIRE_PRIVATE -eq '1') {
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ([IO.Directory]::Exists($p)) { $acl = [IO.Directory]::GetAccessControl($p) }
  else { $acl = [IO.File]::GetAccessControl($p) }
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me) { exit 13 }
  $allowed = @($me, 'S-1-5-18', 'S-1-5-32-544')
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
        $allowed -notcontains $rule.IdentityReference.Value) { exit 14 }
  }
}
[Console]::Write('PATH_OK')`;
  try {
    const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 256,
      env: { ...process.env, TXTLI_SAFETY_PATH: canonical, TXTLI_REQUIRE_PRIVATE: requirePrivateDirectory ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    assert(result === 'PATH_OK', 'WINDOWS_PATH_METADATA_UNVERIFIED');
  } catch { throw new CleanupSafetyError('WINDOWS_PATH_METADATA_UNVERIFIED'); }
}
function inspectPath(input: string, mustBeFile: boolean, requirePrivateAcl = true): { canonical: string; identity: FileIdentity } {
  const normalized = absoluteLocalPath(input);
  let current = path.win32.parse(normalized).root;
  try {
    for (const part of normalized.slice(current.length).split('\\').filter(Boolean)) {
      current = path.win32.join(current, part);
      assert(!fs.lstatSync(current).isSymbolicLink(), 'REPARSE_OR_LINK_FORBIDDEN');
    }
    const canonical = fs.realpathSync.native(normalized);
    assert(canonical.toLowerCase() === normalized.toLowerCase(), 'CANONICAL_PATH_MISMATCH');
    if (process.platform === 'win32') assertWindowsPathMetadata(canonical, requirePrivateAcl);
    const stat = fs.statSync(canonical, { bigint: true });
    assert(mustBeFile ? stat.isFile() : stat.isDirectory(), 'TARGET_TYPE_MISMATCH');
    assert(stat.dev > 0n && stat.ino > 0n && stat.nlink === 1n, 'FILE_IDENTITY_UNVERIFIABLE');
    return { canonical, identity: { dev: String(stat.dev), ino: String(stat.ino), nlink: String(stat.nlink), size: String(stat.size), mtimeNs: String(stat.mtimeNs) } };
  } catch (err) {
    if (err instanceof CleanupSafetyError) throw err;
    throw new CleanupSafetyError('PATH_INSPECTION_FAILED');
  }
}
function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs;
}
function within(parent: string, child: string): boolean {
  const relative = path.win32.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith('..\\') && !path.win32.isAbsolute(relative));
}
function assertJournalLocation(journalDirectory: string, privateDirectory: string): void {
  assert(typeof process.env.LOCALAPPDATA === 'string', 'LOCALAPPDATA_UNAVAILABLE');
  // This ancestor is a containment anchor, not an owner-only target or journal.
  const localAppData = inspectPath(process.env.LOCALAPPDATA, false, false).canonical;
  const sourceRoot = path.win32.resolve(path.win32.dirname(fileURLToPath(import.meta.url)), '..', '..');
  assert(within(localAppData, journalDirectory) && journalDirectory.toLowerCase() !== localAppData.toLowerCase() &&
    !within(privateDirectory, journalDirectory) && !within(sourceRoot, journalDirectory), 'JOURNAL_DIRECTORY_FORBIDDEN');
  let cursor = journalDirectory;
  while (true) {
    assert(!fs.existsSync(path.win32.join(cursor, '.git')), 'JOURNAL_INSIDE_REPOSITORY');
    const parent = path.win32.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}
function inspectApprovedTarget(approval: Pick<OwnerApproval, 'approvedDatabasePath' | 'privateDirectoryPath'>): { path: string; identity: FileIdentity } {
  const directory = inspectPath(approval.privateDirectoryPath, false);
  const target = inspectPath(approval.approvedDatabasePath, true);
  assert(path.win32.dirname(target.canonical).toLowerCase() === directory.canonical.toLowerCase(), 'TARGET_OUTSIDE_PRIVATE_DIRECTORY');
  return { path: target.canonical, identity: target.identity };
}

class FileJournal implements Journal {
  private readonly fd: number;
  readonly path: string;
  constructor(directory: string, private readonly common: Record<string, unknown>) {
    this.path = path.win32.join(directory, `${common.runId}.jsonl`);
    try { this.fd = fs.openSync(this.path, 'ax', 0o600); }
    catch { throw new CleanupSafetyError('JOURNAL_CREATE_FAILED'); }
  }
  append(phase: Phase, candidateIds: number[], deletedIds?: number[], outcome?: Outcome): void {
    const record = { ...this.common, at: new Date().toISOString(), phase, candidateIds, ...(deletedIds ? { deletedIds } : {}), ...(outcome ? { outcome } : {}) };
    try {
      const line = Buffer.from(JSON.stringify(record) + '\n');
      let written = 0;
      while (written < line.length) {
        const count = fs.writeSync(this.fd, line, written, line.length - written);
        if (count <= 0) throw new CleanupSafetyError('JOURNAL_WRITE_FAILED');
        written += count;
      }
      fs.fsyncSync(this.fd);
    } catch { throw new CleanupSafetyError('JOURNAL_WRITE_FAILED'); }
  }
  close(): void { try { fs.closeSync(this.fd); } catch { /* synced records remain authoritative */ } }
}

function consumeLocalApproval(directory: string, approvalId: string, runId: string, operation: string): void {
  // The private directory and exclusive create are the local trust boundary.
  // This does not authenticate the human issuer or resist an owner removing it.
  const claim = path.win32.join(directory, `approval-${approvalId}.claim`);
  let fd: number;
  try { fd = fs.openSync(claim, 'wx', 0o600); }
  catch { throw new CleanupSafetyError('APPROVAL_REUSED_OR_CLAIM_FAILED'); }
  try {
    fs.writeSync(fd, JSON.stringify({ approvalId, runId, operation, consumedAt: new Date().toISOString() }) + '\n');
    fs.fsyncSync(fd);
  } catch { throw new CleanupSafetyError('APPROVAL_CLAIM_NOT_DURABLE'); }
  finally { try { fs.closeSync(fd); } catch { /* claim is never removed */ } }
}

/** The sole file-backed cleanup path; the caller supplies a separately owner-approved record. */
function runApprovedBatch(approvalRecordPath: string, journalDirectoryPath: string, choice: ExecutionChoice,
  remainingRows: number, claimApproval: boolean, expectedApprovalBytes?: Buffer): BatchResult {
  assert(process.platform === 'win32', 'WINDOWS_OFFLINE_ONLY');
  const approvalFile = inspectPath(approvalRecordPath, true);
  let approval: OwnerApproval;
  try {
    const bytes = fs.readFileSync(approvalFile.canonical);
    assert(expectedApprovalBytes === undefined || bytes.equals(expectedApprovalBytes), 'APPROVAL_CHANGED');
    approval = parseOwnerApproval(JSON.parse(bytes.toString('utf8')));
  }
  catch (err) { throw err instanceof CleanupSafetyError ? err : new CleanupSafetyError('INVALID_APPROVAL_RECORD'); }
  const checkedChoice = validateChoice(choice, approval);
  const effectiveLimit = Math.min(checkedChoice.requestedBatchLimit ?? approval.batchLimit, remainingRows, approval.maxTotalRows);
  assert(Number.isSafeInteger(effectiveLimit) && effectiveLimit >= 1, 'TOTAL_ROW_LIMIT_REACHED');
  const initial = inspectApprovedTarget(approval);
  const journalDir = inspectPath(journalDirectoryPath, false);
  assert(journalDir.canonical.toLowerCase() === inspectPath(approval.journalDirectoryPath, false).canonical.toLowerCase(), 'JOURNAL_NOT_APPROVED');
  assertJournalLocation(journalDir.canonical, approval.privateDirectoryPath);
  const repeated = inspectApprovedTarget(approval); // immediately before open
  assert(repeated.path === initial.path && sameIdentity(repeated.identity, initial.identity), 'TARGET_REPLACED');
  let db: DatabaseSync;
  try { db = new DatabaseSync(repeated.path, { readOnly: checkedChoice.dryRun, timeout: 0 }); }
  catch { throw new CleanupSafetyError('DATABASE_OPEN_FAILED'); }
  let journal: FileJournal | null = null;
  let runId: string | null = null;
  let journalPath: string | null = null;
  let batchStarted = false;
  try {
    let location: string | null;
    try { location = DatabaseSync.prototype.location.call(db, 'main'); }
    catch { throw new CleanupSafetyError('DATABASE_LOCATION_UNAVAILABLE'); }
    assert(typeof location === 'string' && location.length > 0, 'DATABASE_LOCATION_MISSING');
    const opened = inspectPath(location, true);
    assert(opened.canonical.toLowerCase() === repeated.path.toLowerCase() && sameIdentity(opened.identity, repeated.identity), 'DATABASE_LOCATION_MISMATCH');
    const after = inspectApprovedTarget(approval);
    assert(after.path === repeated.path && sameIdentity(after.identity, repeated.identity), 'TARGET_REPLACED');
    runId = randomUUID();
    journalPath = checkedChoice.dryRun ? null : path.win32.join(journalDir.canonical, `${runId}.jsonl`);
    if (!checkedChoice.dryRun) {
      if (claimApproval) consumeLocalApproval(journalDir.canonical, approval.approvalId, runId, approval.operation);
      journal = new FileJournal(journalDir.canonical, {
        runId, approvalId: approval.approvalId,
        approvedCanonicalPath: repeated.path, fileIdentity: repeated.identity,
        schemaFingerprint: OUTBOX_SCHEMA_FINGERPRINT,
        cutoffTimestamp: approval.cutoffTimestamp, batchLimit: effectiveLimit,
      });
    }
    batchStarted = true;
    return runBatch(db, { ...approval, batchLimit: effectiveLimit }, journal, checkedChoice.dryRun,
      { runId, approvalId: approval.approvalId, journalPath });
  } catch (err) {
    if (runId === null) throw err;
    return { runId, approvalId: approval.approvalId, journalPath, outcome: batchStarted ? 'UNKNOWN' : 'REJECTED', candidateIds: [],
      deletedCount: batchStarted ? null : 0, deletedIds: batchStarted ? null : [], schemaFingerprint: OUTBOX_SCHEMA_FINGERPRINT,
      errorCode: safeErrorCode(err), failureStage: batchStarted ? 'BATCH_EXECUTION' : 'PRE_BATCH_SETUP' };
  } finally {
    journal?.close();
    try { db.close(); } catch { /* no raw filesystem or SQLite error escapes */ }
  }
}

export function runApprovedOutboxCleanup(approvalRecordPath: string, journalDirectoryPath: string, choice: ExecutionChoice): BatchResult {
  assert(choice !== undefined && choice !== null && typeof choice === 'object', 'EXECUTION_CHOICE_REQUIRED');
  assert(choice.requestedMaxBatches === undefined || choice.requestedMaxBatches === 1, 'SINGLE_BATCH_ONLY');
  return runApprovedBatch(approvalRecordPath, journalDirectoryPath, choice, Number.MAX_SAFE_INTEGER, true);
}

/** Each confirmed batch gets a separate durable run ID; any failure or uncertainty stops the loop. */
export function runApprovedOutboxCleanupUntilExhausted(
  approvalRecordPath: string, journalDirectoryPath: string, choice: ExecutionChoice,
): { results: BatchResult[]; confirmedDeleted: number; exhausted: boolean; limitReached: boolean } {
  const approvalFile = inspectPath(approvalRecordPath, true);
  let approval: OwnerApproval;
  let approvedBytes: Buffer;
  try {
    approvedBytes = fs.readFileSync(approvalFile.canonical);
    approval = parseOwnerApproval(JSON.parse(approvedBytes.toString('utf8')));
  }
  catch (err) { throw err instanceof CleanupSafetyError ? err : new CleanupSafetyError('INVALID_APPROVAL_RECORD'); }
  const checkedChoice = validateChoice(choice, approval);
  assert(checkedChoice.dryRun === false, 'MULTI_BATCH_REQUIRES_EXPLICIT_DESTRUCTIVE_CHOICE');
  const maxBatches = checkedChoice.requestedMaxBatches ?? approval.maxTotalBatches;
  const perBatch = checkedChoice.requestedBatchLimit ?? approval.batchLimit;
  return boundedBatches((limit, index) => {
    let current: Buffer;
    try { current = fs.readFileSync(approvalFile.canonical); }
    catch { throw new CleanupSafetyError('APPROVAL_UNAVAILABLE'); }
    assert(current.equals(approvedBytes), 'APPROVAL_CHANGED');
    return runApprovedBatch(approvalRecordPath, journalDirectoryPath, checkedChoice, limit, index === 0, approvedBytes);
  }, perBatch, maxBatches, approval.maxTotalRows, approval.approvalId);
}

/** Inspection helper: an incomplete or corrupt journal never authorizes retry. */
function parseJournal(text: string): { complete: boolean; candidateIds: number[]; outcome: Outcome; first: Record<string, unknown> } {
  assert(text.endsWith('\n'), 'INCOMPLETE_JOURNAL_RECORD');
  const lines = text.split('\n').filter(Boolean);
  assert(lines.length > 0, 'EMPTY_JOURNAL');
  let runId: string | null = null;
  let candidates: number[] = [];
  let last: Phase | null = null;
  let first: Record<string, unknown> | null = null;
  const sameIds = (a: unknown, b: number[]) => Array.isArray(a) && a.length === b.length &&
    a.every((id, i) => isSafeId(id) && id === b[i]);
  for (const line of lines) {
    let r: Record<string, unknown>;
    try { r = JSON.parse(line) as Record<string, unknown>; }
    catch { throw new CleanupSafetyError('CORRUPT_JOURNAL'); }
    assert(validId(r.runId) && validId(r.approvalId) && validTimestamp(r.at) &&
      Array.isArray(r.candidateIds) && r.candidateIds.every(isSafeId), 'CORRUPT_JOURNAL');
    assert(new Set(r.candidateIds).size === r.candidateIds.length &&
      r.candidateIds.every((id, i) => i === 0 || (r.candidateIds as number[])[i - 1] < id), 'CORRUPT_JOURNAL_CANDIDATES');
    assert(runId === null || r.runId === runId, 'MIXED_JOURNAL_RUNS');
    if (first !== null) {
      for (const field of ['approvalId', 'approvedCanonicalPath', 'schemaFingerprint', 'cutoffTimestamp', 'batchLimit', 'fileIdentity']) {
        assert(JSON.stringify(r[field]) === JSON.stringify(first[field]), 'CORRUPT_JOURNAL_CONTEXT');
      }
    }
    const next = last === null ? ['PREPARED'] : last === 'PREPARED' ?
      (candidates.length ? ['DELETE_STARTED', 'ROLLBACK_CONFIRMED'] : ['COMMIT_STARTED', 'ROLLBACK_CONFIRMED']) :
      last === 'DELETE_STARTED' ? ['DELETE_RETURNED', 'ROLLBACK_CONFIRMED'] :
      last === 'DELETE_RETURNED' ? ['COMMIT_STARTED', 'ROLLBACK_CONFIRMED'] :
      last === 'COMMIT_STARTED' ? ['COMMIT_CONFIRMED'] : [];
    assert(next.includes(r.phase as Phase), 'CORRUPT_JOURNAL_PHASE');
    assert(first === null || JSON.stringify(r.candidateIds) === JSON.stringify(candidates), 'CORRUPT_JOURNAL_CANDIDATES');
    if (r.phase === 'DELETE_RETURNED' || (r.phase === 'COMMIT_STARTED' && candidates.length > 0) ||
      (r.phase === 'COMMIT_CONFIRMED' && candidates.length > 0)) {
      assert(sameIds(r.deletedIds, r.candidateIds as number[]), 'CORRUPT_JOURNAL_RETURNED_IDS');
    } else if (r.phase === 'PREPARED' || r.phase === 'DELETE_STARTED' ||
      (r.phase === 'COMMIT_STARTED' && candidates.length === 0)) {
      assert(r.deletedIds === undefined, 'CONTRADICTORY_JOURNAL_IDS');
    } else {
      assert(sameIds(r.deletedIds, []), 'CONTRADICTORY_JOURNAL_IDS');
    }
    if (r.phase === 'COMMIT_CONFIRMED') {
      assert(r.outcome === (candidates.length ? 'COMMITTED' : 'NO_ELIGIBLE_ROWS'), 'CONTRADICTORY_JOURNAL_OUTCOME');
    } else if (r.phase === 'ROLLBACK_CONFIRMED') {
      assert(r.outcome === 'ROLLED_BACK', 'CONTRADICTORY_JOURNAL_OUTCOME');
    } else {
      assert(r.outcome === undefined, 'CONTRADICTORY_JOURNAL_OUTCOME');
    }
    if (first === null) first = r;
    runId = r.runId;
    candidates = r.candidateIds as number[];
    last = r.phase as Phase;
  }
  assert(last !== null && first !== null, 'CORRUPT_JOURNAL');
  return { complete: last === 'COMMIT_CONFIRMED' || last === 'ROLLBACK_CONFIRMED', candidateIds: candidates,
    outcome: last === 'COMMIT_CONFIRMED' ? candidates.length ? 'COMMITTED' : 'NO_ELIGIBLE_ROWS' :
      last === 'ROLLBACK_CONFIRMED' ? 'ROLLED_BACK' : 'UNKNOWN', first };
}
export function inspectInterruptedJournal(text: string): { complete: boolean; candidateIds: number[]; outcome: Outcome } {
  const { complete, candidateIds, outcome } = parseJournal(text);
  return { complete, candidateIds, outcome };
}

/** Reconciliation is read-only and intentionally does not attribute deletion to this run. */
export function reconcileSyntheticIdsForTest(db: DatabaseSync, ids: number[]): { present: number[]; absent: number[] } {
  assert(db instanceof DatabaseSync && DatabaseSync.prototype.location.call(db, 'main') === null, 'SYNTHETIC_MEMORY_ONLY');
  assert(ids.every(isSafeId) && new Set(ids).size === ids.length, 'INVALID_CANDIDATE_IDS');
  db.exec('BEGIN');
  try {
    assertExactOutboxSchema(db);
    const present = ids.length === 0 ? [] : (db.prepare(`SELECT sequence_id FROM main.sync_outbox WHERE sequence_id IN (${ids.map(() => '?').join(',')}) ORDER BY sequence_id`)
      .all(...ids) as { sequence_id: number }[]).map(r => r.sequence_id);
    return { present, absent: ids.filter(id => !present.includes(id)) };
  } finally { db.exec('ROLLBACK'); }
}
export function reconcileSyntheticApprovedForTest(db: DatabaseSync, executionApproval: OwnerApproval,
  reconciliationValue: unknown, journalText: string, consumed: Set<string>): { present: number[]; absent: number[]; recordedOutcome: Outcome } {
  assert(db instanceof DatabaseSync && DatabaseSync.prototype.location.call(db, 'main') === null, 'SYNTHETIC_MEMORY_ONLY');
  const approval = parseReconciliationApproval(reconciliationValue);
  const parsed = parseJournal(journalText);
  assert(approval.originalApprovalId === executionApproval.approvalId &&
    approval.originalRunId === parsed.first.runId && approval.originalApprovalId === parsed.first.approvalId &&
    Date.parse(approval.issuedAt) > Date.parse(parsed.first.at as string) &&
    approval.approvedDatabasePath === executionApproval.approvedDatabasePath &&
    approval.approvedDatabasePath === parsed.first.approvedCanonicalPath, 'RECONCILIATION_SCOPE_MISMATCH');
  assert(!consumed.has(approval.approvalId), 'APPROVAL_REUSED');
  consumed.add(approval.approvalId);
  return { ...reconcileSyntheticIdsForTest(db, parsed.candidateIds), recordedOutcome: parsed.outcome };
}

/** Requires a new, separately approved target record. Absence does not prove who deleted a row. */
export function reconcileApprovedInterruptedRun(
  reconciliationRecordPath: string, journalDirectoryPath: string, journalRecordPath: string,
): { journalComplete: boolean; recordedOutcome: Outcome; present: number[]; absent: number[] } {
  assert(process.platform === 'win32', 'WINDOWS_OFFLINE_ONLY');
  const approvalFile = inspectPath(reconciliationRecordPath, true);
  let approval: ReconciliationApproval;
  try { approval = parseReconciliationApproval(JSON.parse(fs.readFileSync(approvalFile.canonical, 'utf8'))); }
  catch (err) { throw err instanceof CleanupSafetyError ? err : new CleanupSafetyError('INVALID_RECONCILIATION_APPROVAL'); }
  const target = inspectApprovedTarget(approval);
  const journalDir = inspectPath(journalDirectoryPath, false);
  assert(journalDir.canonical.toLowerCase() === inspectPath(approval.journalDirectoryPath, false).canonical.toLowerCase(), 'JOURNAL_NOT_APPROVED');
  const journalFile = inspectPath(journalRecordPath, true);
  assert(path.win32.dirname(journalFile.canonical).toLowerCase() === journalDir.canonical.toLowerCase(), 'JOURNAL_DIRECTORY_FORBIDDEN');
  assert(path.win32.basename(journalFile.canonical).toLowerCase() === `${approval.originalRunId}.jsonl`.toLowerCase(), 'JOURNAL_RUN_MISMATCH');
  assertJournalLocation(journalDir.canonical, approval.privateDirectoryPath);
  let parsed: ReturnType<typeof parseJournal>;
  try { parsed = parseJournal(fs.readFileSync(journalFile.canonical, 'utf8')); }
  catch (err) { throw err instanceof CleanupSafetyError ? err : new CleanupSafetyError('JOURNAL_READ_FAILED'); }
  assert(parsed.first.runId === approval.originalRunId && parsed.first.approvalId === approval.originalApprovalId &&
    Date.parse(approval.issuedAt) > Date.parse(parsed.first.at as string) &&
    parsed.first.approvedCanonicalPath === target.path &&
    parsed.first.schemaFingerprint === OUTBOX_SCHEMA_FINGERPRINT &&
    typeof parsed.first.fileIdentity === 'object' && parsed.first.fileIdentity !== null &&
    (parsed.first.fileIdentity as FileIdentity).dev === target.identity.dev &&
    (parsed.first.fileIdentity as FileIdentity).ino === target.identity.ino &&
    (parsed.first.fileIdentity as FileIdentity).nlink === target.identity.nlink, 'JOURNAL_TARGET_MISMATCH');
  const rechecked = inspectApprovedTarget(approval);
  assert(rechecked.path === target.path && sameIdentity(rechecked.identity, target.identity), 'TARGET_REPLACED');
  consumeLocalApproval(journalDir.canonical, approval.approvalId, approval.originalRunId, approval.operation);
  let db: DatabaseSync;
  try { db = new DatabaseSync(target.path, { readOnly: true, timeout: 0 }); }
  catch { throw new CleanupSafetyError('DATABASE_OPEN_FAILED'); }
  try {
    let location: string | null;
    try { location = DatabaseSync.prototype.location.call(db, 'main'); }
    catch { throw new CleanupSafetyError('DATABASE_LOCATION_UNAVAILABLE'); }
    assert(typeof location === 'string' && inspectPath(location, true).canonical.toLowerCase() === target.path.toLowerCase(), 'DATABASE_LOCATION_MISMATCH');
    db.exec('BEGIN');
    try {
      assertExactOutboxSchema(db);
      const ids = parsed.candidateIds;
      const present = ids.length === 0 ? [] : (db.prepare(`SELECT sequence_id FROM main.sync_outbox WHERE sequence_id IN (${ids.map(() => '?').join(',')}) ORDER BY sequence_id`)
        .all(...ids) as { sequence_id: number }[]).map(r => r.sequence_id);
      return { journalComplete: parsed.complete, recordedOutcome: parsed.outcome, present, absent: ids.filter(id => !present.includes(id)) };
    } finally { db.exec('ROLLBACK'); }
  } finally { try { db.close(); } catch { /* read-only close */ } }
}
