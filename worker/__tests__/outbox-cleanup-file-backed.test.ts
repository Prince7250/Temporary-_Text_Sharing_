import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import {
  runApprovedOutboxCleanup, runApprovedOutboxCleanupUntilExhausted,
  reconcileApprovedInterruptedRun, inspectInterruptedJournal,
  assertExactOutboxSchema,
  type OwnerApproval,
} from '../../scripts/dr/run-outbox-cleanup';

const ROOT = process.env.STAGE102_TEST_ROOT;
const parent = process.env.LOCALAPPDATA && path.win32.join(process.env.LOCALAPPDATA, 'Temp');
if (ROOT !== undefined && (!parent || !path.win32.isAbsolute(ROOT) ||
  path.win32.dirname(ROOT).toLowerCase() !== parent.toLowerCase() ||
  !/^stage102-disposable-[0-9a-f]{32}$/i.test(path.win32.basename(ROOT)) ||
  !fs.existsSync(ROOT) || !fs.statSync(ROOT).isDirectory() ||
  fs.realpathSync.native(ROOT).toLowerCase() !== ROOT.toLowerCase())) {
  throw Error('STAGE102_TEST_ROOT must identify a new disposable directory under LOCALAPPDATA\\Temp');
}
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const migration = fs.readFileSync(path.join(repo, 'migrations/0008_add_sync_outbox.sql'), 'utf8');
const schema = migration.match(/CREATE TABLE sync_outbox \([\s\S]*?\);\s*CREATE INDEX idx_sync_outbox_status_created ON sync_outbox\(status, created_at\);/i)?.[0];
if (!schema) throw Error('Migration 0008 outbox schema not found');
const childScript = path.join(repo, 'scripts/dr/stage102-child.mjs');

