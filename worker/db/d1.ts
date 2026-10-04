import { PasteRow, SystemState, EpochMismatchError } from '../types';
import type { DatabaseAdapter } from './adapter';

export class D1Adapter implements DatabaseAdapter {
  constructor(private db: D1Database) {}

  private async checkFencedResult(changes: number | undefined, expectedEpoch: number): Promise<void> {
    if (changes === 0) {
      const state = await this.getAuthorityState();
      if (!state || state.epoch !== expectedEpoch || state.status !== 'PRIMARY') {
        throw new EpochMismatchError(`Epoch mismatch or database is not PRIMARY. Expected epoch: ${expectedEpoch}`);
      }
    }
  }

  async insertPaste(paste: PasteRow, expectedEpoch: number): Promise<boolean> {
    const result = await this.db
      .prepare(`
        INSERT OR IGNORE INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `)
      .bind(
        paste.id,
        paste.content,
        paste.created_at,
        paste.expires_at,
        paste.password_hash,
        paste.password_salt,
        paste.max_views,
        paste.views_remaining,
        expectedEpoch
      )
      .run();

    await this.checkFencedResult(result.meta?.changes, expectedEpoch);
    return !!(result.meta?.changes && result.meta.changes > 0);
  }

  async getPaste(id: string): Promise<PasteRow | null> {
    const row = await this.db
      .prepare('SELECT id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining FROM pastes WHERE id = ?')
      .bind(id)
      .first<PasteRow>();
    return row || null;
  }

  async deletePaste(id: string, expectedEpoch: number): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const results = await this.db.batch([
      this.db.prepare(`
        INSERT INTO sync_tombstones (id, deleted_at, epoch)
        SELECT id, ?, ? FROM pastes
        WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(now, expectedEpoch, id, expectedEpoch),
      this.db.prepare(`
        DELETE FROM pastes WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(id, expectedEpoch)
    ]);
    await this.checkFencedResult(results[1].meta?.changes, expectedEpoch);
  }

