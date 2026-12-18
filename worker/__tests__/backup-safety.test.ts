import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { encryptFile, decryptFile } = require('../../scripts/dr/backup-crypto.cjs');
const { checkBackupAge, pruneLocalBackups, sha256File } = require('../../scripts/dr/backup-runner.cjs');

describe('Stage 18A: DR Backup Safety & Invariant Tests', () => {
  let tmpDir: string;
  const testPassword = 'test-safety-passphrase-2026';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'txtli-safety-test-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  it('Check 4: Prohibits overwriting existing encrypted backup files', async () => {
    const rawFile = path.join(tmpDir, 'test.dump');
    const encFile = path.join(tmpDir, 'test.dump.enc');
    fs.writeFileSync(rawFile, 'Sample database content');
    fs.writeFileSync(encFile, 'Pre-existing sensitive encrypted file');

    // Attempting to encrypt into an existing file MUST throw
    await expect(encryptFile(rawFile, encFile, testPassword)).rejects.toThrow(/Output file already exists.*Overwrites are forbidden/);

    // Existing file content must be preserved untouched
    expect(fs.readFileSync(encFile, 'utf8')).toBe('Pre-existing sensitive encrypted file');
  });

  it('Check 4: Prohibits overwriting existing decrypted files', async () => {
    const rawFile = path.join(tmpDir, 'test.dump');
    const encFile = path.join(tmpDir, 'test.dump.enc');
    const decFile = path.join(tmpDir, 'restored.dump');
    fs.writeFileSync(rawFile, 'Sample database content');
    await encryptFile(rawFile, encFile, testPassword);

    fs.writeFileSync(decFile, 'Pre-existing file at restoration path');

    await expect(decryptFile(encFile, decFile, testPassword, false)).rejects.toThrow(/Output file already exists.*Overwrites are forbidden/);
    expect(fs.readFileSync(decFile, 'utf8')).toBe('Pre-existing file at restoration path');
  });

  it('Check 6: AEAD verify dryRun succeeds on valid file without touching disk', async () => {
    const rawFile = path.join(tmpDir, 'test.dump');
    const encFile = path.join(tmpDir, 'test.dump.enc');
    fs.writeFileSync(rawFile, 'Table data pastes and state');
    await encryptFile(rawFile, encFile, testPassword);

    const result = await decryptFile(encFile, null, testPassword, true);
    expect(result.verified).toBe(true);
    expect(result.outputPath).toBeNull();
  });

  it('Check 7: SHA-256 calculation matches crypto digest', () => {
    const testFile = path.join(tmpDir, 'digest_test.txt');
    fs.writeFileSync(testFile, 'Hello Txtli DR 2026');
    const sha = sha256File(testFile);
    expect(sha).toBe('409b58758b5fb2957fdf266fc88021f839dc00005ac9cc32747bbde23e8a6d7c');
  });

  it('Check 10: Retention pruning preserves unrelated files and keeps newest 7 backups', () => {
    // 1. Create unrelated files in the backup directory
    const unrelated1 = path.join(tmpDir, 'latest-manifest.json');
    const unrelated2 = path.join(tmpDir, 'README.txt');
    const unrelated3 = path.join(tmpDir, 'arbitrary_data.dump.enc'); // does not start with txtli_prod_backup_
    fs.writeFileSync(unrelated1, '{"status":"KEEP"}');
    fs.writeFileSync(unrelated2, 'Do not touch');
    fs.writeFileSync(unrelated3, 'Foreign file');

    // 2. Create 10 mock Txtli production backups with staggered timestamps
    const now = Date.now();
    for (let i = 1; i <= 10; i++) {
      const baseName = `txtli_prod_backup_2026110${i}_120000`;
      const encPath = path.join(tmpDir, `${baseName}.dump.enc`);
      const manifestPath = path.join(tmpDir, `${baseName}.manifest.json`);
      fs.writeFileSync(encPath, `Encrypted dump ${i}`);
      fs.writeFileSync(manifestPath, `{"id": ${i}}`);

      // Set explicit mtime (i=1 oldest, i=10 newest)
      const time = new Date(now + i * 1000);
      fs.utimesSync(encPath, time, time);
      fs.utimesSync(manifestPath, time, time);
    }

    // 3. Execute pruning (keeps 7 newest)
    const pruneReport = pruneLocalBackups(7, tmpDir);

    expect(pruneReport.retained.length).toBe(7);
    expect(pruneReport.pruned.length).toBe(3);

    // Oldest 3 (i=1, 2, 3) must be deleted
    expect(fs.existsSync(path.join(tmpDir, 'txtli_prod_backup_20261101_120000.dump.enc'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'txtli_prod_backup_20261101_120000.manifest.json'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'txtli_prod_backup_20261102_120000.dump.enc'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'txtli_prod_backup_20261103_120000.dump.enc'))).toBe(false);

    // Newest 7 (i=4..10) must be preserved
    for (let i = 4; i <= 10; i++) {
      expect(fs.existsSync(path.join(tmpDir, `txtli_prod_backup_2026110${i}_120000.dump.enc`))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, `txtli_prod_backup_2026110${i}_120000.manifest.json`))).toBe(true);
    }

    // Unrelated files must remain untouched
    expect(fs.existsSync(unrelated1)).toBe(true);
    expect(fs.existsSync(unrelated2)).toBe(true);
    expect(fs.existsSync(unrelated3)).toBe(true);
  });
});