function caseDir() {
  const dir = fs.mkdtempSync(path.join(ROOT!, 'case-'));
  const canonical = fs.realpathSync.native(dir);
  if (!canonical.toLowerCase().startsWith(fs.realpathSync.native(ROOT!).toLowerCase() + '\\')) throw Error('Fixture escaped disposable root');
  const privateDir = path.join(dir, 'private');
  const journalDir = path.join(dir, 'journal');
  fs.mkdirSync(privateDir); fs.mkdirSync(journalDir);
  return { dir, privateDir, journalDir, dbPath: path.join(privateDir, 'synthetic.db'), approvalPath: path.join(dir, 'approval.json') };
}
type Fixture = ReturnType<typeof caseDir>;
function createDb(f: Fixture, statuses: { status: string; created: number }[] = []) {
  const db = new DatabaseSync(f.dbPath);
  try {
    db.exec(schema!);
    for (const row of statuses) db.prepare('INSERT INTO sync_outbox(operation,paste_id,epoch,version,created_at,status) VALUES(?,?,?,?,?,?)')
      .run('DELETE', 'invented-synthetic', 1, 1, row.created, row.status);
  } finally { db.close(); }
}
function approvalFor(f: Fixture, overrides: Partial<OwnerApproval> = {}): OwnerApproval {
  return { kind: 'LOCAL_OPERATOR_ATTESTED_APPROVAL', approvalId: randomUUID(), operation: 'DELETE_DONE_OUTBOX',
    scope: 'ONE_OFFLINE_LOCAL_COPY', replayPolicy: 'ONE_TIME_DESTRUCTIVE',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(), approvedDatabasePath: f.dbPath,
    privateDirectoryPath: f.privateDir, journalDirectoryPath: f.journalDir,
    cutoffTimestamp: 100, batchLimit: 2, maxTotalRows: 3, maxTotalBatches: 2, ...overrides };
}
function saveApproval(f: Fixture, approval: OwnerApproval) {
  fs.writeFileSync(f.approvalPath, JSON.stringify(approval), { mode: 0o600, flag: 'wx' });
}
function ids(f: Fixture) {
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try { return db.prepare('SELECT sequence_id AS id,status,created_at AS created FROM main.sync_outbox ORDER BY sequence_id').all() as { id: number; status: string; created: number }[]; }
  finally { db.close(); }
}
function child(f: Fixture, boundary = 'NONE', mode = 'single') {
  return spawnSync(process.execPath, [childScript, f.approvalPath, f.journalDir, boundary, mode], {
    env: { ...process.env, STAGE102_TEST_ROOT: ROOT! }, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
}

describe.skipIf(ROOT === undefined)('Stage 102 disposable Windows file-backed cleanup', () => {
  it('opens the exact private target read-only for dry run and deletes only eligible rows with explicit approval', () => {
    const f = caseDir();
    createDb(f, [{ status: 'DONE', created: 1 }, { status: 'PENDING', created: 1 },
      { status: 'DONE', created: 100 }, { status: 'DONE', created: 2 }]);
    const approval = approvalFor(f); saveApproval(f, approval);
    const before = ids(f);
    const dry = runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: true });
    expect(dry).toMatchObject({ outcome: 'DRY_RUN', candidateIds: [1, 4], deletedCount: 0 });
    expect(ids(f)).toEqual(before);
    const done = runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false });
    expect(done).toMatchObject({ outcome: 'COMMITTED', candidateIds: [1, 4], deletedIds: [1, 4], deletedCount: 2, approvalId: approval.approvalId });
    expect(done.journalPath).toBeTruthy();
    expect(ids(f).map(r => r.id)).toEqual([2, 3]);
    expect(fs.existsSync(path.join(f.journalDir, `approval-${approval.approvalId}.claim`))).toBe(true);
    expect(inspectInterruptedJournal(fs.readFileSync(done.journalPath!, 'utf8'))).toMatchObject({ complete: true, outcome: 'COMMITTED', candidateIds: [1, 4] });
  });
  it('rejects missing mode, missing and expired approval, wrong target and excessive limits', () => {
    const f = caseDir(); createDb(f, [{ status: 'DONE', created: 1 }]);
    const before = ids(f);
    expect(() => (runApprovedOutboxCleanup as any)(f.approvalPath, f.journalDir)).toThrow();
    expect(() => runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false })).toThrow();
    expect(ids(f)).toEqual(before);
    const wrong = approvalFor(f, { approvedDatabasePath: path.join(f.privateDir, 'other.db') });
    saveApproval(f, wrong);
    expect(() => runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false })).toThrow();
    expect(ids(f)).toEqual(before);
    const expired = caseDir(); createDb(expired, [{ status: 'DONE', created: 1 }]);
    saveApproval(expired, approvalFor(expired, { expiresAt: '2020-01-01T00:00:00.000Z' }));
    expect(() => runApprovedOutboxCleanup(expired.approvalPath, expired.journalDir, { dryRun: false })).toThrow();
    expect(ids(expired)).toHaveLength(1);
    const excessive = caseDir(); createDb(excessive, [{ status: 'DONE', created: 1 }]);
    saveApproval(excessive, approvalFor(excessive));
    expect(() => runApprovedOutboxCleanup(excessive.approvalPath, excessive.journalDir,
      { dryRun: false, requestedBatchLimit: 3 })).toThrow();
    expect(() => runApprovedOutboxCleanupUntilExhausted(excessive.approvalPath, excessive.journalDir,
      { dryRun: false, requestedMaxBatches: 3 })).toThrow();
    expect(ids(excessive)).toHaveLength(1);
  });
  it('rejects replay and claim-creation failure before DELETE', () => {
    const f = caseDir(); createDb(f, [{ status: 'DONE', created: 1 }, { status: 'DONE', created: 2 }]);
    const approval = approvalFor(f); saveApproval(f, approval);
    const first = runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false });
    expect(first.outcome).toBe('COMMITTED');
    const after = ids(f);
    const replay = runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false });
    expect(replay).toMatchObject({ outcome: 'REJECTED', deletedCount: 0, errorCode: 'APPROVAL_REUSED_OR_CLAIM_FAILED' });
    expect(ids(f)).toEqual(after);
    const blocked = caseDir(); createDb(blocked, [{ status: 'DONE', created: 1 }]);
    const blockedApproval = approvalFor(blocked); saveApproval(blocked, blockedApproval);
    fs.writeFileSync(path.join(blocked.journalDir, `approval-${blockedApproval.approvalId}.claim`), 'synthetic existing claim');
    const result = runApprovedOutboxCleanup(blocked.approvalPath, blocked.journalDir, { dryRun: false });
    expect(result).toMatchObject({ outcome: 'REJECTED', deletedCount: 0, errorCode: 'APPROVAL_REUSED_OR_CLAIM_FAILED' });
    expect(ids(blocked)).toHaveLength(1);
  });
  it('enforces total rows and batches on actual file-backed cleanup', () => {
    const f = caseDir(); createDb(f, Array.from({ length: 6 }, () => ({ status: 'DONE', created: 1 })));
    const approval = approvalFor(f); saveApproval(f, approval);
    const result = runApprovedOutboxCleanupUntilExhausted(f.approvalPath, f.journalDir, { dryRun: false });
    expect(result.confirmedDeleted).toBe(3);
    expect(result.results.map(r => r.deletedCount)).toEqual([2, 1]);
    expect(result.results.every(r => r.outcome === 'COMMITTED' && r.journalPath && fs.existsSync(r.journalPath))).toBe(true);
    expect(ids(f).map(r => r.id)).toEqual([4, 5, 6]);
    const batchBounded = caseDir(); createDb(batchBounded, Array.from({ length: 6 }, () => ({ status: 'DONE', created: 1 })));
    saveApproval(batchBounded, approvalFor(batchBounded, { maxTotalRows: 10 }));
    const second = runApprovedOutboxCleanupUntilExhausted(batchBounded.approvalPath, batchBounded.journalDir, { dryRun: false });
    expect(second.confirmedDeleted).toBe(4);
    expect(second.results).toHaveLength(2);
    expect(ids(batchBounded).map(r => r.id)).toEqual([5, 6]);
  });
  it('confirms zero for an empty eligible set and fails closed on schema drift', () => {
    const empty = caseDir(); createDb(empty, [{ status: 'PENDING', created: 1 }]);
    saveApproval(empty, approvalFor(empty));
    const result = runApprovedOutboxCleanup(empty.approvalPath, empty.journalDir, { dryRun: false });
    expect(result).toMatchObject({ outcome: 'NO_ELIGIBLE_ROWS', deletedCount: 0, deletedIds: [] });
    expect(ids(empty)).toHaveLength(1);
    const drift = caseDir(); createDb(drift, [{ status: 'DONE', created: 1 }]);
    const db = new DatabaseSync(drift.dbPath); try { db.exec('CREATE INDEX extra_idx ON sync_outbox(epoch)'); } finally { db.close(); }
    saveApproval(drift, approvalFor(drift));
    const failed = runApprovedOutboxCleanup(drift.approvalPath, drift.journalDir, { dryRun: false });
    expect(failed).toMatchObject({ outcome: 'ROLLED_BACK', deletedCount: 0, errorCode: 'OUTBOX_INDEX_MISMATCH' });
    expect(ids(drift)).toHaveLength(1);
  });
  it('rejects attached databases and temporary shadowing on a file-backed connection', () => {
    const f = caseDir(); createDb(f);
    const db = new DatabaseSync(f.dbPath, { readOnly: true });
    try {
      db.exec("ATTACH DATABASE ':memory:' AS other");
      expect(() => assertExactOutboxSchema(db)).toThrow();
      db.exec('DETACH DATABASE other');
    } finally { db.close(); }
    const tempDb = new DatabaseSync(f.dbPath);
    try { tempDb.exec('CREATE TEMP TABLE sync_outbox(id INTEGER)'); expect(() => assertExactOutboxSchema(tempDb)).toThrow(); }
    finally { tempDb.close(); }
  });
  it('rejects relative paths, hard links and link or junction aliases when supported', () => {
    const f = caseDir(); createDb(f, [{ status: 'DONE', created: 1 }]);
    const before = ids(f);
    const relative = approvalFor(f, { approvedDatabasePath: 'synthetic.db' });
    saveApproval(f, relative);
    expect(() => runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false })).toThrow();
    expect(ids(f)).toEqual(before);
    const linked = caseDir(); createDb(linked, [{ status: 'DONE', created: 1 }]);
    const hardlink = path.join(linked.privateDir, 'other-name.db');
    try {
      fs.linkSync(linked.dbPath, hardlink);
      saveApproval(linked, approvalFor(linked));
      expect(() => runApprovedOutboxCleanup(linked.approvalPath, linked.journalDir, { dryRun: false })).toThrow();
      expect(ids(linked)).toHaveLength(1);
    } catch (err) {
      if (!fs.existsSync(hardlink)) console.log('HARDLINK_NOT_TESTED: filesystem denied creation'); else throw err;
    }
    for (const kind of ['file', 'junction'] as const) {
      const alias = caseDir(); createDb(alias, [{ status: 'DONE', created: 1 }]);
      const aliasPath = kind === 'file' ? path.join(alias.privateDir, 'alias.db') : path.join(alias.dir, 'alias-dir');
      try {
        fs.symlinkSync(kind === 'file' ? alias.dbPath : alias.privateDir, aliasPath, kind);
        const approved = approvalFor(alias, { approvedDatabasePath: kind === 'file' ? aliasPath : path.join(aliasPath, 'synthetic.db'),
          privateDirectoryPath: kind === 'file' ? alias.privateDir : aliasPath });
        saveApproval(alias, approved);
        expect(() => runApprovedOutboxCleanup(alias.approvalPath, alias.journalDir, { dryRun: false })).toThrow();
        expect(ids(alias)).toHaveLength(1);
      } catch (err) {
        if (!fs.existsSync(aliasPath)) console.log(`${kind.toUpperCase()}_LINK_NOT_TESTED: Windows denied creation`); else throw err;
      }
    }
  });
  it('rejects a deliberately broad ACL on a disposable target directory', () => {
    const f = caseDir(); createDb(f, [{ status: 'DONE', created: 1 }]); saveApproval(f, approvalFor(f));
    try { execFileSync('icacls.exe', [f.privateDir, '/grant', '*S-1-5-32-545:(RX)'], { stdio: 'ignore' }); }
    catch { console.log('BROAD_ACL_NOT_TESTED: icacls could not modify the disposable directory'); return; }
    expect(() => runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false })).toThrow();
    expect(ids(f)).toHaveLength(1);
  });
  it('honors a real competing SQLite writer and changed eligibility before acquisition', () => {
    const busy = caseDir(); createDb(busy, [{ status: 'DONE', created: 1 }]); saveApproval(busy, approvalFor(busy));
    const holder = new DatabaseSync(busy.dbPath);
    try {
      holder.exec('BEGIN IMMEDIATE');
      const result = runApprovedOutboxCleanup(busy.approvalPath, busy.journalDir, { dryRun: false });
      expect(result).toMatchObject({ outcome: 'ROLLED_BACK', deletedCount: 0 });
      expect(ids(busy)).toHaveLength(1);
    } finally { holder.exec('ROLLBACK'); holder.close(); }
    const changed = caseDir(); createDb(changed, [{ status: 'DONE', created: 1 }]); saveApproval(changed, approvalFor(changed));
    const writer = new DatabaseSync(changed.dbPath);
    try { writer.exec("UPDATE sync_outbox SET status='PENDING' WHERE sequence_id=1"); } finally { writer.close(); }
    const result = runApprovedOutboxCleanup(changed.approvalPath, changed.journalDir, { dryRun: false });
    expect(result).toMatchObject({ outcome: 'NO_ELIGIBLE_ROWS', deletedCount: 0 });
    expect(ids(changed)).toMatchObject([{ id: 1, status: 'PENDING' }]);
  });
  it('runs a fresh synthetic cleanup in an independent child process', () => {
    const f = caseDir(); createDb(f, [{ status: 'DONE', created: 1 }]); saveApproval(f, approvalFor(f));
    const result = child(f);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ outcome: 'COMMITTED', deleted: 1 });
    expect(ids(f)).toHaveLength(0);
  });
  it.each([
    ['AFTER_PREPARED', 1, 'UNKNOWN'],
    ['AFTER_DELETE_STARTED', 1, 'UNKNOWN'],
    ['AFTER_DELETE_RETURNED', 1, 'UNKNOWN'],
    ['BEFORE_COMMIT', 1, 'UNKNOWN'],
    ['AFTER_COMMIT', 0, 'UNKNOWN'],
    ['AFTER_COMMIT_CONFIRMED', 0, 'COMMITTED'],
  ])('recovers the durable record after child termination at %s', (boundary, remaining, outcome) => {
    const f = caseDir(); createDb(f, [{ status: 'DONE', created: 1 }]); const approval = approvalFor(f); saveApproval(f, approval);
    const killed = child(f, boundary);
    expect(killed.status, killed.stderr).toBe(77);
    expect(ids(f)).toHaveLength(remaining);
    const journals = fs.readdirSync(f.journalDir).filter(name => name.endsWith('.jsonl'));
    expect(journals).toHaveLength(1);
    expect(inspectInterruptedJournal(fs.readFileSync(path.join(f.journalDir, journals[0]), 'utf8')).outcome).toBe(outcome);
    expect(fs.existsSync(path.join(f.journalDir, `approval-${approval.approvalId}.claim`))).toBe(true);
    expect(child(f).stdout).toContain('REJECTED');
    expect(ids(f)).toHaveLength(remaining);
  });
  it('records first committed batch after termination between batches without replay', () => {
    const f = caseDir(); createDb(f, Array.from({ length: 3 }, () => ({ status: 'DONE', created: 1 }))); saveApproval(f, approvalFor(f));
    const killed = child(f, 'AFTER_COMMIT_CONFIRMED', 'multi');
    expect(killed.status, killed.stderr).toBe(77);
    expect(ids(f).map(r => r.id)).toEqual([3]);
    const journals = fs.readdirSync(f.journalDir).filter(name => name.endsWith('.jsonl'));
    expect(journals).toHaveLength(1);
    expect(inspectInterruptedJournal(fs.readFileSync(path.join(f.journalDir, journals[0]), 'utf8'))).toMatchObject({ complete: true, outcome: 'COMMITTED', candidateIds: [1, 2] });
    expect(child(f).stdout).toContain('REJECTED');
    expect(ids(f).map(r => r.id)).toEqual([3]);
  });
  it('reconciles a committed run by exact IDs using a separate one-time read-only approval', () => {
    const f = caseDir(); createDb(f, [{ status: 'DONE', created: 1 }, { status: 'PENDING', created: 1 }]);
    const approval = approvalFor(f); saveApproval(f, approval);
    const done = runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false });
    expect(done.outcome).toBe('COMMITTED');
    const first = JSON.parse(fs.readFileSync(done.journalPath!, 'utf8').split('\n')[0]);
    while (Date.now() <= Date.parse(first.at)) { /* ensure issuedAt follows journal record */ }
    const recordPath = path.join(f.dir, 'reconcile.json');
    fs.writeFileSync(recordPath, JSON.stringify({ kind: 'LOCAL_OPERATOR_ATTESTED_RECONCILIATION',
      approvalId: randomUUID(), originalRunId: done.runId, originalApprovalId: approval.approvalId,
      operation: 'READ_ONLY_RECONCILE', scope: 'EXACT_RUN_IDS_ONLY', replayPolicy: 'ONE_TIME',
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      approvedDatabasePath: f.dbPath, privateDirectoryPath: f.privateDir, journalDirectoryPath: f.journalDir }));
    expect(reconcileApprovedInterruptedRun(recordPath, f.journalDir, done.journalPath!)).toMatchObject({
      journalComplete: true, recordedOutcome: 'COMMITTED', present: [], absent: [1],
    });
    expect(() => reconcileApprovedInterruptedRun(recordPath, f.journalDir, done.journalPath!)).toThrow();
    expect(ids(f).map(r => r.id)).toEqual([2]);
  });
  it('rejects missing, expired and mismatched reconciliation records without data changes', () => {
    const f = caseDir(); createDb(f, [{ status: 'DONE', created: 1 }]); const approval = approvalFor(f); saveApproval(f, approval);
    const done = runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false });
    expect(done.outcome).toBe('COMMITTED');
    const journal = done.journalPath!;
    expect(() => reconcileApprovedInterruptedRun(path.join(f.dir, 'missing.json'), f.journalDir, journal)).toThrow();
    expect(() => reconcileApprovedInterruptedRun(f.approvalPath, f.journalDir, journal)).toThrow();
    const first = JSON.parse(fs.readFileSync(journal, 'utf8').split('\n')[0]);
    const base = { kind: 'LOCAL_OPERATOR_ATTESTED_RECONCILIATION', approvalId: randomUUID(),
      originalRunId: done.runId, originalApprovalId: approval.approvalId,
      operation: 'READ_ONLY_RECONCILE', scope: 'EXACT_RUN_IDS_ONLY', replayPolicy: 'ONE_TIME',
      issuedAt: new Date(Date.parse(first.at) + 1).toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      approvedDatabasePath: f.dbPath, privateDirectoryPath: f.privateDir, journalDirectoryPath: f.journalDir };
    for (const [name, override] of Object.entries({ expired: { expiresAt: '2020-01-01T00:00:00.000Z' },
      wrongRun: { originalRunId: randomUUID() }, wrongApproval: { originalApprovalId: randomUUID() },
      wrongTarget: { approvedDatabasePath: path.join(f.privateDir, 'other.db') } })) {
      const file = path.join(f.dir, `${name}.json`); fs.writeFileSync(file, JSON.stringify({ ...base, ...override, approvalId: randomUUID() }));
      expect(() => reconcileApprovedInterruptedRun(file, f.journalDir, journal)).toThrow();
    }
    expect(ids(f)).toHaveLength(0);
  });
  it('rejects missing target, unexpected trigger and unexpected column before deletion', () => {
    const missing = caseDir(); saveApproval(missing, approvalFor(missing));
    expect(() => runApprovedOutboxCleanup(missing.approvalPath, missing.journalDir, { dryRun: false })).toThrow();
    for (const sql of ['CREATE TRIGGER synthetic_trigger AFTER INSERT ON sync_outbox BEGIN SELECT 1; END',
      'ALTER TABLE sync_outbox ADD COLUMN synthetic_column TEXT']) {
      const f = caseDir(); createDb(f, [{ status: 'DONE', created: 1 }]);
      const db = new DatabaseSync(f.dbPath); try { db.exec(sql); } finally { db.close(); }
      saveApproval(f, approvalFor(f));
      expect(runApprovedOutboxCleanup(f.approvalPath, f.journalDir, { dryRun: false })).toMatchObject({ outcome: 'ROLLED_BACK', deletedCount: 0 });
      expect(ids(f)).toHaveLength(1);
    }
  });
  it('serializes two independent cleanup processes on one approval and target', async () => {
    const f = caseDir(); createDb(f, Array.from({ length: 4 }, () => ({ status: 'DONE', created: 1 }))); saveApproval(f, approvalFor(f));
    const launch = () => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const p = spawn(process.execPath, [childScript, f.approvalPath, f.journalDir, 'NONE', 'single'],
        { env: { ...process.env, STAGE102_TEST_ROOT: ROOT! }, windowsHide: true });
      let stdout = '', stderr = ''; p.stdout.on('data', b => { stdout += b.toString(); });
      p.stderr.on('data', b => { stderr += b.toString(); });
      p.on('close', status => resolve({ status, stdout, stderr }));
    });
    const results = await Promise.all([launch(), launch()]);
    const outcomes = results.map(r => JSON.parse(r.stdout));
    expect(outcomes.filter(r => r.outcome === 'COMMITTED')).toHaveLength(1);
    expect(outcomes.filter(r => r.outcome === 'REJECTED' ||
      (r.outcome === 'THREW' && r.code === 'TARGET_REPLACED'))).toHaveLength(1);
    expect(ids(f).map(r => r.id)).toEqual([3, 4]);
  }, 30_000);
});
