const fs = require('fs');
let c = fs.readFileSync('worker/db/d1.ts', 'utf8');
c = c.replace(/  async syncForceUpsert.*?(?=  async getTombstonesBatch)/s, `  async syncForceUpsert(paste: PasteRow, expectedEpoch: number): Promise<void> {
    await this.db.prepare(\`
      DELETE FROM sync_tombstones WHERE id = ?
      AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    \`).bind(paste.id, expectedEpoch).run();

    const res = await this.db.prepare(\`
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
    \`).bind(
      paste.id, paste.content, paste.created_at, paste.expires_at,
      paste.password_hash, paste.password_salt, paste.max_views, paste.views_remaining,
      expectedEpoch
    ).run();
    if (res.meta.changes === 0) await this.assertNotFenced(expectedEpoch);
  }

  async syncCreatePaste(paste: PasteRow, expectedEpoch: number): Promise<void> {
    const res = await this.db.prepare(\`
      INSERT OR IGNORE INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM sync_tombstones WHERE id = ?)
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    \`).bind(
      paste.id, paste.content, paste.created_at, paste.expires_at,
      paste.password_hash, paste.password_salt, paste.max_views, paste.views_remaining,
      paste.id, expectedEpoch
    ).run();
    if (res.meta.changes === 0) await this.assertNotFenced(expectedEpoch);
  }

  async syncUpdateViews(id: string, viewsRemaining: number, expectedEpoch: number): Promise<void> {
    const res = await this.db.prepare(\`
      UPDATE pastes
      SET views_remaining = ?
      WHERE id = ? AND (views_remaining IS NULL OR views_remaining > ?)
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    \`).bind(viewsRemaining, id, viewsRemaining, expectedEpoch).run();
    if (res.meta.changes === 0) await this.assertNotFenced(expectedEpoch);
  }

  async syncDeletePaste(id: string, deletedAt: number, expectedEpoch: number): Promise<void> {
    const res1 = await this.db.prepare(\`
      INSERT OR IGNORE INTO sync_tombstones (id, deleted_at)
      SELECT ?, ?
      WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    \`).bind(id, deletedAt, expectedEpoch).run();

    const res2 = await this.db.prepare(\`
      DELETE FROM pastes WHERE id = ?
        AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    \`).bind(id, expectedEpoch).run();

    if (res1.meta.changes === 0 && res2.meta.changes === 0) await this.assertNotFenced(expectedEpoch);
  }

`);
fs.writeFileSync('worker/db/d1.ts', c);
