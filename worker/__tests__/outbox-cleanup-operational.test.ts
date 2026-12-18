import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  assertExactOutboxSchema, inspectInterruptedJournal, parseOwnerApproval,
  reconcileSyntheticIdsForTest, runSyntheticBatchForTest,
  runSyntheticBatchesForTest, runApprovedOutboxCleanup,
  runSyntheticApprovedForTest, parseReconciliationApproval, reconcileSyntheticApprovedForTest,
  OUTBOX_SCHEMA_FINGERPRINT,
  type OwnerApproval,
} from '../../scripts/dr/run-outbox-cleanup';

const SCHEMA = `CREATE TABLE sync_outbox (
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
CREATE INDEX idx_sync_outbox_status_created ON sync_outbox(status, created_at);`;
const approval: OwnerApproval = { kind: 'LOCAL_OPERATOR_ATTESTED_APPROVAL', approvalId: '11111111-1111-4111-8111-111111111111', operation: 'DELETE_DONE_OUTBOX', scope: 'ONE_OFFLINE_LOCAL_COPY', replayPolicy: 'ONE_TIME_DESTRUCTIVE', expiresAt: '2099-01-01T00:00:00.000Z', approvedDatabasePath: 'C:\\test\\copy.db', privateDirectoryPath: 'C:\\test', journalDirectoryPath: 'C:\\journal', cutoffTimestamp: 100, batchLimit: 2, maxTotalRows: 3, maxTotalBatches: 2 };
const runId = '22222222-2222-4222-8222-222222222222';
const journalCommon = { runId, approvalId: approval.approvalId, at: '2026-01-01T00:00:00.000Z', approvedCanonicalPath: approval.approvedDatabasePath,
  schemaFingerprint: OUTBOX_SCHEMA_FINGERPRINT, cutoffTimestamp: 100, batchLimit: 2,
  fileIdentity: { dev: '1', ino: '2', nlink: '1', size: '10', mtimeNs: '1' } };
const journalLine = (phase: string, candidateIds: number[], deletedIds?: number[], outcome?: string) =>
  JSON.stringify({ ...journalCommon, phase, candidateIds, ...(deletedIds ? { deletedIds } : {}), ...(outcome ? { outcome } : {}) }) + '\n';
const open = (schema = SCHEMA) => { const db = new DatabaseSync(':memory:'); db.exec(schema); return db; };
const active: DatabaseSync[] = [];
const dbFor = (schema = SCHEMA) => { const db = open(schema); active.push(db); return db; };
afterEach(() => { vi.restoreAllMocks(); for (const db of active.splice(0)) { try { db.close(); } catch { /* already closed */ } } });
const insert = (db: DatabaseSync, status = 'DONE', created = 1) =>
  db.prepare('INSERT INTO main.sync_outbox(operation,paste_id,epoch,version,created_at,status) VALUES(?,?,?,?,?,?)')
    .run('DELETE', 'synthetic', 1, 1, created, status).lastInsertRowid;
const journal = () => {
  const phases: string[] = [];
  return { phases, append: (phase: string) => { phases.push(phase); } };
};

