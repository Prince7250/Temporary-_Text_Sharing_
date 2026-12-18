import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { buildSync } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [approvalPath, journalDir, boundary = 'NONE', mode = 'single'] = process.argv.slice(2);
const root = process.env.STAGE102_TEST_ROOT;
if (!root || !approvalPath?.toLowerCase().startsWith(root.toLowerCase() + '\\') ||
    !journalDir?.toLowerCase().startsWith(root.toLowerCase() + '\\')) process.exit(90);
let lastPhase = '';
if (boundary !== 'NONE') {
  const originalWrite = fs.writeSync;
  const originalFsync = fs.fsyncSync;
  fs.writeSync = function (...args) {
    const data = args[1];
    if (Buffer.isBuffer(data)) {
      try { lastPhase = JSON.parse(data.toString('utf8').trim()).phase || ''; } catch { /* claim or other write */ }
    }
    return originalWrite.apply(this, args);
  };
  fs.fsyncSync = function (...args) {
    const result = originalFsync.apply(this, args);
    if (boundary === `AFTER_${lastPhase}`) process.exit(77);
    return result;
  };
  if (boundary === 'BEFORE_COMMIT' || boundary === 'AFTER_COMMIT') {
    const originalExec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'COMMIT' && boundary === 'BEFORE_COMMIT') process.exit(77);
      const result = originalExec.call(this, sql);
      if (sql === 'COMMIT' && boundary === 'AFTER_COMMIT') process.exit(77);
      return result;
    };
  }
  syncBuiltinESMExports();
}
const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'run-outbox-cleanup.ts');
const built = buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', target: 'node26', write: false, logLevel: 'silent', define: { 'import.meta.url': JSON.stringify(pathToFileURL(entry).href) } });
const module = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`);
try {
  const result = mode === 'multi' ? module.runApprovedOutboxCleanupUntilExhausted(approvalPath, journalDir, { dryRun: false }) :
    module.runApprovedOutboxCleanup(approvalPath, journalDir, { dryRun: false });
  process.stdout.write(JSON.stringify({ outcome: result.outcome ?? result.results?.map(r => r.outcome),
    deleted: result.deletedCount ?? result.confirmedDeleted ?? null, code: result.errorCode ?? null }));
} catch (error) {
  process.stdout.write(JSON.stringify({ outcome: 'THREW', code: error?.code ?? 'UNKNOWN' }));
  process.exitCode = 1;
}
