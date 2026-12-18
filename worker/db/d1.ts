import { PasteRow, SystemState, EpochMismatchError } from '../types';
import type { DatabaseAdapter } from './adapter';

export class D1Adapter implements DatabaseAdapter {

  async acquireOutboxLeases(now: number, leaseExpirySeconds: number, limit: number): Promise<any[]> {
    const results = await this.db.prepare(`
      UPDATE sync_outbox
      SET status = 'PROCESSING', locked_at = ?, retry_count = retry_count + 1
      WHERE sequence_id IN (
        SELECT candidate.sequence_id FROM sync_outbox AS candidate
        WHERE (candidate.status = 'PENDING'
           OR (candidate.status = 'PROCESSING' AND candidate.locked_at < ?))
          AND NOT EXISTS (
            SELECT 1 FROM sync_outbox AS older
            WHERE older.paste_id = candidate.paste_id
              AND older.sequence_id < candidate.sequence_id
              AND older.status IN ('PENDING', 'PROCESSING')
          )
        ORDER BY sequence_id ASC
        LIMIT ?
      )
      RETURNING *
    `).bind(now, now - leaseExpirySeconds, limit).all();
    return results.results || [];
  }

  async ownsOutboxLease(sequenceId: number, lockedAt: number, retryCount: number, leaseSeconds: number): Promise<boolean> {
    const row = await this.db.prepare(
      `SELECT 1 AS owned FROM sync_outbox
       WHERE sequence_id = ? AND status = 'PROCESSING' AND locked_at = ? AND retry_count = ?
         AND locked_at > ?`
    ).bind(sequenceId, lockedAt, retryCount, Math.floor(Date.now() / 1000) - leaseSeconds).first();
    return row != null;
  }

  async updateOutboxStatus(sequenceId: number, status: string, lease?: { lockedAt: number; retryCount: number }): Promise<void> {
    if (status !== 'DONE' && status !== 'QUARANTINED') throw new Error('Invalid outbox terminal status');
    if (lease && (!Number.isSafeInteger(lease.lockedAt) || !Number.isSafeInteger(lease.retryCount))) {
      throw new Error('Invalid outbox lease');
    }
    // A scheduled claimant may only finish its own lease. A direct Queue event may
    // finish an unclaimed PENDING row, but cannot overwrite an active claimant.
    const statement = lease
      ? this.db.prepare(`
          UPDATE sync_outbox SET status = ?, locked_at = NULL
          WHERE sequence_id = ? AND status = 'PROCESSING' AND locked_at = ? AND retry_count = ?
            AND locked_at > ?
        `).bind(status, sequenceId, lease.lockedAt, lease.retryCount, Math.floor(Date.now() / 1000) - 30)
      : this.db.prepare(`
          UPDATE sync_outbox SET status = ?, locked_at = NULL
          WHERE sequence_id = ? AND status = 'PENDING' AND locked_at IS NULL
        `).bind(status, sequenceId);
    const result = await statement.run();
    if (result?.success !== true || !Number.isSafeInteger(result.meta?.changes)) {
      throw new Error('Outbox acknowledgment outcome unknown');
    }
    if (result.meta.changes === 1) return;
    if (result.meta.changes !== 0) throw new Error('Unexpected outbox acknowledgment row count');

    const current = await this.db.prepare(
      'SELECT status, locked_at, retry_count FROM sync_outbox WHERE sequence_id = ?'
    ).bind(sequenceId).first<{ status: string; locked_at: number | null; retry_count: number }>();
    if (current?.status === status && current.locked_at === null) return; // Already terminal, same outcome.
    throw new Error('Outbox acknowledgment conflict or missing row');
  }

  constructor(private db: D1Database) {}

  private async checkFencedResult(changes: number | undefined, expectedEpoch: number): Promise<void> {
    if (changes === 0) {
      const state = await this.getAuthorityState();
      if (!state || state.epoch !== expectedEpoch || state.status !== 'PRIMARY') {
        throw new EpochMismatchError(`Epoch mismatch or database is not PRIMARY. Expected epoch: ${expectedEpoch}`);
      }
    }
  }


  private createPayload(paste: Partial<PasteRow>, operation: string, version: number): string {
    const payload = { ...paste, version };
    return JSON.stringify(payload);
  }

