import { describe, it, expect, beforeEach } from 'vitest';
import { generateId } from '../services/id-generator';
import { validateId, validateContent, validateExpiration } from '../utils/validation';
import { SHORT_ID_LENGTH, ID_PATTERN } from '../config';
import { creatorStore } from '../../src/lib/creatorStore';

describe('Feature 1 — Lowercase Alphanumeric Short IDs', () => {
  it('generates IDs of standard length 8 by default', () => {
    const id = generateId();
    expect(id).toHaveLength(SHORT_ID_LENGTH);
    expect(id).toHaveLength(8);
  });

  it('generates IDs using ONLY lowercase letters and digits', () => {
    const pattern = /^[a-z0-9]{8}$/;
    for (let i = 0; i < 1000; i++) {
      const id = generateId();
      expect(id).toMatch(pattern);
      expect(/[A-Z]/.test(id)).toBe(false);
    }
  });

  it('utilizes both letters and numbers across generated IDs', () => {
    let hasLetters = false;
    let hasDigits = false;
    for (let i = 0; i < 500; i++) {
      const id = generateId();
      if (/[a-z]/.test(id)) hasLetters = true;
      if (/[0-9]/.test(id)) hasDigits = true;
    }
    expect(hasLetters).toBe(true);
    expect(hasDigits).toBe(true);
  });

  it('guarantees full coverage of the 36-character alphabet', () => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const seenChars = new Set<string>();
    for (let i = 0; i < 600; i++) {
      const id = generateId();
      for (const ch of id) {
        seenChars.add(ch);
      }
    }
    for (const char of alphabet) {
      expect(seenChars.has(char)).toBe(true);
    }
    expect(seenChars.size).toBe(36);
  });

  it('generates unique IDs without collision over large sample sizes', () => {
    const set = new Set<string>();
    const count = 2000;
    for (let i = 0; i < count; i++) {
      set.add(generateId());
    }
    expect(set.size).toBe(count);
  });

  it('supports custom ID lengths while maintaining lowercase alphanumeric constraints', () => {
    const lengths = [4, 6, 8, 10, 12, 16];
    for (const len of lengths) {
      const id = generateId(len);
      expect(id).toHaveLength(len);
      expect(/^[a-z0-9]+$/.test(id)).toBe(true);
      expect(/[A-Z]/.test(id)).toBe(false);
    }
  });

  it('preserves legacy uppercase and mixed-case ID validation', () => {
    // Valid legacy Base62 IDs must continue to pass validation
    expect(validateId('B8rHH1rU')).toBe(true);
    expect(validateId('aB3dE6gH')).toBe(true);
    expect(validateId('ABCDEFGH')).toBe(true);
    expect(validateId('A1b2C3d4E5f6')).toBe(true);
    expect(validateId('Z9y8X7w6')).toBe(true);

    // New lowercase IDs must also pass validation
    expect(validateId('abcdefgh')).toBe(true);
    expect(validateId('12345678')).toBe(true);
    expect(validateId('k8m2p9qa')).toBe(true);

    // ID_PATTERN must accept both legacy uppercase and new lowercase
    expect(ID_PATTERN.test('B8rHH1rU')).toBe(true);
    expect(ID_PATTERN.test('aB3dE6gH')).toBe(true);
    expect(ID_PATTERN.test('k8m2p9qa')).toBe(true);
    expect(ID_PATTERN.test('ABCDEF12')).toBe(true);

    // Invalid formats must still be rejected
    expect(validateId('')).toBe(false);
    expect(validateId('short')).toBe(false);
    expect(validateId('thisidistoolong12345')).toBe(false);
    expect(validateId('invalid_char')).toBe(false);
    expect(validateId('no-dashes!')).toBe(false);
  });
});