describe('Stage 98 synthetic-only operational engine', () => {
  it('rejects absent, malformed and non-exact approval records', () => {
    expect(() => parseOwnerApproval(null)).toThrow();
    expect(() => parseOwnerApproval({})).toThrow();
    expect(() => parseOwnerApproval({ ...approval, batchLimit: 0 })).toThrow();
    expect(() => parseOwnerApproval({ ...approval, extra: true })).toThrow();
    expect(() => parseOwnerApproval({ ...approval, approvedDatabasePath: 'relative.db' })).toThrow();
    expect(() => parseOwnerApproval({ ...approval, approvedDatabasePath: '\\\\server\\share\\copy.db' })).toThrow();
    expect(() => parseOwnerApproval({ ...approval, approvedDatabasePath: 'C:\\test\\copy.db:alt' })).toThrow();
    expect(() => parseOwnerApproval({ ...approval, approvedDatabasePath: 'C:\\test\\..\\copy.db' })).toThrow();
    expect(parseOwnerApproval(approval).batchLimit).toBe(2);
  });
  it('accepts only the exact migration schema', () => {
    expect(assertExactOutboxSchema(dbFor())).toMatch(/^[a-f0-9]{64}$/);
    const variants = [
      SCHEMA.replace('AUTOINCREMENT', ''),
      SCHEMA.replace('operation TEXT NOT NULL', 'operation TEXT'),
      SCHEMA.replace('payload TEXT,', 'payload BLOB,'),
      SCHEMA.replace("DEFAULT 'PENDING'", "DEFAULT 'DONE'"),
      SCHEMA.replace('retry_count INTEGER DEFAULT 0', 'retry_count INTEGER DEFAULT 1'),
      SCHEMA.replace('locked_at INTEGER,', 'locked_at INTEGER NOT NULL,'),
      SCHEMA.replace('created_at INTEGER NOT NULL', 'created_at TEXT NOT NULL'),
      SCHEMA.replace('sequence_id INTEGER PRIMARY KEY AUTOINCREMENT', 'sequence_id INTEGER PRIMARY KEY'),
      SCHEMA.replace('status, created_at', 'created_at, status'),
      SCHEMA.replace('CREATE INDEX idx_', 'CREATE UNIQUE INDEX idx_'),
      SCHEMA.replace('created_at);', 'created_at) WHERE status IS NOT NULL;'),
      SCHEMA.replace('retry_count INTEGER DEFAULT 0', 'retry_count INTEGER DEFAULT 0, unexpected TEXT'),
      SCHEMA + '\nCREATE TRIGGER test_trigger AFTER DELETE ON sync_outbox BEGIN SELECT 1; END;',
      SCHEMA.replace('retry_count INTEGER DEFAULT 0', 'retry_count INTEGER DEFAULT 0, FOREIGN KEY(paste_id) REFERENCES other(id)'),
    ];
    for (const schema of variants) {
      let db: DatabaseSync | undefined;
      try { db = dbFor(schema); expect(() => assertExactOutboxSchema(db!)).toThrow(); }
      catch (err) { if (db) throw err; /* invalid SQL is also rejected */ }
    }
  });
  it('rejects deviations in every column position', () => {
    const changed = [
      ['sequence_id INTEGER PRIMARY KEY AUTOINCREMENT', 'sequence_id INT PRIMARY KEY AUTOINCREMENT'],
      ['operation TEXT NOT NULL', 'operation BLOB NOT NULL'],
      ['paste_id TEXT NOT NULL', 'paste_id BLOB NOT NULL'],
      ['payload TEXT,', 'payload BLOB,'],
      ['epoch INTEGER NOT NULL', 'epoch TEXT NOT NULL'],
      ['version INTEGER NOT NULL', 'version TEXT NOT NULL'],
      ['created_at INTEGER NOT NULL', 'created_at TEXT NOT NULL'],
      ["status TEXT DEFAULT 'PENDING'", 'status TEXT'],
      ['locked_at INTEGER,', 'locked_at TEXT,'],
      ['retry_count INTEGER DEFAULT 0', 'retry_count INTEGER'],
    ];
    for (const [from, to] of changed) {
      try { expect(() => assertExactOutboxSchema(dbFor(SCHEMA.replace(from, to)))).toThrow(); }
      catch (err) { if (!SCHEMA.replace(from, to).includes('INT PRIMARY KEY AUTOINCREMENT')) throw err; }
    }
  });
  it('rejects an extra index and an expression index', () => {
    const extra = dbFor(SCHEMA + '\nCREATE INDEX extra_outbox ON sync_outbox(epoch);');
    expect(() => assertExactOutboxSchema(extra)).toThrow();
    const expression = dbFor(SCHEMA.replace('ON sync_outbox(status, created_at)', 'ON sync_outbox(lower(status), created_at)'));
    expect(() => assertExactOutboxSchema(expression)).toThrow();
  });
  it('rejects attached databases and temporary shadowing', () => {
    const attached = dbFor(); attached.exec("ATTACH DATABASE ':memory:' AS other");
    expect(() => assertExactOutboxSchema(attached)).toThrow();
    const shadowed = dbFor(); shadowed.exec('CREATE TEMP TABLE sync_outbox(id INTEGER)');
    expect(() => assertExactOutboxSchema(shadowed)).toThrow();
  });
  it('commits only eligible DONE rows and records ordered durable phases', () => {
    const db = dbFor(); const a = insert(db); insert(db, 'PENDING'); const b = insert(db); insert(db, 'DONE', 200);
    const j = journal(); const result = runSyntheticBatchForTest(db, { cutoffTimestamp: 100, batchLimit: 2 }, j);
    expect(result).toMatchObject({ outcome: 'COMMITTED', candidateIds: [Number(a), Number(b)], deletedCount: 2, deletedIds: [Number(a), Number(b)] });
    expect(j.phases).toEqual(['PREPARED', 'DELETE_STARTED', 'DELETE_RETURNED', 'COMMIT_STARTED', 'COMMIT_CONFIRMED']);
    expect(db.prepare('SELECT COUNT(*) AS count FROM sync_outbox').get()).toMatchObject({ count: 2 });
  });
  it('dry run holds no writer lock and does not delete', () => {
    const db = dbFor(); insert(db);
    const result = runSyntheticBatchForTest(db, { cutoffTimestamp: 100, batchLimit: 2, dryRun: true });
    expect(result).toMatchObject({ outcome: 'DRY_RUN', candidateIds: [1], deletedCount: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM sync_outbox').get()).toMatchObject({ count: 1 });
  });
  it('fails before mutation when BEGIN IMMEDIATE is busy', () => {
    const db = dbFor(); insert(db); const exec = db.exec.bind(db);
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => { if (sql === 'BEGIN IMMEDIATE') throw Error('SQLITE_BUSY'); return exec(sql); });
    const result = runSyntheticBatchForTest(db, { cutoffTimestamp: 100, batchLimit: 2 }, journal());
    expect(result).toMatchObject({ outcome: 'ROLLED_BACK', deletedCount: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM sync_outbox').get()).toMatchObject({ count: 1 });
  });
  it('rechecks eligibility in DELETE RETURNING', () => {
    const db = dbFor(); insert(db); const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('DELETE FROM main.sync_outbox')) db.exec("UPDATE main.sync_outbox SET status='PENDING' WHERE sequence_id=1");
      return prepare(sql);
    });
    const result = runSyntheticBatchForTest(db, { cutoffTimestamp: 100, batchLimit: 2 }, journal());
    expect(result).toMatchObject({ outcome: 'ROLLED_BACK', candidateIds: [1], deletedCount: 0, deletedIds: [] });
    expect(db.prepare('SELECT status FROM sync_outbox WHERE sequence_id=1').get()).toMatchObject({ status: 'DONE' });
  });
  it('does not DELETE when the PREPARED journal write fails', () => {
    const db = dbFor(); insert(db);
    const result = runSyntheticBatchForTest(db, { cutoffTimestamp: 100, batchLimit: 2 }, { append: () => { throw Error('disk full'); } });
    expect(result).toMatchObject({ outcome: 'ROLLED_BACK', deletedCount: 0, deletedIds: [] });
    expect(db.prepare('SELECT COUNT(*) AS count FROM sync_outbox').get()).toMatchObject({ count: 1 });
  });
  it('treats a COMMIT exception as unknown, without retrying', () => {
    const db = dbFor(); insert(db); const exec = db.exec.bind(db);
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => { if (sql === 'COMMIT') throw Error('lost response'); return exec(sql); });
    const result = runSyntheticBatchForTest(db, { cutoffTimestamp: 100, batchLimit: 2 }, journal());
    expect(result).toMatchObject({ outcome: 'UNKNOWN', deletedCount: null, deletedIds: null });
  });
  it('treats rollback failure as unknown', () => {
    const db = dbFor(); insert(db); const exec = db.exec.bind(db);
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => { if (sql === 'ROLLBACK') throw Error('rollback lost'); return exec(sql); });
    const result = runSyntheticBatchForTest(db, { cutoffTimestamp: 100, batchLimit: 2 }, { append: () => { throw Error('journal failed'); } });
    expect(result).toMatchObject({ outcome: 'UNKNOWN', deletedCount: null });
    exec('ROLLBACK');
  });
  it('stops on journal corruption and reconciles only exact IDs read-only', () => {
    expect(() => inspectInterruptedJournal('{bad')).toThrow();
    expect(() => inspectInterruptedJournal('')).toThrow();
    expect(() => inspectInterruptedJournal(JSON.stringify({ runId: 'synthetic', phase: 'PREPARED', candidateIds: [1] }))).toThrow();
    const record = journalLine('PREPARED', [1]) + journalLine('DELETE_STARTED', [1]);
    expect(inspectInterruptedJournal(record)).toMatchObject({ complete: false, candidateIds: [1], outcome: 'UNKNOWN' });
    expect(() => inspectInterruptedJournal(record + journalLine('COMMIT_CONFIRMED', [2], [2], 'COMMITTED'))).toThrow();
    expect(() => inspectInterruptedJournal(journalLine('COMMIT_CONFIRMED', [1], [1], 'COMMITTED'))).toThrow();
    const complete = record + journalLine('DELETE_RETURNED', [1], [1]) + journalLine('COMMIT_STARTED', [1], [1]) +
      journalLine('COMMIT_CONFIRMED', [1], [1], 'COMMITTED');
    expect(inspectInterruptedJournal(complete)).toEqual({ complete: true, candidateIds: [1], outcome: 'COMMITTED' });
    const db = dbFor(); insert(db);
    expect(reconcileSyntheticIdsForTest(db, [1, 2])).toEqual({ present: [1], absent: [2] });
  });
  it('stops multi-batch processing on uncertainty without a retry', () => {
    const db = dbFor(); insert(db); insert(db); insert(db);
    let journalNumber = 0;
    const result = runSyntheticBatchesForTest(db, { cutoffTimestamp: 100, batchLimit: 1 }, () => {
      journalNumber++;
      return journalNumber === 2 ? { append: () => { throw Error('journal lost'); } } : journal();
    }, 5);
    expect(result.results.map(r => r.outcome)).toEqual(['COMMITTED', 'ROLLED_BACK']);
    expect(result.confirmedDeleted).toBe(1);
    expect(result.exhausted).toBe(false);
    expect(journalNumber).toBe(2);
  });
  it('stops all batches after an ambiguous COMMIT', () => {
    const db = dbFor(); insert(db); insert(db);
    const exec = db.exec.bind(db);
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => { if (sql === 'COMMIT') throw Error('unknown commit'); return exec(sql); });
    let attempts = 0;
    const result = runSyntheticBatchesForTest(db, { cutoffTimestamp: 100, batchLimit: 1 }, () => { attempts++; return journal(); }, 5);
    expect(result.results.map(r => r.outcome)).toEqual(['UNKNOWN']);
    expect(result.results[0].deletedCount).toBeNull();
    expect(attempts).toBe(1);
  });
  it('rejects relative and missing operational paths without opening a database', () => {
    expect(() => (runApprovedOutboxCleanup as any)('C:\\unused.json', 'C:\\journal')).toThrow();
    expect(() => runApprovedOutboxCleanup('relative.json', 'C:\\journal', { dryRun: true })).toThrow();
    expect(() => runApprovedOutboxCleanup('C:\\definitely-missing-stage98-approval.json', 'C:\\journal', { dryRun: true })).toThrow();
  });
});

