#!/usr/bin/env node
/**
 * Txtli Disaster Recovery - Authenticated Backup Encryption Utility
 * Algorithm: AES-256-GCM with PBKDF2 (HMAC-SHA256, 600,000 iterations)
 * 
 * Wire Format:
 * [Magic: 8 bytes 'TXTLIBKP']
 * [Version: 1 byte 0x01]
 * [Salt: 16 bytes]
 * [IV: 12 bytes]
 * [Auth Tag: 16 bytes]
 * [Ciphertext: N bytes]
 * 
 * Tag is stored in header for constant-offset retrieval and immediate AEAD setup.
 */

const fs = require('fs');
const crypto = require('crypto');
const readline = require('readline');

const MAGIC = Buffer.from('TXTLIBKP', 'ascii'); // 8 bytes
const VERSION = 0x01; // 1 byte
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + 1 + SALT_LEN + IV_LEN + TAG_LEN; // 8 + 1 + 16 + 12 + 16 = 53 bytes
const PBKDF2_ITERATIONS = 600000;
const KEY_LEN = 32;

function deriveKey(password, salt) {
  return crypto.pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, KEY_LEN, 'sha256');
}

function promptPassword(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr // prompt on stderr so stdout can be piped if needed
    });
    // In node, simple hidden prompt
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function getPassword(cliArg) {
  if (cliArg) return cliArg;
  if (process.env.TXTLI_BACKUP_KEY) return process.env.TXTLI_BACKUP_KEY;
  return await promptPassword('Enter Backup Encryption Key: ');
}

/**
 * Encrypt a file using AES-256-GCM.
 * Computes tag, then writes [Header + Tag + Ciphertext].
 */
async function encryptFile(inputPath, outputPath, password) {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input file not found: ${inputPath}`);
  }
  if (fs.existsSync(outputPath)) {
    throw new Error(`Output file already exists: ${outputPath}. Overwrites are forbidden.`);
  }

  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(password, salt);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  // We read and encrypt
  // To avoid buffering huge multi-GB files in memory, we stream into a temporary ciphertext file,
  // then prepend the 53-byte header containing the tag.
  const tempCipherPath = `${outputPath}.tmp_cipher_${Date.now()}`;
  const inputStream = fs.createReadStream(inputPath);
  const tempCipherStream = fs.createWriteStream(tempCipherPath);

  await new Promise((resolve, reject) => {
    inputStream.pipe(cipher).pipe(tempCipherStream)
      .on('finish', resolve)
      .on('error', reject);
  });

  const tag = cipher.getAuthTag();

  // Write header: MAGIC + VERSION + Salt + IV + Tag
  const header = Buffer.concat([
    MAGIC,
    Buffer.from([VERSION]),
    salt,
    iv,
    tag
  ]);

  const outputStream = fs.createWriteStream(outputPath);
  outputStream.write(header);

  const readTempStream = fs.createReadStream(tempCipherPath);
  await new Promise((resolve, reject) => {
    readTempStream.pipe(outputStream)
      .on('finish', resolve)
      .on('error', reject);
  });

  // Clean up temp ciphertext file
  try { fs.unlinkSync(tempCipherPath); } catch (_) {}

  const stats = fs.statSync(outputPath);
  return {
    outputPath,
    bytesWritten: stats.size,
    saltHex: salt.toString('hex'),
    ivHex: iv.toString('hex'),
    tagHex: tag.toString('hex')
  };
}

/**
 * Decrypt a file encrypted with encryptFile.
 * Verifies magic, version, salt, IV, tag.
 * Aborts and deletes output file if authentication fails.
 */
async function decryptFile(inputPath, outputPath, password, dryRun = false) {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input file not found: ${inputPath}`);
  }
  if (!dryRun && outputPath && fs.existsSync(outputPath)) {
    throw new Error(`Output file already exists: ${outputPath}. Overwrites are forbidden.`);
  }

  const fileSize = fs.statSync(inputPath).size;
  if (fileSize < HEADER_LEN) {
    throw new Error(`Invalid backup file: file size (${fileSize} bytes) is smaller than required header (${HEADER_LEN} bytes).`);
  }

  // Read header
  const fd = fs.openSync(inputPath, 'r');
  const headerBuf = Buffer.alloc(HEADER_LEN);
  fs.readSync(fd, headerBuf, 0, HEADER_LEN, 0);
  fs.closeSync(fd);

  const magic = headerBuf.subarray(0, 8);
  if (!magic.equals(MAGIC)) {
    throw new Error(`Corrupted header: Magic signature mismatch. Expected '${MAGIC.toString()}', found '${magic.toString()}'.`);
  }

  const version = headerBuf[8];
  if (version !== VERSION) {
    throw new Error(`Unsupported backup format version: 0x${version.toString(16)}. Supported: 0x${VERSION.toString(16)}.`);
  }

  let offset = 9;
  const salt = headerBuf.subarray(offset, offset + SALT_LEN);
  offset += SALT_LEN;
  const iv = headerBuf.subarray(offset, offset + IV_LEN);
  offset += IV_LEN;
  const tag = headerBuf.subarray(offset, offset + TAG_LEN);

  const key = deriveKey(password, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const inputStream = fs.createReadStream(inputPath, { start: HEADER_LEN });
  const outputStream = dryRun ? null : fs.createWriteStream(outputPath);

  let success = false;
  try {
    await new Promise((resolve, reject) => {
      inputStream.on('error', reject);
      decipher.on('error', reject);

      if (dryRun) {
        decipher.on('data', () => {}); // Consume stream to force auth tag check
        decipher.on('end', resolve);
        inputStream.pipe(decipher);
      } else {
        outputStream.on('error', reject);
        outputStream.on('finish', resolve);
        inputStream.pipe(decipher).pipe(outputStream);
      }
    });
    success = true;
  } catch (err) {
    if (!dryRun && outputPath && fs.existsSync(outputPath)) {
      try { fs.unlinkSync(outputPath); } catch (_) {}
    }
    if (err.message.includes('Unsupported state') || err.message.includes('auth') || err.message.includes('cipher')) {
      throw new Error(`AUTHENTICATION FAILED: Incorrect decryption key or corrupted ciphertext / auth tag.`);
    }
    throw err;
  }

  return {
    verified: true,
    dryRun,
    outputPath: dryRun ? null : outputPath
  };
}

