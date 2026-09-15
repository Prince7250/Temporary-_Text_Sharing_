import { VALID_EXPIRATIONS, MAX_ID_RETRIES, CLEANUP_BATCH_SIZE } from '../config';
import { generateId } from './id-generator';
import type { PasteRow, GetPasteResponse } from '../types';
import { hashPassword, comparePassword } from '../utils/crypto';

export async function createPaste(
  db: D1Database,
  content: string,
  expiration: string,
  password?: string,
  viewLimit?: number | null
): Promise<{ id: string; expiresAt: string | null; maxViews: number | null }> {
  const now = Math.floor(Date.now() / 1000);
  const expirationSeconds = VALID_EXPIRATIONS[expiration];
  const expiresAt = expirationSeconds !== null ? now + expirationSeconds : null;
  const maxViews = viewLimit === undefined ? null : viewLimit;
  const viewsRemaining = maxViews;

  let hash = null;
  let salt = null;

  if (password) {
    const hashed = await hashPassword(password);
    hash = hashed.hash;
    salt = hashed.salt;
  }

  for (let attempt = 0; attempt < MAX_ID_RETRIES; attempt++) {
    const id = generateId();
    const result = await db
      .prepare('INSERT OR IGNORE INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, content, now, expiresAt, hash, salt, maxViews, viewsRemaining)
      .run();

    if (result.meta?.changes && result.meta.changes > 0) {
      return {
        id,
        expiresAt: expiresAt !== null ? new Date(expiresAt * 1000).toISOString() : null,
        maxViews,
      };
    }
  }

  throw new Error('Failed to generate unique ID after maximum retries.');
}

export async function getPaste(
  db: D1Database,
  id: string
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  const now = Math.floor(Date.now() / 1000);

  // First do a cheap read to check if paste exists, is expired, or needs a password.
  // This saves a D1 Write operation on pastes that don't have view limits!
  const row = await db
    .prepare('SELECT id, content, created_at, expires_at, password_hash, max_views, views_remaining FROM pastes WHERE id = ?')
    .bind(id)
    .first<PasteRow>();

  if (!row) {
    return { error: 'Paste not found.', status: 404 };
  }
  if (row.expires_at !== null && now >= row.expires_at) {
    return { error: 'This paste has expired.', status: 410 };
  }
  if (row.password_hash !== null) {
    return { error: 'PASSWORD_REQUIRED', status: 401 };
  }

  // If there is no view limit, we just return it. 1 D1 Read used.
  if (row.views_remaining === null) {
    return {
      paste: {
        id: row.id,
        content: row.content,
        createdAt: new Date(row.created_at * 1000).toISOString(),
        expiresAt: row.expires_at !== null ? new Date(row.expires_at * 1000).toISOString() : null,
        viewsRemaining: null,
      },
    };
  }

  // If there is a view limit, it must be > 0 (checked next).
  if (row.views_remaining <= 0) {
    return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
  }

  // View limit exists and is > 0. Perform the atomic decrement.
  const { results } = await db.prepare(`
    UPDATE pastes 
    SET views_remaining = views_remaining - 1
    WHERE id = ? 
      AND password_hash IS NULL
      AND (expires_at IS NULL OR expires_at > ?)
      AND views_remaining > 0
    RETURNING id, content, created_at, expires_at, max_views, views_remaining
  `).bind(id, now).all<PasteRow>();

  if (results && results.length > 0) {
    const finalRow = results[0];
    return {
      paste: {
        id: finalRow.id,
        content: finalRow.content,
        createdAt: new Date(finalRow.created_at * 1000).toISOString(),
        expiresAt: finalRow.expires_at !== null ? new Date(finalRow.expires_at * 1000).toISOString() : null,
        viewsRemaining: finalRow.views_remaining,
      },
    };
  }

  // The update failed due to concurrency depletion
  return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
}

export async function unlockPaste(
  db: D1Database,
  id: string,
  password?: string
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  // 1. Fetch info (without content) to verify password and limits first
  const row = await db
    .prepare('SELECT id, expires_at, password_hash, password_salt, views_remaining FROM pastes WHERE id = ?')
    .bind(id)
    .first<PasteRow>();

  if (!row) return { error: 'Paste not found.', status: 404 };

  const now = Math.floor(Date.now() / 1000);
  if (row.expires_at !== null && now >= row.expires_at) {
    return { error: 'This paste has expired.', status: 410 };
  }

  if (row.views_remaining !== null && row.views_remaining <= 0) {
    return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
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

  // 2. Password is valid. Perform atomic consume.
  const { results } = await db.prepare(`
    UPDATE pastes 
    SET views_remaining = CASE WHEN views_remaining IS NOT NULL THEN views_remaining - 1 ELSE NULL END
    WHERE id = ? 
      AND (expires_at IS NULL OR expires_at > ?)
      AND (views_remaining IS NULL OR views_remaining > 0)
    RETURNING id, content, created_at, expires_at, max_views, views_remaining
  `).bind(id, now).all<PasteRow>();

  if (!results || results.length === 0) {
    // If it fails now, it means it was depleted or expired between step 1 and 2.
    return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
  }
  
  const finalRow = results[0];
  return {
    paste: {
      id: finalRow.id,
      content: finalRow.content,
      createdAt: new Date(finalRow.created_at * 1000).toISOString(),
      expiresAt: finalRow.expires_at !== null ? new Date(finalRow.expires_at * 1000).toISOString() : null,
      viewsRemaining: finalRow.views_remaining,
    }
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
