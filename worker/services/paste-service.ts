import { VALID_EXPIRATIONS, MAX_ID_RETRIES, CLEANUP_BATCH_SIZE } from '../config';
import { generateId } from './id-generator';
import type { PasteRow, GetPasteResponse } from '../types';

export async function createPaste(
  db: D1Database,
  content: string,
  expiration: string
): Promise<{ id: string; expiresAt: string | null }> {
  const now = Math.floor(Date.now() / 1000);
  const expirationSeconds = VALID_EXPIRATIONS[expiration];
  const expiresAt = expirationSeconds !== null ? now + expirationSeconds : null;

  let id = '';
  let retries = 0;

  while (retries < MAX_ID_RETRIES) {
    id = generateId();
    const existing = await db
      .prepare('SELECT id FROM pastes WHERE id = ?')
      .bind(id)
      .first();

    if (!existing) break;
    retries++;
    if (retries >= MAX_ID_RETRIES) {
      throw new Error('Failed to generate unique ID after maximum retries.');
    }
  }

  await db
    .prepare('INSERT INTO pastes (id, content, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(id, content, now, expiresAt)
    .run();

  return {
    id,
    expiresAt: expiresAt !== null ? new Date(expiresAt * 1000).toISOString() : null,
  };
}

export async function getPaste(
  db: D1Database,
  id: string
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  const row = await db
    .prepare('SELECT id, content, created_at, expires_at FROM pastes WHERE id = ?')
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
