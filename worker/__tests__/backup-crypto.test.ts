import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { encryptFile, decryptFile, HEADER_LEN } = require('../../scripts/dr/backup-crypto.cjs');

describe('Backup Authenticated Encryption (AES-256-GCM)', () => {
  let tmpDir: string;
  let samplePlainPath: string;
  let sampleEncPath: string;
  let sampleDecPath: string;

  const sampleData = 'Txtli Production Database Dump Simulation - Row Count: 42 - Pastes: Valid';
  const testPassword = 'test-dr-super-secret-passphrase-2026';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'txtli-backup-test-'));
    samplePlainPath = path.join(tmpDir, 'sample.dump');
    sampleEncPath = path.join(tmpDir, 'sample.dump.enc');
    sampleDecPath = path.join(tmpDir, 'sample_restored.dump');
    fs.writeFileSync(samplePlainPath, sampleData, 'utf8');
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  it('successfully encrypts and decrypts with authenticated integrity', async () => {
    const encResult = await encryptFile(samplePlainPath, sampleEncPath, testPassword);
    expect(fs.existsSync(sampleEncPath)).toBe(true);
    expect(encResult.bytesWritten).toBeGreaterThan(HEADER_LEN);

    const decResult = await decryptFile(sampleEncPath, sampleDecPath, testPassword, false);
    expect(decResult.verified).toBe(true);
    expect(fs.existsSync(sampleDecPath)).toBe(true);

    const restoredData = fs.readFileSync(sampleDecPath, 'utf8');
    expect(restoredData).toBe(sampleData);
  });

  it('rejects decryption when an incorrect password is supplied', async () => {
    await encryptFile(samplePlainPath, sampleEncPath, testPassword);

    await expect(
      decryptFile(sampleEncPath, sampleDecPath, 'wrong-password-attempt', false)
    ).rejects.toThrow(/AUTHENTICATION FAILED/);

    expect(fs.existsSync(sampleDecPath)).toBe(false);
  });

  it('rejects decryption when ciphertext is tampered or corrupted by 1 bit', async () => {
    await encryptFile(samplePlainPath, sampleEncPath, testPassword);

    const encBytes = fs.readFileSync(sampleEncPath);
    // Tamper with the last byte of ciphertext
    encBytes[encBytes.length - 1] ^= 0x01;
    fs.writeFileSync(sampleEncPath, encBytes);

    await expect(
      decryptFile(sampleEncPath, sampleDecPath, testPassword, false)
    ).rejects.toThrow(/AUTHENTICATION FAILED/);

    expect(fs.existsSync(sampleDecPath)).toBe(false);
  });

  it('rejects decryption when authentication tag in header is corrupted', async () => {
    await encryptFile(samplePlainPath, sampleEncPath, testPassword);

    const encBytes = fs.readFileSync(sampleEncPath);
    // Header layout: Magic (0..7), Version (8), Salt (9..24), IV (25..36), Tag (37..52)
    // Tamper with byte 40 (inside tag)
    encBytes[40] ^= 0xff;
    fs.writeFileSync(sampleEncPath, encBytes);

    await expect(
      decryptFile(sampleEncPath, sampleDecPath, testPassword, false)
    ).rejects.toThrow(/AUTHENTICATION FAILED/);

    expect(fs.existsSync(sampleDecPath)).toBe(false);
  });

  it('rejects files with invalid magic signature', async () => {
    await encryptFile(samplePlainPath, sampleEncPath, testPassword);

    const encBytes = fs.readFileSync(sampleEncPath);
    encBytes[0] = 0x58; // Replace 'T' with 'X'
    fs.writeFileSync(sampleEncPath, encBytes);

    await expect(
      decryptFile(sampleEncPath, sampleDecPath, testPassword, false)
    ).rejects.toThrow(/Corrupted header: Magic signature mismatch/);
  });

  it('rejects truncated files shorter than header length', async () => {
    const truncatedPath = path.join(tmpDir, 'truncated.enc');
    fs.writeFileSync(truncatedPath, Buffer.from('SHORT_FILE'));

    await expect(
      decryptFile(truncatedPath, sampleDecPath, testPassword, false)
    ).rejects.toThrow(/smaller than required header/);
  });

  it('successfully executes dryRun verification without writing output file', async () => {
    await encryptFile(samplePlainPath, sampleEncPath, testPassword);

    const verifyResult = await decryptFile(sampleEncPath, null, testPassword, true);
    expect(verifyResult.verified).toBe(true);
    expect(verifyResult.outputPath).toBeNull();
  });
});