  async insertPaste(paste: PasteRow, expectedEpoch: number): Promise<boolean> {
    const now = Math.floor(Date.now() / 1000);
    const payload = this.createPayload(paste, 'CREATE', 1);
    
    const results = await this.db.batch([
      this.db.prepare(`
        INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1
        WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
          AND NOT EXISTS (SELECT 1 FROM sync_tombstones WHERE id = ?)
      `).bind(
        paste.id, paste.content, paste.created_at, paste.expires_at,
        paste.password_hash, paste.password_salt, paste.max_views, paste.views_remaining,
        expectedEpoch, paste.id
      ),
      this.db.prepare(`
        INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at)
        SELECT 'CREATE', ?, ?, ?, 1, ?
        WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(paste.id, payload, expectedEpoch, now, expectedEpoch)
    ]);

    await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);
    return !!(results[0].meta?.changes && results[0].meta.changes > 0);
  }

  async getPaste(id: string): Promise<PasteRow | null> {
    const row = await this.db
      .prepare('SELECT id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version FROM pastes WHERE id = ?')
      .bind(id)
      .first<PasteRow>();
    return row || null;
  }

  async deletePaste(id: string, expectedEpoch: number): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const results = await this.db.batch([
      this.db.prepare(`
        INSERT INTO sync_tombstones (id, deleted_at, epoch, version)
        SELECT id, ?, ?, version + 1 FROM pastes
        WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(now, expectedEpoch, id, expectedEpoch),
      this.db.prepare(`
        INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at)
        SELECT 'DELETE', id, '{}', ?, version + 1, ? FROM pastes
        WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(expectedEpoch, now, id, expectedEpoch),
      this.db.prepare(`
        DELETE FROM pastes WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(id, expectedEpoch)
    ]);
    await this.checkFencedResult(results[2].meta?.changes, expectedEpoch);
  }

  async decrementViewLimitGet(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    const results = await this.db.batch<PasteRow>([
      this.db.prepare(`
        UPDATE pastes
        SET views_remaining = views_remaining - 1, version = version + 1
        WHERE id = ?
          AND password_hash IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining > 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
        RETURNING id, content, created_at, expires_at, max_views, views_remaining, version
      `).bind(id, now, expectedEpoch),
      this.db.prepare(`
        INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at)
        SELECT 'UPDATE_VIEWS', id,
          json_object('views_remaining', views_remaining, 'version', version),
          ?, version, ?
        FROM pastes WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(expectedEpoch, now, id, expectedEpoch)
    ]);
    const returned = (results[0].results && results[0].results.length > 0) ? results[0].results[0] : null;
    if (!returned) await this.checkFencedResult(0, expectedEpoch);
    return returned;
  }

  async deleteAndReturnGet(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    const results = await this.db.batch<PasteRow>([
      this.db.prepare(`
        INSERT INTO sync_tombstones (id, deleted_at, epoch, version)
        SELECT id, ?, ?, version + 1 FROM pastes
        WHERE id = ?
          AND password_hash IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(Math.floor(Date.now()/1000), expectedEpoch, id, now, expectedEpoch),
      this.db.prepare(`
        INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at)
        SELECT 'DELETE', id, '{}', ?, version + 1, ? FROM pastes
        WHERE id = ?
          AND password_hash IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(expectedEpoch, Math.floor(Date.now()/1000), id, now, expectedEpoch),
      this.db.prepare(`
        DELETE FROM pastes
        WHERE id = ?
          AND password_hash IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
        RETURNING id, content, created_at, expires_at, max_views, views_remaining, version
      `).bind(id, now, expectedEpoch)
    ]);
    const returned = (results[2].results && results[2].results.length > 0) ? results[2].results[0] : null;
    if (!returned) await this.checkFencedResult(0, expectedEpoch);
    return returned;
  }

  async decrementViewLimitUnlock(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    const results = await this.db.batch<PasteRow>([
      this.db.prepare(`
        UPDATE pastes
        SET views_remaining = views_remaining - 1,
            version = version + 1
        WHERE id = ?
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining > 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
        RETURNING id, content, created_at, expires_at, max_views, views_remaining, version
      `).bind(id, now, expectedEpoch),
      this.db.prepare(`
        INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at)
        SELECT 'UPDATE_VIEWS', id,
          json_object('views_remaining', views_remaining, 'version', version),
          ?, version, ?
        FROM pastes WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(expectedEpoch, Math.floor(Date.now()/1000), id, expectedEpoch)
    ]);
    const returned = (results[0].results && results[0].results.length > 0) ? results[0].results[0] : null;
    if (!returned) await this.checkFencedResult(0, expectedEpoch);
    return returned;
  }

  async deleteAndReturnUnlock(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    const results = await this.db.batch<PasteRow>([
      this.db.prepare(`
        INSERT INTO sync_tombstones (id, deleted_at, epoch, version)
        SELECT id, ?, ?, version + 1 FROM pastes
        WHERE id = ?
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(Math.floor(Date.now()/1000), expectedEpoch, id, now, expectedEpoch),
      this.db.prepare(`
        INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at)
        SELECT 'DELETE', id, '{}', ?, version + 1, ? FROM pastes
        WHERE id = ?
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(expectedEpoch, Math.floor(Date.now()/1000), id, now, expectedEpoch),
      this.db.prepare(`
        DELETE FROM pastes
        WHERE id = ?
          AND (expires_at IS NULL OR expires_at > ?)
          AND views_remaining = 1
          AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
        RETURNING id, content, created_at, expires_at, max_views, views_remaining, version
      `).bind(id, now, expectedEpoch)
    ]);
    const returned = (results[2].results && results[2].results.length > 0) ? results[2].results[0] : null;
    if (!returned) await this.checkFencedResult(0, expectedEpoch);
    return returned;
  }

  async cleanupExpired(now: number, batchSize: number, expectedEpoch: number): Promise<string[]> {
    const toDeleteRes = await this.db.prepare(`
      SELECT id FROM pastes WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ?
    `).bind(now, batchSize).all<{id: string}>();
    
    if (!toDeleteRes.results || toDeleteRes.results.length === 0) return [];
    const ids = toDeleteRes.results.map(r => r.id);

    const statements = [];
    const currentNow = Math.floor(Date.now() / 1000);
    for (const id of ids) {
      statements.push(this.db.prepare(`
        INSERT INTO sync_tombstones (id, deleted_at, epoch, version)
        SELECT id, ?, ?, version + 1 FROM pastes
        WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(currentNow, expectedEpoch, id, expectedEpoch));
      
      statements.push(this.db.prepare(`
        INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at)
        SELECT 'DELETE', id, '{}', ?, version + 1, ? FROM pastes
        WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      `).bind(expectedEpoch, currentNow, id, expectedEpoch));
    }

    const placeholders = ids.map(() => '?').join(',');
    statements.push(this.db.prepare(`
      DELETE FROM pastes
      WHERE id IN (${placeholders})
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?
      RETURNING id
    `).bind(...ids, expectedEpoch));

    const results = await this.db.batch<any>(statements);
    const deleteResult = results[results.length - 1];

    if (!deleteResult.results || deleteResult.results.length === 0) {
      await this.checkFencedResult(0, expectedEpoch);
    }
    return deleteResult.results ? deleteResult.results.map((r: any) => r.id) : [];
  }


  private async assertNotFenced(expectedEpoch: number): Promise<void> {
    const state = await this.getAuthorityState();
    if (!state || state.epoch !== expectedEpoch) {
      throw new EpochMismatchError(`Fenced: DB epoch mismatch or not primary`);
    }
  }

  async syncForceUpsert(paste: PasteRow, expectedEpoch: number): Promise<void> {
    await this.db.prepare(`
      INSERT OR REPLACE INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    `).bind(
      paste.id, paste.content, paste.created_at, paste.expires_at, 
      paste.password_hash || null, paste.password_salt || null, 
      paste.max_views, paste.views_remaining, paste.version || 1, expectedEpoch
    ).run();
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
  async getPastesBatch(lastId: string, limit: number): Promise<PasteRow[]> { throw new Error('Not implemented'); }
  async getPastesByIds(ids: string[]): Promise<PasteRow[]> { throw new Error('Not implemented'); }
}