// Export functions for testing
module.exports = {
  encryptFile,
  decryptFile,
  deriveKey,
  HEADER_LEN,
  MAGIC,
  VERSION
};

// CLI entrypoint
if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const command = args[0];

    if (!command || !['encrypt', 'decrypt', 'verify'].includes(command)) {
      console.error('Usage:');
      console.error('  node backup-crypto.cjs encrypt <inputFile> <outputFile> [password]');
      console.error('  node backup-crypto.cjs decrypt <inputFile> <outputFile> [password]');
      console.error('  node backup-crypto.cjs verify  <inputFile> [password]');
      console.error('');
      console.error('Password can also be passed via TXTLI_BACKUP_KEY environment variable.');
      process.exit(1);
    }

    try {
      if (command === 'encrypt') {
        const input = args[1];
        const output = args[2];
        const pass = await getPassword(args[3]);
        if (!input || !output) throw new Error('Missing input or output path for encrypt.');
        const result = await encryptFile(input, output, pass);
        console.log(`Encryption successful: ${result.outputPath} (${result.bytesWritten} bytes)`);
      } else if (command === 'decrypt') {
        const input = args[1];
        const output = args[2];
        const pass = await getPassword(args[3]);
        if (!input || !output) throw new Error('Missing input or output path for decrypt.');
        const result = await decryptFile(input, output, pass, false);
        console.log(`Decryption successful: ${result.outputPath}`);
      } else if (command === 'verify') {
        const input = args[1];
        const pass = await getPassword(args[2]);
        if (!input) throw new Error('Missing input path for verify.');
        const result = await decryptFile(input, null, pass, true);
        console.log(`Integrity Verification SUCCESS: Ciphertext and authentication tag match key.`);
      }
    } catch (err) {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    }
  })();
}
