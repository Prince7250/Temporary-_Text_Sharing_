import { VALID_EXPIRATIONS, MAX_ID_RETRIES, CLEANUP_BATCH_SIZE } from '../config';
import { generateId } from './id-generator';
import type { Env, PasteRow, GetPasteResponse } from '../types';
import { hashPassword, comparePassword } from '../utils/crypto';
import { Client } from 'pg';

export async function createPaste(
  env: Env,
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

  // --- PostgreSQL Branch ---
  if (env.HYPERDRIVE) {
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    await client.connect();
    try {
      for (let attempt = 0; attempt < MAX_ID_RETRIES; attempt++) {
        const id = generateId();
        const result = await client.query(`
          INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (id) DO NOTHING
        `, [id, content, now, expiresAt, hash, salt, maxViews, viewsRemaining]);

        if (result.rowCount && result.rowCount > 0) {
          return {
            id,
            expiresAt: expiresAt !== null ? new Date(expiresAt * 1000).toISOString() : null,
            maxViews,
          };
        }
      }
      throw new Error('Failed to generate unique ID after maximum retries.');
    } finally {
      await client.end();
    }
  }

  // --- D1 Branch ---
  for (let attempt = 0; attempt < MAX_ID_RETRIES; attempt++) {
    const id = generateId();
    const result = await env.DB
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
  env: Env,
  id: string
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  const now = Math.floor(Date.now() / 1000);

  // --- PostgreSQL Branch ---
  if (env.HYPERDRIVE) {
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    await client.connect();
    try {
      const { rows } = await client.query<PasteRow>(`
        SELECT id, content, created_at, expires_at, password_hash, max_views, views_remaining 
        FROM pastes WHERE id = $1
      `, [id]);
      
      const row = rows[0];
      if (!row) return { error: 'Paste not found.', status: 404 };
      if (row.expires_at !== null && now >= row.expires_at) {
        await client.query('DELETE FROM pastes WHERE id = $1', [id]);
        return { error: 'This paste has expired.', status: 410 };
      }
      if (row.password_hash !== null) return { error: 'PASSWORD_REQUIRED', status: 401 };

      if (row.views_remaining === null) {
        return {
          paste: {
            id: row.id,
            content: row.content,
            createdAt: new Date(Number(row.created_at) * 1000).toISOString(),
            expiresAt: row.expires_at !== null ? new Date(Number(row.expires_at) * 1000).toISOString() : null,
            viewsRemaining: null,
          },
        };
      }

      if (row.views_remaining <= 0) return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };

      let updateRes;
      if (row.views_remaining === 1) {
        updateRes = await client.query<PasteRow>(`
          DELETE FROM pastes
          WHERE id = $1
            AND password_hash IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
            AND views_remaining = 1
          RETURNING id, content, created_at, expires_at, max_views, views_remaining
        `, [id, now]);
      } else {
        updateRes = await client.query<PasteRow>(`
          UPDATE pastes 
          SET views_remaining = views_remaining - 1
          WHERE id = $1 
            AND password_hash IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
            AND views_remaining > 1
          RETURNING id, content, created_at, expires_at, max_views, views_remaining
        `, [id, now]);
      }

      if (updateRes.rows && updateRes.rows.length > 0) {
        const finalRow = updateRes.rows[0];
        return {
          paste: {
            id: finalRow.id,
            content: finalRow.content,
            createdAt: new Date(Number(finalRow.created_at) * 1000).toISOString(),
            expiresAt: finalRow.expires_at !== null ? new Date(Number(finalRow.expires_at) * 1000).toISOString() : null,
            viewsRemaining: finalRow.views_remaining === 1 ? 0 : finalRow.views_remaining,
          },
        };
      }

      return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
    } finally {
      await client.end();
    }
  }

  // --- D1 Branch ---
  const row = await env.DB
    .prepare('SELECT id, content, created_at, expires_at, password_hash, max_views, views_remaining FROM pastes WHERE id = ?')
    .bind(id)
    .first<PasteRow>();

  if (!row) return { error: 'Paste not found.', status: 404 };
  if (row.expires_at !== null && now >= row.expires_at) {
    await env.DB.prepare('DELETE FROM pastes WHERE id = ?').bind(id).run();
    return { error: 'This paste has expired.', status: 410 };
  }
  if (row.password_hash !== null) return { error: 'PASSWORD_REQUIRED', status: 401 };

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

  if (row.views_remaining <= 0) return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };

  let results;
  if (row.views_remaining === 1) {
    const res = await env.DB.prepare(`
      DELETE FROM pastes 
      WHERE id = ? 
        AND password_hash IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
        AND views_remaining = 1
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now).all<PasteRow>();
    results = res.results;
  } else {
    const res = await env.DB.prepare(`
      UPDATE pastes 
      SET views_remaining = views_remaining - 1
      WHERE id = ? 
        AND password_hash IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
        AND views_remaining > 1
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now).all<PasteRow>();
    results = res.results;
  }

  if (results && results.length > 0) {
    const finalRow = results[0];
    return {
      paste: {
        id: finalRow.id,
        content: finalRow.content,
        createdAt: new Date(finalRow.created_at * 1000).toISOString(),
        expiresAt: finalRow.expires_at !== null ? new Date(finalRow.expires_at * 1000).toISOString() : null,
        viewsRemaining: finalRow.views_remaining === 1 ? 0 : finalRow.views_remaining,
      },
    };
  }

  return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
}

