import { VALID_EXPIRATIONS, MAX_ID_RETRIES, CLEANUP_BATCH_SIZE } from '../config';
import { generateId } from './id-generator';
import { Env, PasteRow, GetPasteResponse, EpochMismatchError } from '../types';
import { hashPassword, comparePassword, encryptContent, decryptContent } from '../utils/crypto';
import { getActiveDatabase } from '../db/manager';
import { sendSyncEvent } from './sync-service';
import type { DatabaseAdapter } from '../db/adapter';
import { reportScheduledStatus, type ScheduledStatusReporter } from '../utils/scheduled-diagnostics';

async function tryDecrypt(content: string, env: Env): Promise<string> {
  if (!content.startsWith('$v1$')) return content;
  if (!env.APP_ENCRYPTION_KEY) throw new Error('Encryption key not configured for decryption');
  return await decryptContent(content, env.APP_ENCRYPTION_KEY);
}

async function buildDecryptedResponse(
  row: PasteRow,
  env: Env,
  responseViewsRemaining: number | null = row.views_remaining
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  try {
    const decrypted = await tryDecrypt(row.content, env);
    return {
      paste: {
        id: row.id,
        content: decrypted,
        createdAt: new Date(Number(row.created_at) * 1000).toISOString(),
        expiresAt: row.expires_at !== null ? new Date(Number(row.expires_at) * 1000).toISOString() : null,
        viewsRemaining: responseViewsRemaining,
      }
    };
  } catch {
    return { error: 'Failed to decrypt content. Data may be corrupted or key is missing.', status: 500 };
  }
}

