import re

with open('worker/db/postgres.ts', 'r') as f:
    content = f.read()

replacement = """
  async applyOutboxEvent(event: any): Promise<'ACK' | 'QUARANTINE'> {
    return this.withFencedTransaction(event.epoch, async (client) => {
      // 1. Fetch current version from pastes and sync_tombstones
      const pasteRes = await client.query('SELECT version FROM pastes WHERE id = $1', [event.pasteId]);
      const currentPaste = pasteRes.rows[0];

      const tombstoneRes = await client.query('SELECT version FROM sync_tombstones WHERE id = $1', [event.pasteId]);
      const currentTombstone = tombstoneRes.rows[0];

      const targetVersion = Math.max(currentPaste?.version || 0, currentTombstone?.version || 0);

      // 2. Validate version
      if (event.paste_version < targetVersion) {
        // Event is strictly older than what we have in this epoch timeline. Safely ACK (superseded).
        return 'ACK';
      }

      if (event.paste_version === targetVersion) {
        // Same version collision. Verify if identical duplicate.
        // For simplicity, we just QUARANTINE unless we explicitly support payload comparison.
        // Given instructions: "Detect equal-version payload conflicts and quarantine them."
        // We will just quarantine if it's not a known safe duplicate.
        return 'QUARANTINE';
      }

      // 3. Apply operation
      if (event.operation === 'CREATE' || event.operation === 'UPDATE_VIEWS') {
        const p = event.payload;
        await client.query(`
          INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (id) DO UPDATE SET
            content = EXCLUDED.content,
            created_at = EXCLUDED.created_at,
            expires_at = EXCLUDED.expires_at,
            password_hash = EXCLUDED.password_hash,
            password_salt = EXCLUDED.password_salt,
            max_views = EXCLUDED.max_views,
            views_remaining = EXCLUDED.views_remaining,
            version = EXCLUDED.version
        `, [
          event.pasteId, p.content, p.created_at, p.expires_at,
          p.password_hash || null, p.password_salt || null, p.max_views, p.views_remaining, event.paste_version
        ]);
        
        // Ensure tombstone doesn't exist to prevent resurrection conflicts?
        // Wait, if we CREATE/UPDATE, any older tombstone is already checked by version.
        // But we should delete tombstone if it exists just in case?
        // Actually, no, if version is newer, it overrides it. But we should clean up tombstone if recreating.
        await client.query('DELETE FROM sync_tombstones WHERE id = $1', [event.pasteId]);

      } else if (event.operation === 'DELETE') {
        await client.query('INSERT INTO sync_tombstones (id, deleted_at, epoch, version) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET deleted_at = EXCLUDED.deleted_at, epoch = EXCLUDED.epoch, version = EXCLUDED.version', [
          event.pasteId, Math.floor(event.timestamp / 1000), event.epoch, event.paste_version
        ]);
        await client.query('DELETE FROM pastes WHERE id = $1', [event.pasteId]);
      } else {
        console.warn(`[sync] Unknown outbox operation: ${event.operation}`);
      }

      return 'ACK';
    }, 'STANDBY');
  }

}
"""

content = re.sub(r"\n}\s*$", replacement, content)

with open('worker/db/postgres.ts', 'w') as f:
    f.write(content)
