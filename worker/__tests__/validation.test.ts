import { describe, it, expect } from 'vitest';
import { validateContent, validateExpiration, validateId } from '../utils/validation';

describe('validateContent', () => {
  it('rejects non-string content', () => {
    expect(validateContent(123).valid).toBe(false);
    expect(validateContent(null).valid).toBe(false);
    expect(validateContent(undefined).valid).toBe(false);
  });

  it('rejects empty content', () => {
    expect(validateContent('').valid).toBe(false);
    expect(validateContent('   ').valid).toBe(false);
    expect(validateContent('\n\t').valid).toBe(false);
  });

  it('accepts valid content', () => {
    expect(validateContent('Hello world').valid).toBe(true);
    expect(validateContent('a').valid).toBe(true);
  });

  it('rejects oversized content', () => {
    const oversized = 'a'.repeat(1048577);
    expect(validateContent(oversized).valid).toBe(false);
  });

  it('accepts content at the size limit', () => {
    const atLimit = 'a'.repeat(1048576);
    expect(validateContent(atLimit).valid).toBe(true);
  });

  it('treats HTML input as valid text — it is just a string', () => {
    expect(validateContent('<script>alert("XSS")</script>').valid).toBe(true);
    expect(validateContent('<img src=x onerror=alert(1)>').valid).toBe(true);
    expect(validateContent('<b>hello</b>').valid).toBe(true);
  });
});

describe('validateExpiration', () => {
  it('accepts valid expiration values', () => {
    const validValues = ['10m', '1h', '6h', '12h', '1d', '3d', '7d', '30d', 'never'];
    for (const val of validValues) {
      expect(validateExpiration(val).valid).toBe(true);
    }
  });

  it('rejects invalid expiration values', () => {
    expect(validateExpiration('2h').valid).toBe(false);
    expect(validateExpiration('forever').valid).toBe(false);
    expect(validateExpiration('').valid).toBe(false);
    expect(validateExpiration(123).valid).toBe(false);
    expect(validateExpiration(null).valid).toBe(false);
  });

  it('rejects prototype properties as expiration values (prototype-chain defense)', () => {
    const prototypeKeys = ['toString', 'valueOf', 'constructor', '__proto__', 'hasOwnProperty', 'isPrototypeOf'];
    for (const key of prototypeKeys) {
      const res = validateExpiration(key);
      expect(res.valid).toBe(false);
      expect(res.error).toContain('Invalid expiration value.');
    }
  });
});

describe('validateId', () => {
  it('accepts valid 8-12 character Base62 IDs', () => {
    expect(validateId('aB3dE6gH')).toBe(true);
    expect(validateId('12345678')).toBe(true);
    expect(validateId('abcdefgh')).toBe(true);
    expect(validateId('A1b2C3d4E5f6')).toBe(true);
  });

  it('rejects invalid IDs', () => {
    expect(validateId('')).toBe(false);
    expect(validateId('short')).toBe(false);
    expect(validateId('toolongid1234')).toBe(false);
    expect(validateId('ab-cd_ef')).toBe(false);
    expect(validateId('abc!@#$%')).toBe(false);
    expect(validateId('../path')).toBe(false);
  });
});
