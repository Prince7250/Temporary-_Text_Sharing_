const fs = require('fs');
const content = fs.readFileSync('worker/db/d1.ts', 'utf-8');

const updated = content
  .replace(
    '  async syncForceUpsert(paste: PasteRow, expectedEpoch: number): Promise<void> {',
    `  private async assertNotFenced(expectedEpoch: number): Promise<void> {
    const state = await this.getAuthorityState();
    if (!state) throw new Error('D1 authority state unavailable');
    if (state.epoch !== expectedEpoch || state.status !== 'STANDBY') {
      throw new Error(\`Fenced: D1 state changed to epoch \${state.epoch}, status \${state.status} during operation.\`);
    }
  }

  async syncForceUpsert(paste: PasteRow, expectedEpoch: number): Promise<void> {`
  )
  .replace(
    '    await this.db.prepare(`\n      INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)',
    '    const res = await this.db.prepare(`\n      INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)'
  )
  .replace(
    /      expectedEpoch\n    \)\.run\(\);\n  }\n\n  async syncCreatePaste/g,
    '      expectedEpoch\n    ).run();\n\n    if (res.meta.changes === 0) await this.assertNotFenced(expectedEpoch);\n  }\n\n  async syncCreatePaste'
  )
  .replace(
    '    await this.db.prepare(`\n      INSERT OR IGNORE INTO pastes',
    '    const res = await this.db.prepare(`\n      INSERT OR IGNORE INTO pastes'
  )
  .replace(
    /      paste\.id, expectedEpoch\n    \)\.run\(\);\n  }\n\n  async syncUpdateViews/g,
    '      paste.id, expectedEpoch\n    ).run();\n\n    if (res.meta.changes === 0) await this.assertNotFenced(expectedEpoch);\n  }\n\n  async syncUpdateViews'
  )
  .replace(
    '    await this.db.prepare(`\n      UPDATE pastes',
    '    const res = await this.db.prepare(`\n      UPDATE pastes'
  )
  .replace(
    /      AND \(SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY'\) = \?\n    `\)\.bind\(viewsRemaining, id, viewsRemaining, expectedEpoch\)\.run\(\);\n  }\n\n  async syncDeletePaste/g,
    "      AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?\n    `).bind(viewsRemaining, id, viewsRemaining, expectedEpoch).run();\n\n    if (res.meta.changes === 0) await this.assertNotFenced(expectedEpoch);\n  }\n\n  async syncDeletePaste"
  )
  .replace(
    '    await this.db.prepare(`\n      INSERT OR IGNORE INTO sync_tombstones',
    '    const res1 = await this.db.prepare(`\n      INSERT OR IGNORE INTO sync_tombstones'
  )
  .replace(
    '    await this.db.prepare(`\n      DELETE FROM pastes',
    '    const res2 = await this.db.prepare(`\n      DELETE FROM pastes'
  )
  .replace(
    /      AND \(SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY'\) = \?\n    `\)\.bind\(id, expectedEpoch\)\.run\(\);\n  }\n\n  async getTombstonesBatch/g,
    "      AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'STANDBY') = ?\n    `).bind(id, expectedEpoch).run();\n\n    if (res1.meta.changes === 0 && res2.meta.changes === 0) {\n      await this.assertNotFenced(expectedEpoch);\n    }\n  }\n\n  async getTombstonesBatch"
  );

fs.writeFileSync('worker/db/d1.ts', updated);
console.log('done');
