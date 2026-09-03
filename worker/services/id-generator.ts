import { SHORT_ID_LENGTH } from '../config';

const BASE62_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export function generateId(length: number = SHORT_ID_LENGTH): string {
  let result = '';
  const array = new Uint8Array(1);
  while (result.length < length) {
    crypto.getRandomValues(array);
    // 62 chars * 4 = 248. Discard values >= 248 to avoid modulo bias
    if (array[0] < 248) {
      result += BASE62_CHARS[array[0] % 62];
    }
  }
  return result;
}
