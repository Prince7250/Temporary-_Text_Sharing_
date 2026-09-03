import { describe, it, expect } from 'vitest';
import { generateId } from '../services/id-generator';

describe('generateId', () => {
  it('generates an ID of the correct length', () => {
    const id = generateId();
    expect(id).toHaveLength(12);
  });

  it('generates an ID with only Base62 characters', () => {
    const base62Pattern = /^[a-zA-Z0-9]+$/;
    for (let i = 0; i < 100; i++) {
      expect(generateId()).toMatch(base62Pattern);
    }
  });

  it('generates unique IDs', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      ids.add(generateId());
    }
    // All 1000 should be unique (collision at 62^8 is astronomically unlikely)
    expect(ids.size).toBe(1000);
  });

  it('respects custom length', () => {
    expect(generateId(4)).toHaveLength(4);
    expect(generateId(12)).toHaveLength(12);
    expect(generateId(16)).toHaveLength(16);
  });
});
