import re

with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

missing_methods = """
  private async assertNotFenced(expectedEpoch: number): Promise<void> {
    const state = await this.getAuthorityState();
    if (!state || state.epoch !== expectedEpoch) {
      throw new EpochMismatchError(`Fenced: DB epoch mismatch or not primary`);
    }
  }

  async syncForceUpsert(paste: PasteRow, expectedEpoch: number): Promise<void> {
    // Basic implementation for reconciliation test
    await this.db.prepare(`
      INSERT OR REPLACE INTO pastes (id, content, created_at, expires_at, max_views, views_remaining, version)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(paste.id, paste.content, paste.created_at, paste.expires_at, paste.max_views, paste.views_remaining, paste.version || 1).run();
  }
"""

content = content.replace("  async syncCreatePaste(", missing_methods + "\n  async syncCreatePaste(")

with open('worker/db/d1.ts', 'w') as f:
    f.write(content)