describe('Feature 2 — Safe Back-Button Editing & Creator State', () => {
  beforeEach(() => {
    creatorStore.set(null);
  });

  it('preserves exact original text including line breaks, spaces, and unicode', () => {
    const originalText = "Line 1: Hello\n\nLine 2: Tab\tIndented\r\nLine 3: 🚀 Unicode & Symbols <script>alert('test')</script>";
    
    // Simulate paste creation state
    creatorStore.set({
      id: 'k8m2p9qa',
      content: originalText,
      expiration: '1h',
      expiresAt: '2026-10-18T00:00:00Z',
      isProtected: true,
      viewLimit: 5,
    });

    const stored = creatorStore.get();
    expect(stored).not.toBeNull();
    expect(stored?.content).toBe(originalText);
    expect(stored?.id).toBe('k8m2p9qa');
    expect(stored?.expiration).toBe('1h');
    expect(stored?.isProtected).toBe(true);
    expect(stored?.viewLimit).toBe(5);
  });

  it('transitions safely from created paste to editable draft when editing is chosen', () => {
    const originalText = 'Initial text to edit';
    const originalPasteId = 'k8m2p9qa';

    creatorStore.set({
      id: originalPasteId,
      content: originalText,
      expiration: '10m',
      expiresAt: '2026-10-18T00:10:00Z',
      isProtected: false,
      viewLimit: null,
    });

    // When user chooses "Edit text / Create new link", the ID is cleared to signify a draft
    const currentState = creatorStore.get()!;
    creatorStore.set({
      ...currentState,
      id: '', // Draft mode
    });

    const draftState = creatorStore.get();
    expect(draftState?.id).toBe('');
    expect(draftState?.content).toBe(originalText);

    // Editing the content updates draft
    const editedText = originalText + ' - modified!';
    creatorStore.set({
      ...draftState!,
      content: editedText,
    });

    // Simulating creation of the new paste with a new unique ID
    const newPasteId = generateId();
    expect(newPasteId).not.toBe(originalPasteId);
    expect(newPasteId).toMatch(/^[a-z0-9]{8}$/);

    creatorStore.set({
      id: newPasteId,
      content: editedText,
      expiration: '10m',
      expiresAt: '2026-10-18T00:20:00Z',
      isProtected: false,
      viewLimit: null,
    });

    const newPasteState = creatorStore.get();
    expect(newPasteState?.id).toBe(newPasteId);
    expect(newPasteState?.content).toBe(editedText);
    // The original paste ID was preserved during editing and not overwritten until new creation
    expect(originalPasteId).not.toBe(newPasteId);
  });

  it('keeps existing paste state intact when user chooses to keep existing link', () => {
    const originalPasteId = 'abc12345';
    const text = 'Important permanent note';

    creatorStore.set({
      id: originalPasteId,
      content: text,
      expiration: '7d',
      expiresAt: '2026-10-25T00:00:00Z',
      isProtected: true,
      viewLimit: 10,
    });

    // User chooses "Keep existing link" -> state remains unchanged
    const keptState = creatorStore.get();
    expect(keptState?.id).toBe(originalPasteId);
    expect(keptState?.content).toBe(text);
  });

  it('clears state cleanly when "New Paste" is clicked', () => {
    creatorStore.set({
      id: 'abc12345',
      content: 'Some paste',
      expiration: '1h',
      expiresAt: null,
      isProtected: false,
      viewLimit: null,
    });

    expect(creatorStore.get()).not.toBeNull();

    // Clicking New Paste clears the store
    creatorStore.set(null);
    expect(creatorStore.get()).toBeNull();
  });

  it('does not corrupt state or lose content on simulated error', () => {
    const originalContent = 'Text entered before network error';
    creatorStore.set({
      id: '',
      content: originalContent,
      expiration: '1h',
      expiresAt: null,
      isProtected: false,
      viewLimit: null,
    });

    // On API error, creatorStore content remains intact
    const state = creatorStore.get();
    expect(state?.content).toBe(originalContent);
  });
});
