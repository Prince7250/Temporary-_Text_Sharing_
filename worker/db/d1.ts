import type { PasteRow } from '../types';
import type { DatabaseAdapter } from './adapter';

export class D1Adapter implements DatabaseAdapter {
  constructor(private db: D1Database) {}

  async insertPaste(paste: PasteRow): Promise<boolean> {
    const result = await this.db
      .prepare('INSERT OR IGNORE INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(
        paste.id,
        paste.content,
        paste.created_at,
        paste.expires_at,
        paste.password_hash,
        paste.password_salt,
        paste.max_views,
        paste.views_remaining
      )
      .run();
    return !!(result.meta?.changes && result.meta.changes > 0);
  }

  async getPaste(id: string): Promise<PasteRow | null> {
    const row = await this.db
      .prepare('SELECT id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining FROM pastes WHERE id = ?')
      .bind(id)
      .first<PasteRow>();
    return row || null;
  }

  async deletePaste(id: string): Promise<void> {
    await this.db.prepare('DELETE FROM pastes WHERE id = ?').bind(id).run();
  }

  async decrementViewLimitGet(id: string, now: number): Promise<PasteRow | null> {
    const res = await this.db.prepare(`
      UPDATE pastes
      SET views_remaining = views_remaining - 1
      WHERE id = ?
        AND password_hash IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
        AND views_remaining > 1
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now).all<PasteRow>();
    return (res.results && res.results.length > 0) ? res.results[0] : null;
  }

  async deleteAndReturnGet(id: string, now: number): Promise<PasteRow | null> {
    const res = await this.db.prepare(`
      DELETE FROM pastes
      WHERE id = ?
        AND password_hash IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
        AND views_remaining = 1
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now).all<PasteRow>();
    return (res.results && res.results.length > 0) ? res.results[0] : null;
  }

  async decrementViewLimitUnlock(id: string, now: number): Promise<PasteRow | null> {
    const res = await this.db.prepare(`
      UPDATE pastes
      SET views_remaining = CASE WHEN views_remaining IS NOT NULL THEN views_remaining - 1 ELSE NULL END
      WHERE id = ?
        AND (expires_at IS NULL OR expires_at > ?)
        AND (views_remaining IS NULL OR views_remaining > 1)
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now).all<PasteRow>();
    return (res.results && res.results.length > 0) ? res.results[0] : null;
  }

  async deleteAndReturnUnlock(id: string, now: number): Promise<PasteRow | null> {
    const res = await this.db.prepare(`
      DELETE FROM pastes
      WHERE id = ?
        AND (expires_at IS NULL OR expires_at > ?)
        AND views_remaining = 1
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now).all<PasteRow>();
    return (res.results && res.results.length > 0) ? res.results[0] : null;
  }

  async cleanupExpired(now: number, batchSize: number): Promise<string[]> {
    const res = await this.db.prepare(`
      DELETE FROM pastes
      WHERE id IN (SELECT id FROM pastes WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ?)
      RETURNING id
    `).bind(now, batchSize).all<{ id: string }>();

    return res.results ? res.results.map(r => r.id) : [];
  }

  async getPastesBatch(lastId: string, limit: number): Promise<PasteRow[]> {
    const res = await this.db.prepare(`
      SELECT * FROM pastes
      WHERE id > ?
      ORDER BY id ASC
      LIMIT ?
    `).bind(lastId, limit).all<PasteRow>();
    return res.results || [];
  }

  async getPastesByIds(ids: string[]): Promise<PasteRow[]> {
    if (ids.length === 0) return [];

    // SQLite has a strict bound-parameter limit (traditionally 999).
    // We chunk the array to a conservative size of 100 to prevent oversized SQL statements
    // during large reconciliation batches.
    const CHUNK_SIZE = 100;
    const results: PasteRow[] = [];

    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const res = await this.db.prepare(`
        SELECT * FROM pastes WHERE id IN (${placeholders})
      `).bind(...chunk).all<PasteRow>();

      if (res.results) {
        results.push(...res.results);
      }
    }

    return results;
  }

  // --- Synchronization Consumer & Reconciliation Methods ---

  async syncForceUpsert(paste: PasteRow): Promise<void> {
    // Used by reconciliation to blindly force D1 to match PG authoritative state.
    await this.db.prepare(`DELETE FROM sync_tombstones WHERE id = ?`).bind(paste.id).run();
    await this.db.prepare(`
      INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at,
        password_hash = excluded.password_hash,
        password_salt = excluded.password_salt,
        max_views = excluded.max_views,
        views_remaining = excluded.views_remaining
    `).bind(
      paste.id, paste.content, paste.created_at, paste.expires_at,
      paste.password_hash, paste.password_salt, paste.max_views, paste.views_remaining
    ).run();
  }

  async syncCreatePaste(paste: PasteRow): Promise<void> {
    await this.db.prepare(`
      INSERT OR IGNORE INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM sync_tombstones WHERE id = ?)
    `).bind(
      paste.id, paste.content, paste.created_at, paste.expires_at,
      paste.password_hash, paste.password_salt, paste.max_views, paste.views_remaining,
      paste.id
    ).run();
  }

  async syncUpdateViews(id: string, viewsRemaining: number): Promise<void> {
    await this.db.prepare(`
      UPDATE pastes
      SET views_remaining = ?
      WHERE id = ? AND (views_remaining IS NULL OR views_remaining > ?)
    `).bind(viewsRemaining, id, viewsRemaining).run();
  }

  async syncDeletePaste(id: string, deletedAt: number): Promise<void> {
    await this.db.prepare(`
      INSERT OR IGNORE INTO sync_tombstones (id, deleted_at) VALUES (?, ?)
    `).bind(id, deletedAt).run();
    await this.db.prepare(`
      DELETE FROM pastes WHERE id = ?
    `).bind(id).run();
  }

  async getAuthorityState(): Promise<SystemState | null> {
    const res = await this.db.prepare(`SELECT * FROM system_state WHERE id = 1`).first<SystemState>();
    return res || null;
  }

  async advanceEpoch(expectedEpoch: number, newPrimary: string, newStatus: string): Promise<SystemState | null> {
    const now = Math.floor(Date.now() / 1000);
    const res = await this.db.prepare(`
      UPDATE system_state
      SET epoch = epoch + 1, primary_db = ?, status = ?, updated_at = ?
      WHERE id = 1 AND epoch = ?
      RETURNING *
    `).bind(newPrimary, newStatus, now, expectedEpoch).first<SystemState>();

    return res || null;
  }
}
