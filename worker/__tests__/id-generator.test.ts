import { describe, it, expect } from 'vitest';
import { generateId } from '../services/id-generator';

describe('generateId', () => {
  it('generates an ID of the correct length', () => {
    const id = generateId();
    expect(id).toHaveLength(8);
  });

  it('generates an ID with only lowercase alphanumeric characters and utilizes both classes', () => {
    const base36Pattern = /^[a-z0-9]+$/;
    let hasUpper = false;
    let hasLower = false;
    let hasNumber = false;
    
    for (let i = 0; i < 500; i++) {
      const id = generateId();
      expect(id).toMatch(base36Pattern);
      
      if (/[A-Z]/.test(id)) hasUpper = true;
      if (/[a-z]/.test(id)) hasLower = true;
      if (/[0-9]/.test(id)) hasNumber = true;
    }
    
    expect(hasUpper).toBe(false);
    expect(hasLower).toBe(true);
    expect(hasNumber).toBe(true);
  });

  it('generates unique IDs', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      ids.add(generateId());
    }
    // All 1000 should be unique (collision at 36^8 is astronomically unlikely)
    expect(ids.size).toBe(1000);
  });

  it('respects custom length', () => {
    expect(generateId(4)).toHaveLength(4);
    expect(generateId(12)).toHaveLength(12);
    expect(generateId(16)).toHaveLength(16);
  });

  it('covers the complete Base36 character set across multiple samples', () => {
    const seenChars = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const id = generateId();
      for (const char of id) {
        seenChars.add(char);
      }
    }
    // 500 * 8 = 4000 characters drawn uniformly from 36. All 36 characters should appear.
    expect(seenChars.size).toBe(36);
  });
});