describe('Stage 100 approval scope and journal integrity', () => {
  it('rejects missing mode, unsupported scope, expiry, and caller limits above approval', () => {
    const db = dbFor(); insert(db);
    const run = (value: unknown, choice: unknown, target = approval.approvedDatabasePath) =>
      runSyntheticApprovedForTest(db, value, target, choice, new Set(), journal);
    expect(() => run(approval, undefined)).toThrow();
    expect(() => run(approval, {})).toThrow();
    expect(() => run({ ...approval, operation: 'DELETE_ALL' }, { dryRun: false })).toThrow();
    expect(() => run({ ...approval, expiresAt: '2020-01-01T00:00:00.000Z' }, { dryRun: false })).toThrow();
    expect(() => run(approval, { dryRun: false, requestedBatchLimit: 3 })).toThrow();
    expect(() => run(approval, { dryRun: false, requestedMaxBatches: 3 })).toThrow();
    expect(() => run(approval, { dryRun: false }, 'C:\\other\\copy.db')).toThrow();
    expect(db.prepare('SELECT COUNT(*) AS count FROM sync_outbox').get()).toMatchObject({ count: 1 });
  });
  it('permits explicit dry run without consuming approval or deleting', () => {
    const db = dbFor(); insert(db); const used = new Set<string>();
    const result = runSyntheticApprovedForTest(db, approval, approval.approvedDatabasePath, { dryRun: true }, used, journal);
    expect(result.results[0]).toMatchObject({ outcome: 'DRY_RUN', journalPath: null, approvalId: approval.approvalId });
    expect(used.size).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS count FROM sync_outbox').get()).toMatchObject({ count: 1 });
  });
  it('consumes explicit destructive approval once and returns run correlation', () => {
    const db = dbFor(); insert(db); const used = new Set<string>();
    const result = runSyntheticApprovedForTest(db, approval, approval.approvedDatabasePath,
      { dryRun: false, requestedMaxBatches: 1 }, used, journal);
    expect(result.results[0]).toMatchObject({ outcome: 'COMMITTED', approvalId: approval.approvalId, deletedCount: 1 });
    expect(result.results[0].runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.results[0].journalPath).toContain(result.results[0].runId);
    expect(used.has(approval.approvalId)).toBe(true);
    expect(() => runSyntheticApprovedForTest(db, approval, approval.approvedDatabasePath,
      { dryRun: false }, used, journal)).toThrow();
  });
  it('stops at maximum total rows and maximum total batches', () => {
    const rowsDb = dbFor(); for (let i = 0; i < 6; i++) insert(rowsDb);
    const rows = runSyntheticApprovedForTest(rowsDb, approval, approval.approvedDatabasePath,
      { dryRun: false }, new Set(), journal);
    expect(rows.confirmedDeleted).toBe(3);
    expect(rows.results.map(r => r.deletedCount)).toEqual([2, 1]);
    expect(rows.limitReached).toBe(true);
    const batchesDb = dbFor(); for (let i = 0; i < 6; i++) insert(batchesDb);
    const batches = runSyntheticApprovedForTest(batchesDb, { ...approval, maxTotalRows: 10 }, approval.approvedDatabasePath,
      { dryRun: false }, new Set(), journal);
    expect(batches.confirmedDeleted).toBe(4);
    expect(batches.results).toHaveLength(2);
    expect(batches.limitReached).toBe(true);
  });
  it('rejects missing, reordered, duplicated and contradictory journal phases', () => {
    const prepared = journalLine('PREPARED', [1]);
    const started = journalLine('DELETE_STARTED', [1]);
    const returned = journalLine('DELETE_RETURNED', [1], [1]);
    const committing = journalLine('COMMIT_STARTED', [1], [1]);
    expect(() => inspectInterruptedJournal(prepared + committing + journalLine('COMMIT_CONFIRMED', [1], [1], 'COMMITTED'))).toThrow();
    expect(() => inspectInterruptedJournal(prepared + started + committing + journalLine('COMMIT_CONFIRMED', [1], [1], 'COMMITTED'))).toThrow();
    expect(() => inspectInterruptedJournal(prepared + started + started)).toThrow();
    expect(() => inspectInterruptedJournal(prepared + returned)).toThrow();
    expect(() => inspectInterruptedJournal(prepared + started + journalLine('DELETE_RETURNED', [1], [2]))).toThrow();
    expect(() => inspectInterruptedJournal(prepared + started + returned + committing +
      journalLine('COMMIT_CONFIRMED', [1], [1], 'ROLLED_BACK'))).toThrow();
    expect(() => inspectInterruptedJournal(prepared + started + returned + committing.slice(0, -1))).toThrow();
    expect(() => inspectInterruptedJournal(journalLine('PREPARED', [0]))).toThrow();
    expect(() => inspectInterruptedJournal(JSON.stringify({ ...journalCommon, runId: undefined, phase: 'PREPARED', candidateIds: [1] }) + '\n')).toThrow();
  });
  it('requires a distinct reconciliation approval and never prepares DELETE', () => {
    const db = dbFor(); insert(db); const used = new Set<string>();
    const executionJournal = journalLine('PREPARED', [1]) + journalLine('DELETE_STARTED', [1]) +
      journalLine('DELETE_RETURNED', [1], [1]) + journalLine('COMMIT_STARTED', [1], [1]);
    const recon = { kind: 'LOCAL_OPERATOR_ATTESTED_RECONCILIATION', approvalId: '33333333-3333-4333-8333-333333333333',
      originalRunId: runId, originalApprovalId: approval.approvalId, operation: 'READ_ONLY_RECONCILE',
      scope: 'EXACT_RUN_IDS_ONLY', replayPolicy: 'ONE_TIME', issuedAt: new Date().toISOString(), expiresAt: '2099-01-01T00:00:00.000Z',
      approvedDatabasePath: approval.approvedDatabasePath, privateDirectoryPath: approval.privateDirectoryPath,
      journalDirectoryPath: approval.journalDirectoryPath };
    expect(() => parseReconciliationApproval({ ...recon, approvalId: approval.approvalId })).toThrow();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (/DELETE/i.test(sql)) throw Error('DELETE forbidden during reconciliation');
      return prepare(sql);
    });
    const result = reconcileSyntheticApprovedForTest(db, approval as typeof approval, recon, executionJournal, used);
    expect(result).toEqual({ present: [1], absent: [], recordedOutcome: 'UNKNOWN' });
    expect(() => reconcileSyntheticApprovedForTest(db, approval as typeof approval, recon, executionJournal, used)).toThrow();
    expect(() => reconcileSyntheticApprovedForTest(db, approval as typeof approval, approval, executionJournal, new Set())).toThrow();
  });
});