  async decrementViewLimitGet(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    const res = await this.db.prepare(`
      UPDATE pastes
      SET views_remaining = views_remaining - 1
      WHERE id = ?
        AND password_hash IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
        AND views_remaining > 1
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now, expectedEpoch).all<PasteRow>();
    const returned = (res.results && res.results.length > 0) ? res.results[0] : null;
    if (!returned) await this.checkFencedResult(0, expectedEpoch);
    return returned;
  }

  async deleteAndReturnGet(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    const results = await this.db.batch<PasteRow>([
      this.db.prepare(`
        INSERT INTO sync_tombstones (id, deleted_at, epoch)
        SELECT id, ?, ? FROM pastes
        WHERE id = ?
          AND password_hash IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(now, expectedEpoch, id, now, expectedEpoch),
      this.db.prepare(`
        DELETE FROM pastes
        WHERE id = ?
          AND password_hash IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
        RETURNING id, content, created_at, expires_at, max_views, views_remaining
      `).bind(id, now, expectedEpoch)
    ]);
    const returned = (results[1].results && results[1].results.length > 0) ? results[1].results[0] : null;
    if (!returned) await this.checkFencedResult(0, expectedEpoch);
    return returned;
  }

  async decrementViewLimitUnlock(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    const res = await this.db.prepare(`
      UPDATE pastes
      SET views_remaining = CASE WHEN views_remaining IS NOT NULL THEN views_remaining - 1 ELSE NULL END
      WHERE id = ?
        AND (expires_at IS NULL OR expires_at > ?)
        AND (views_remaining IS NULL OR views_remaining > 1)
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      RETURNING id, content, created_at, expires_at, max_views, views_remaining
    `).bind(id, now, expectedEpoch).all<PasteRow>();
    const returned = (res.results && res.results.length > 0) ? res.results[0] : null;
    if (!returned) await this.checkFencedResult(0, expectedEpoch);
    return returned;
  }

  async deleteAndReturnUnlock(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    const results = await this.db.batch<PasteRow>([
      this.db.prepare(`
        INSERT INTO sync_tombstones (id, deleted_at, epoch)
        SELECT id, ?, ? FROM pastes
        WHERE id = ?
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(now, expectedEpoch, id, now, expectedEpoch),
      this.db.prepare(`
        DELETE FROM pastes
        WHERE id = ?
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
        RETURNING id, content, created_at, expires_at, max_views, views_remaining
      `).bind(id, now, expectedEpoch)
    ]);
    const returned = (results[1].results && results[1].results.length > 0) ? results[1].results[0] : null;
    if (!returned) await this.checkFencedResult(0, expectedEpoch);
    return returned;
  }

  async cleanupExpired(now: number, batchSize: number, expectedEpoch: number): Promise<string[]> {
    const res = await this.db.prepare(`
      DELETE FROM pastes
      WHERE id IN (SELECT id FROM pastes WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ?)
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      RETURNING id
    `).bind(now, batchSize, expectedEpoch).all<{ id: string }>();

    if (!res.results || res.results.length === 0) {
      await this.checkFencedResult(0, expectedEpoch);
    }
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

  private async assertNotFenced(expectedEpoch: number): Promise<void> {
    const state = await this.getAuthorityState();
    if (!state) throw new Error('D1 authority state unavailable');
    if (state.epoch !== expectedEpoch || state.status !== 'STANDBY') {
      throw new Error(`Fenced: D1 state changed to epoch ${state.epoch}, status ${state.status} during operation.`);
    }
  }

  async syncForceUpsert(paste: PasteRow, expectedEpoch: number): Promise<void> {
    await this.db.prepare(`
      DELETE FROM sync_tombstones WHERE id = ?
      AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    `).bind(paste.id, expectedEpoch).run();

    const res = await this.db.prepare(`
      INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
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
      paste.password_hash, paste.password_salt, paste.max_views, paste.views_remaining,
      expectedEpoch
    ).run();
    if (res.meta.changes === 0) await this.assertNotFenced(expectedEpoch);
  }

  async syncCreatePaste(paste: PasteRow, expectedEpoch: number): Promise<void> {
    const res = await this.db.prepare(`
      INSERT OR IGNORE INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM sync_tombstones WHERE id = ?)
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    `).bind(
      paste.id, paste.content, paste.created_at, paste.expires_at,
      paste.password_hash, paste.password_salt, paste.max_views, paste.views_remaining,
      paste.id, expectedEpoch
    ).run();
    if (res.meta.changes === 0) await this.assertNotFenced(expectedEpoch);
  }

  async syncUpdateViews(id: string, viewsRemaining: number, expectedEpoch: number): Promise<void> {
    const res = await this.db.prepare(`
      UPDATE pastes
      SET views_remaining = ?
      WHERE id = ? AND (views_remaining IS NULL OR views_remaining > ?)
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    `).bind(viewsRemaining, id, viewsRemaining, expectedEpoch).run();
    if (res.meta.changes === 0) await this.assertNotFenced(expectedEpoch);
  }

  async syncDeletePaste(id: string, deletedAt: number, expectedEpoch: number): Promise<void> {
    const res1 = await this.db.prepare(`
      INSERT OR IGNORE INTO sync_tombstones (id, deleted_at, epoch)
      SELECT ?, ?, ?
      WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    `).bind(id, deletedAt, expectedEpoch, expectedEpoch).run();

    const res2 = await this.db.prepare(`
      DELETE FROM pastes WHERE id = ?
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    `).bind(id, expectedEpoch).run();

    if (res1.meta.changes === 0 && res2.meta.changes === 0) await this.assertNotFenced(expectedEpoch);
  }

  async getTombstonesBatch(lastId: string, limit: number): Promise<{id: string, deleted_at: number, epoch: number | null}[]> {
    const res = await this.db.prepare(`
      SELECT id, deleted_at, epoch FROM sync_tombstones
      WHERE id > ?
      ORDER BY id ASC
      LIMIT ?
    `).bind(lastId, limit).all<{id: string, deleted_at: number, epoch: number | null}>();
    return res.results || [];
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

