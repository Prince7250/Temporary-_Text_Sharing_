import { SHORT_ID_LENGTH } from '../config';

const BASE62_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export function generateId(length: number = SHORT_ID_LENGTH): string {
  const array = new Uint8Array(length);
  crypto.getRandomValues(array);
  let result = '';
  for (let i = 0; i < length; i++) {
    result += BASE62_CHARS[array[i] % BASE62_CHARS.length];
  }
  return result;
}
