import { VALID_EXPIRATIONS, MAX_CONTENT_SIZE, ID_PATTERN, VALID_VIEW_LIMITS } from '../config';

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
  if (!Object.prototype.hasOwnProperty.call(VALID_EXPIRATIONS, expiration)) {
    return { valid: false, error: `Invalid expiration value. Valid options: ${Object.keys(VALID_EXPIRATIONS).join(', ')}` };
  }
  return { valid: true };
}

export function validateId(id: string): boolean {
  return ID_PATTERN.test(id);
}

export function validatePassword(password: unknown): { valid: boolean; error?: string } {
  if (password === undefined || password === null || password === '') {
    return { valid: true }; // password is optional
  }
  if (typeof password !== 'string') {
    return { valid: false, error: 'Password must be a string.' };
  }
  if (password.length < 8) {
    return { valid: false, error: 'Password must be at least 8 characters.' };
  }
  if (password.length > 128) {
    return { valid: false, error: 'Password must be no more than 128 characters.' };
  }
  return { valid: true };
}

export function validateViewLimit(viewLimit: unknown): { valid: boolean; error?: string } {
  if (viewLimit === undefined || viewLimit === null) {
    return { valid: true };
  }
  if (typeof viewLimit !== 'number') {
    return { valid: false, error: 'View limit must be a number.' };
  }
  if (!VALID_VIEW_LIMITS.has(viewLimit)) {
    return { valid: false, error: 'Invalid view limit value.' };
  }
  return { valid: true };
}
