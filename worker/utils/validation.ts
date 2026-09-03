import { VALID_EXPIRATIONS, MAX_CONTENT_SIZE, ID_PATTERN } from '../config';

export function validateContent(content: unknown): { valid: boolean; error?: string } {
  if (typeof content !== 'string') {
    return { valid: false, error: 'Content must be a string.' };
  }
  if (content.trim().length === 0) {
    return { valid: false, error: 'Content must not be empty.' };
  }
  const byteSize = new TextEncoder().encode(content).length;
  if (byteSize > MAX_CONTENT_SIZE) {
    return { valid: false, error: `Content exceeds maximum size of ${MAX_CONTENT_SIZE} bytes.` };
  }
  return { valid: true };
}

export function validateExpiration(expiration: unknown): { valid: boolean; error?: string } {
  if (typeof expiration !== 'string') {
    return { valid: false, error: 'Expiration must be a string.' };
  }
  if (!(expiration in VALID_EXPIRATIONS)) {
    return { valid: false, error: `Invalid expiration value. Valid options: ${Object.keys(VALID_EXPIRATIONS).join(', ')}` };
  }
  return { valid: true };
}

export function validateId(id: string): boolean {
  return ID_PATTERN.test(id);
}
