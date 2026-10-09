import re

with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

def replacement(match):
    return """
  private createPayload(paste: Partial<PasteRow>, operation: string, version: number): string {
    const payload = { ...paste, version };
    delete payload.password_hash;
    delete payload.password_salt;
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
        SET views_remaining = CASE WHEN views_remaining IS NOT NULL THEN views_remaining - 1 ELSE NULL END,
            version = version + 1
        WHERE id = ?
          AND (expires_at IS NULL OR expires_at > ?)
          AND (views_remaining IS NULL OR views_remaining > 1)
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
"""

content = re.sub(
    r"  async insertPaste\(.*cleanupExpired\(.*?\).*?return deleteResult.*?\[\];\n  }",
    replacement,
    content,
    flags=re.DOTALL
)

with open('worker/db/d1.ts', 'w') as f:
    f.write(content)
