import { SHORT_ID_LENGTH } from '../config';

const BASE36_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Generate a cryptographically secure Base36 (lowercase alphanumeric) ID.
 * Uses batch random byte generation for efficiency, and rejects
 * values >= 252 to avoid modulo bias (252 = 36 * 7).
 */
export function generateId(length: number = SHORT_ID_LENGTH): string {
  let result = '';
  // Generate more bytes than needed to account for rejection sampling
  while (result.length < length) {
    const needed = length - result.length;
    // Request ~25% extra to cover rejections (4/256 ≈ 1.56% reject rate)
    const batchSize = Math.ceil(needed * 1.25);
    const array = new Uint8Array(batchSize);
    crypto.getRandomValues(array);
    for (let i = 0; i < array.length && result.length < length; i++) {
      if (array[i] < 252) {
        result += BASE36_CHARS[array[i] % 36];
      }
    }
  }
  return result;
}