export async function unlockPaste(
  env: Env,
  id: string,
  password?: string
): Promise<{ paste: GetPasteResponse } | { error: string; status: number }> {
  const now = Math.floor(Date.now() / 1000);

  // --- PostgreSQL Branch ---
  if (env.HYPERDRIVE) {
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    await client.connect();
    try {
      const { rows } = await client.query<PasteRow>(`
        SELECT id, expires_at, password_hash, password_salt, views_remaining 
        FROM pastes WHERE id = $1
      `, [id]);
      
      const row = rows[0];
      if (!row) return { error: 'Paste not found.', status: 404 };
      if (row.expires_at !== null && now >= row.expires_at) {
        await client.query('DELETE FROM pastes WHERE id = $1', [id]);
        return { error: 'This paste has expired.', status: 410 };
      }
      if (row.views_remaining !== null && row.views_remaining <= 0) return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
      if (row.password_hash === null || row.password_salt === null) return { error: 'Paste is not password protected.', status: 400 };
      if (!password) return { error: 'Incorrect password.', status: 401 };

      const isValid = await comparePassword(password, row.password_hash, row.password_salt);
      if (!isValid) return { error: 'Incorrect password.', status: 401 };

      let updateRes;
      if (row.views_remaining === 1) {
        updateRes = await client.query<PasteRow>(`
          DELETE FROM pastes
          WHERE id = $1
            AND (expires_at IS NULL OR expires_at > $2)
            AND views_remaining = 1
          RETURNING id, content, created_at, expires_at, max_views, views_remaining
        `, [id, now]);
      } else {
        updateRes = await client.query<PasteRow>(`
          UPDATE pastes 
          SET views_remaining = CASE WHEN views_remaining IS NOT NULL THEN views_remaining - 1 ELSE NULL END
          WHERE id = $1 
            AND (expires_at IS NULL OR expires_at > $2)
            AND (views_remaining IS NULL OR views_remaining > 1)
          RETURNING id, content, created_at, expires_at, max_views, views_remaining
        `, [id, now]);
      }

      if (!updateRes.rows || updateRes.rows.length === 0) {
        return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
      }
      
      const finalRow = updateRes.rows[0];
      return {
        paste: {
          id: finalRow.id,
          content: finalRow.content,
          createdAt: new Date(Number(finalRow.created_at) * 1000).toISOString(),
          expiresAt: finalRow.expires_at !== null ? new Date(Number(finalRow.expires_at) * 1000).toISOString() : null,
          viewsRemaining: finalRow.views_remaining === 1 ? 0 : finalRow.views_remaining,
        }
      };
    } finally {
      await client.end();
    }
  }

  // --- D1 Branch ---
  const row = await env.DB
    .prepare('SELECT id, expires_at, password_hash, password_salt, views_remaining FROM pastes WHERE id = ?')
    .bind(id)
    .first<PasteRow>();

  if (!row) return { error: 'Paste not found.', status: 404 };
  if (row.expires_at !== null && now >= row.expires_at) {
    await env.DB.prepare('DELETE FROM pastes WHERE id = ?').bind(id).run();
    return { error: 'This paste has expired.', status: 410 };
  }
  if (row.views_remaining !== null && row.views_remaining <= 0) return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
  if (row.password_hash === null || row.password_salt === null) return { error: 'Paste is not password protected.', status: 400 };
  if (!password) return { error: 'Incorrect password.', status: 401 };

  const isValid = await comparePassword(password, row.password_hash, row.password_salt);
  if (!isValid) return { error: 'Incorrect password.', status: 401 };

  let results;
  if (row.views_remaining === 1) {
    const res = await env.DB.prepare(`
      DELETE FROM pastes
      WHERE id = ?
        AND (expires_at IS NULL OR expires_at > ?)
        AND views_remaining = 1
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now).all<PasteRow>();
    results = res.results;
  } else {
    const res = await env.DB.prepare(`
      UPDATE pastes 
      SET views_remaining = CASE WHEN views_remaining IS NOT NULL THEN views_remaining - 1 ELSE NULL END
      WHERE id = ? 
        AND (expires_at IS NULL OR expires_at > ?)
        AND (views_remaining IS NULL OR views_remaining > 1)
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now).all<PasteRow>();
    results = res.results;
  }

  if (!results || results.length === 0) {
    return { error: 'This paste has reached its view limit and is no longer available.', status: 410 };
  }
  
  const finalRow = results[0];
  return {
    paste: {
      id: finalRow.id,
      content: finalRow.content,
      createdAt: new Date(finalRow.created_at * 1000).toISOString(),
      expiresAt: finalRow.expires_at !== null ? new Date(finalRow.expires_at * 1000).toISOString() : null,
      viewsRemaining: finalRow.views_remaining === 1 ? 0 : finalRow.views_remaining,
    }
  };
}

export async function cleanupExpired(env: Env): Promise<number> {
  const now = Math.floor(Date.now() / 1000);

  // --- PostgreSQL Branch ---
  if (env.HYPERDRIVE) {
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    await client.connect();
    try {
      const result = await client.query(`
        DELETE FROM pastes 
        WHERE id IN (
          SELECT id FROM pastes 
          WHERE expires_at IS NOT NULL AND expires_at < $1 
          LIMIT $2
        )
      `, [now, CLEANUP_BATCH_SIZE]);
      return result.rowCount ?? 0;
    } finally {
      await client.end();
    }
  }

  // --- D1 Branch ---
  const result = await env.DB
    .prepare('DELETE FROM pastes WHERE id IN (SELECT id FROM pastes WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ?)')
    .bind(now, CLEANUP_BATCH_SIZE)
    .run();

  return result.meta?.changes ?? 0;
}
