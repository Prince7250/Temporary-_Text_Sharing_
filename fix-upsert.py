with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

replacement = """  async syncForceUpsert(paste: PasteRow, expectedEpoch: number): Promise<void> {
    await this.db.prepare(`
      INSERT OR REPLACE INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?
    `).bind(
      paste.id, paste.content, paste.created_at, paste.expires_at, 
      paste.password_hash || null, paste.password_salt || null, 
      paste.max_views, paste.views_remaining, paste.version || 1, expectedEpoch
    ).run();
  }"""
content = content.replace("  async syncForceUpsert(paste: PasteRow, expectedEpoch: number): Promise<void> {\n    // Basic implementation for reconciliation test\n    await this.db.prepare(`\n      INSERT OR REPLACE INTO pastes (id, content, created_at, expires_at, max_views, views_remaining, version)\n      VALUES (?, ?, ?, ?, ?, ?, ?)\n    `).bind(paste.id, paste.content, paste.created_at, paste.expires_at, paste.max_views, paste.views_remaining, paste.version || 1).run();\n  }", replacement)

with open('worker/db/d1.ts', 'w') as f:
    f.write(content)
