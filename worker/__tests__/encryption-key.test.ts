import { describe, it, expect } from 'vitest';
import { encryptContent, decryptContent } from '../utils/crypto';

describe('APP_ENCRYPTION_KEY Validation', () => {
  const content = 'test payload';

  it('PASS: valid 64-character lowercase hex', async () => {
    const key = '0'.repeat(64);
    const encrypted = await encryptContent(content, key);
    expect(encrypted.startsWith('$v1$')).toBe(true);
    const decrypted = await decryptContent(encrypted, key);
    expect(decrypted).toBe(content);
  });

  it('PASS: valid 64-character uppercase hex', async () => {
    const key = 'A'.repeat(64);
    const encrypted = await encryptContent(content, key);
    expect(encrypted.startsWith('$v1$')).toBe(true);
    const decrypted = await decryptContent(encrypted, key);
    expect(decrypted).toBe(content);
  });

  it('PASS: valid mixed-case hex', async () => {
    const key = '0123456789abcdef0123456789ABCDEF'.repeat(2);
    const encrypted = await encryptContent(content, key);
    expect(encrypted.startsWith('$v1$')).toBe(true);
    const decrypted = await decryptContent(encrypted, key);
    expect(decrypted).toBe(content);
  });

  it('FAIL: undefined/missing key', async () => {
    // @ts-ignore
    await expect(encryptContent(content, undefined)).rejects.toThrow('APP_ENCRYPTION_KEY is misconfigured.');
  });

  it('FAIL: empty string', async () => {
    await expect(encryptContent(content, '')).rejects.toThrow('APP_ENCRYPTION_KEY is misconfigured.');
  });

  it('FAIL: 63 characters', async () => {
    const key = '0'.repeat(63);
    await expect(encryptContent(content, key)).rejects.toThrow('APP_ENCRYPTION_KEY is misconfigured.');
  });

  it('FAIL: 65 characters', async () => {
    const key = '0'.repeat(65);
    await expect(encryptContent(content, key)).rejects.toThrow('APP_ENCRYPTION_KEY is misconfigured.');
  });

  it('FAIL: non-hex character Z', async () => {
    const key = '0'.repeat(63) + 'Z';
    await expect(encryptContent(content, key)).rejects.toThrow('APP_ENCRYPTION_KEY is misconfigured.');
  });

  it('FAIL: non-hex character G', async () => {
    const key = '0'.repeat(63) + 'G';
    await expect(encryptContent(content, key)).rejects.toThrow('APP_ENCRYPTION_KEY is misconfigured.');
  });

  it('FAIL: whitespace', async () => {
    const key = '0'.repeat(63) + ' ';
    await expect(encryptContent(content, key)).rejects.toThrow('APP_ENCRYPTION_KEY is misconfigured.');
  });

  it('FAIL: punctuation', async () => {
    const key = '0'.repeat(63) + '-';
    await expect(encryptContent(content, key)).rejects.toThrow('APP_ENCRYPTION_KEY is misconfigured.');
  });

  it('FAIL: 64 characters containing one invalid character in middle', async () => {
    const key = '0'.repeat(31) + 'Z' + '0'.repeat(32);
    await expect(encryptContent(content, key)).rejects.toThrow('APP_ENCRYPTION_KEY is misconfigured.');
  });
});
