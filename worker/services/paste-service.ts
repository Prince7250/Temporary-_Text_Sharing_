import { VALID_EXPIRATIONS, MAX_ID_RETRIES, CLEANUP_BATCH_SIZE } from '../config';
import { generateId } from './id-generator';
import type { PasteRow, GetPasteResponse } from '../types';
import { hashPassword, comparePassword } from '../utils/crypto';

export async function createPaste(
  db: D1Database,
  content: string,
  expiration: string,
  password?: string
): Promise<{ id: string; expiresAt: string | null }> {
  const now = Math.floor(Date.now() / 1000);
  const expirationSeconds = VALID_EXPIRATIONS[expiration];
  const expiresAt = expirationSeconds !== null ? now + expirationSeconds : null;

  let hash = null;
  let salt = null;

  if (password) {
    const hashed = await hashPassword(password);
    hash = hashed.hash;
    salt = hashed.salt;
  }

  // Use INSERT OR IGNORE to avoid a separate SELECT for collision checking.
  // At 62^8 ≈ 218 trillion IDs, collisions are astronomically unlikely.
  // The retry loop handles the near-impossible case where one occurs.
  for (let attempt = 0; attempt < MAX_ID_RETRIES; attempt++) {
    const id = generateId();
    const result = await db
      .prepare('INSERT OR IGNORE INTO pastes (id, content, created_at, expires_at, password_hash, password_salt) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, content, now, expiresAt, hash, salt)
      .run();

    if (result.meta?.changes && result.meta.changes > 0) {
      return {
        id,
        expiresAt: expiresAt !== null ? new Date(expiresAt * 1000).toISOString() : null,
      };
    }
    // changes === 0 means a collision (IGNORE fired). Retry with a new ID.
  }

  throw new Error('Failed to generate unique ID after maximum retries.');
}

export async function getPaste(
  db: D1Database,
  id: string
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  const row = await db
    .prepare('SELECT id, content, created_at, expires_at, password_hash FROM pastes WHERE id = ?')
    .bind(id)
    .first<PasteRow>();

  if (!row) {
    return { error: 'Paste not found.', status: 404 };
  }

  // Server-side expiration check — NEVER trust the client
  if (row.expires_at !== null) {
    const now = Math.floor(Date.now() / 1000);
    if (now >= row.expires_at) {
      return { error: 'This paste has expired.', status: 410 };
    }
  }

  if (row.password_hash !== null) {
    return { error: 'PASSWORD_REQUIRED', status: 401 };
  }

  return {
    paste: {
      id: row.id,
      content: row.content,
      createdAt: new Date(row.created_at * 1000).toISOString(),
      expiresAt: row.expires_at !== null ? new Date(row.expires_at * 1000).toISOString() : null,
    },
  };
}

export async function unlockPaste(
  db: D1Database,
  id: string,
  password?: string
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  const row = await db
    .prepare('SELECT id, content, created_at, expires_at, password_hash, password_salt FROM pastes WHERE id = ?')
    .bind(id)
    .first<PasteRow>();

  if (!row) {
    return { error: 'Paste not found.', status: 404 };
  }

  if (row.expires_at !== null) {
    const now = Math.floor(Date.now() / 1000);
    if (now >= row.expires_at) {
      return { error: 'This paste has expired.', status: 410 };
    }
  }

  if (row.password_hash === null || row.password_salt === null) {
    return { error: 'Paste is not password protected.', status: 400 };
  }

  if (!password) {
    return { error: 'Incorrect password.', status: 401 };
  }

  const isValid = await comparePassword(password, row.password_hash, row.password_salt);
  if (!isValid) {
    return { error: 'Incorrect password.', status: 401 };
  }

  return {
    paste: {
      id: row.id,
      content: row.content,
      createdAt: new Date(row.created_at * 1000).toISOString(),
      expiresAt: row.expires_at !== null ? new Date(row.expires_at * 1000).toISOString() : null,
    },
  };
}

export async function cleanupExpired(db: D1Database): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const result = await db
    .prepare('DELETE FROM pastes WHERE id IN (SELECT id FROM pastes WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ?)')
    .bind(now, CLEANUP_BATCH_SIZE)
    .run();

  return result.meta?.changes ?? 0;
}