export async function createPaste(
  env: Env,
  content: string,
  expiration: string,
  password?: string,
  viewLimit?: number | null
): Promise<{ id: string; expiresAt: string | null; maxViews: number | null } | { error: string; status: number }> {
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

  const shouldEncrypt = !!password || (viewLimit !== undefined && viewLimit !== null);
  if (shouldEncrypt && !env.APP_ENCRYPTION_KEY) {
    throw new Error('APP_ENCRYPTION_KEY is required but not configured.');
  }
  const finalContent = shouldEncrypt ? await encryptContent(content, env.APP_ENCRYPTION_KEY!) : content;

  let db;
  let expectedEpoch: number;
  try {
    const active = await getActiveDatabase(env);
    db = active.db;
    expectedEpoch = active.expectedEpoch;
  } catch (err) {
    if (err instanceof EpochMismatchError) {
      return { error: err.message, status: 503 };
    }
    throw err;
  }

  for (let attempt = 0; attempt < MAX_ID_RETRIES; attempt++) {
    const id = generateId();

    let inserted = false;
    try {
      inserted = await db.insertPaste({
        id,
        content: finalContent,
        created_at: now,
        expires_at: expiresAt,
        password_hash: hash,
        password_salt: salt,
        max_views: maxViews,
        views_remaining: viewsRemaining
      }, expectedEpoch);
    } catch (err) {
      if (err instanceof EpochMismatchError) {
        return { error: 'Service temporarily unavailable due to database maintenance or failover.', status: 503 };
      }
      throw err;
    }

    if (inserted) {
      await sendSyncEvent(db, env, 'CREATE', id, expectedEpoch, {
        id,
        content: finalContent,
        created_at: now,
        expires_at: expiresAt,
        password_hash: hash,
        password_salt: salt,
        max_views: maxViews,
        views_remaining: viewsRemaining
      });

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
  env: Env,
  id: string
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  const now = Math.floor(Date.now() / 1000);

  let db;
  let expectedEpoch: number;
  try {
    const active = await getActiveDatabase(env);
    db = active.db;
    expectedEpoch = active.expectedEpoch;
  } catch (err) {
    if (err instanceof EpochMismatchError) {
      return { error: 'Service temporarily unavailable due to database maintenance or failover.', status: 503 };
    }
    throw err;
  }

  const row = await db.getPaste(id);

  if (!row) return { error: 'Paste not found.', status: 404 };

  if (row.expires_at !== null && now >= row.expires_at) {
    try {
      await db.deletePaste(id, expectedEpoch);
      await sendSyncEvent(db, env, 'DELETE', id, expectedEpoch);
    } catch (err) {
      if (!(err instanceof EpochMismatchError)) throw err;
    }
    return { error: 'This paste has expired.', status: 410 };
  }

  if (row.password_hash !== null) return { error: 'PASSWORD_REQUIRED', status: 401 };

  if (row.views_remaining === null) {
    return buildDecryptedResponse(row, env);
  }

  if (row.views_remaining <= 0) return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };

  let updatedRow: PasteRow | null = null;
  let consumedFinalView = false;

  try {
    if (row.views_remaining === 1) {
      updatedRow = await db.deleteAndReturnGet(id, now, expectedEpoch);
      if (updatedRow) {
        consumedFinalView = true;
        await sendSyncEvent(db, env, 'DELETE', id, expectedEpoch);
      }
    } else {
      updatedRow = await db.decrementViewLimitGet(id, now, expectedEpoch);
      if (updatedRow && updatedRow.views_remaining !== null) {
        await sendSyncEvent(db, env, 'UPDATE_VIEWS', id, expectedEpoch, { views_remaining: updatedRow.views_remaining });
      }
    }
  } catch (err) {
    if (err instanceof EpochMismatchError) {
      return { error: 'Service temporarily unavailable due to database maintenance or failover.', status: 503 };
    }
    throw err;
  }

  if (updatedRow) {
    return buildDecryptedResponse(updatedRow, env, consumedFinalView ? 0 : updatedRow.views_remaining);
  }

  return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
}

export async function unlockPaste(
  env: Env,
  id: string,
  password?: string
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  const now = Math.floor(Date.now() / 1000);

  let db;
  let expectedEpoch: number;
  try {
    const active = await getActiveDatabase(env);
    db = active.db;
    expectedEpoch = active.expectedEpoch;
  } catch (err) {
    if (err instanceof EpochMismatchError) {
      return { error: 'Service temporarily unavailable due to database maintenance or failover.', status: 503 };
    }
    throw err;
  }

  const row = await db.getPaste(id);

  if (!row) return { error: 'Paste not found.', status: 404 };

  if (row.expires_at !== null && now >= row.expires_at) {
    try {
      await db.deletePaste(id, expectedEpoch);
      await sendSyncEvent(db, env, 'DELETE', id, expectedEpoch);
    } catch (err) {
      if (!(err instanceof EpochMismatchError)) throw err;
    }
    return { error: 'This paste has expired.', status: 410 };
  }

  if (row.views_remaining !== null && row.views_remaining <= 0) return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
  if (row.password_hash === null || row.password_salt === null) return { error: 'Paste is not password protected.', status: 400 };
  if (!password) return { error: 'Incorrect password.', status: 401 };

  const isValid = await comparePassword(password, row.password_hash, row.password_salt);
  if (!isValid) return { error: 'Incorrect password.', status: 401 };

  if (row.views_remaining === null) {
    return buildDecryptedResponse(row, env);
  }

  let updatedRow: PasteRow | null = null;
  let consumedFinalView = false;

  try {
    if (row.views_remaining === 1) {
      updatedRow = await db.deleteAndReturnUnlock(id, now, expectedEpoch);
      if (updatedRow) {
        consumedFinalView = true;
        await sendSyncEvent(db, env, 'DELETE', id, expectedEpoch);
      }
    } else {
      updatedRow = await db.decrementViewLimitUnlock(id, now, expectedEpoch);
      if (updatedRow && updatedRow.views_remaining !== null) {
        await sendSyncEvent(db, env, 'UPDATE_VIEWS', id, expectedEpoch, { views_remaining: updatedRow.views_remaining });
      }
    }
  } catch (err) {
    if (err instanceof EpochMismatchError) {
      return { error: 'Service temporarily unavailable due to database maintenance or failover.', status: 503 };
    }
    throw err;
  }

  if (!updatedRow) {
    return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
  }

  return buildDecryptedResponse(updatedRow, env, consumedFinalView ? 0 : updatedRow.views_remaining);
}

export async function cleanupExpired(env: Env, onStatus?: ScheduledStatusReporter): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  let db;
  let expectedEpoch: number;
  try {
    const active = await getActiveDatabase(env);
    db = active.db;
    expectedEpoch = active.expectedEpoch;
  } catch (err) {
    if (err instanceof EpochMismatchError) {
      reportScheduledStatus(onStatus, 'skipped', 'paste_authority_skip');
      return 0; // Skip cleanup during failover
    }
    throw err;
  }

  const deletedIds = await db.cleanupExpired(now, CLEANUP_BATCH_SIZE, expectedEpoch);

  if (deletedIds.length > 0 && env.DB_SYNC_QUEUE) {
    for (const id of deletedIds) {
      await sendSyncEvent(db, env, 'DELETE', id, expectedEpoch, undefined, onStatus);
    }
  }

  return deletedIds.length;
}
