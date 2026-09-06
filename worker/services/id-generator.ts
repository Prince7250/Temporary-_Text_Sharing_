import { SHORT_ID_LENGTH } from '../config';

const BASE62_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/**
 * Generate a cryptographically secure Base62 ID.
 * Uses batch random byte generation for efficiency, and rejects
 * values >= 248 to avoid modulo bias (248 = 62 * 4).
 */
export function generateId(length: number = SHORT_ID_LENGTH): string {
  let result = '';
  // Generate more bytes than needed to account for rejection sampling
  while (result.length < length) {
    const needed = length - result.length;
    // Request ~30% extra to cover rejections (10/256 ≈ 3.9% reject rate)
    const batchSize = Math.ceil(needed * 1.35);
    const array = new Uint8Array(batchSize);
    crypto.getRandomValues(array);
    for (let i = 0; i < array.length && result.length < length; i++) {
      if (array[i] < 248) {
        result += BASE62_CHARS[array[i] % 62];
      }
    }
  }
  return result;
}
