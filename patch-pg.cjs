const fs = require('fs');
let code = fs.readFileSync('worker/db/postgres.ts', 'utf8');

// Replace deletePaste
code = code.replace(
  /async deletePaste\(id: string, expectedEpoch: number\): Promise<void> \{\n    return this\.withFencedTransaction\(expectedEpoch, async \(client\) => \{\n      await client\.query\('DELETE FROM pastes WHERE id = \$1', \[id\]\);\n    \}\);\n  \}/,
  `async deletePaste(id: string, expectedEpoch: number): Promise<void> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const now = Math.floor(Date.now() / 1000);
      await client.query('INSERT INTO sync_tombstones (id, deleted_at, epoch) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [id, now, expectedEpoch]);
      await client.query('DELETE FROM pastes WHERE id = $1', [id]);
    });
  }`
);

// Replace deleteAndReturnGet
code = code.replace(
  /async deleteAndReturnGet\(id: string, now: number, expectedEpoch: number\): Promise<PasteRow \| null> \{\n    return this\.withFencedTransaction\(expectedEpoch, async \(client\) => \{\n      const delRes = await client\.query<PasteRow>\(`\n        DELETE FROM pastes\n        WHERE id = \$1\n          AND password_hash IS NULL\n          AND \(expires_at IS NULL OR expires_at > \$2\)\n          AND views_remaining = 1\n        RETURNING id, content, created_at, expires_at, max_views, views_remaining\n      `, \[id, now\]\);\n      return \(delRes\.rows && delRes\.rows\.length > 0\) \? delRes\.rows\[0\] : null;\n    \}\);\n  \}/,
  `async deleteAndReturnGet(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const delRes = await client.query<PasteRow>(\`
        DELETE FROM pastes
        WHERE id = $1
          AND password_hash IS NULL
          AND (expires_at IS NULL OR expires_at > $2)
          AND views_remaining = 1
        RETURNING id, content, created_at, expires_at, max_views, views_remaining
      \`, [id, now]);
      const row = (delRes.rows && delRes.rows.length > 0) ? delRes.rows[0] : null;
      if (row) {
        await client.query('INSERT INTO sync_tombstones (id, deleted_at, epoch) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [id, now, expectedEpoch]);
      }
      return row;
    });
  }`
);

// Replace deleteAndReturnUnlock
code = code.replace(
  /async deleteAndReturnUnlock\(id: string, now: number, expectedEpoch: number\): Promise<PasteRow \| null> \{\n    return this\.withFencedTransaction\(expectedEpoch, async \(client\) => \{\n      const delRes = await client\.query<PasteRow>\(`\n        DELETE FROM pastes\n        WHERE id = \$1\n          AND \(expires_at IS NULL OR expires_at > \$2\)\n          AND views_remaining = 1\n        RETURNING id, content, created_at, expires_at, max_views, views_remaining, password_hash, password_salt\n      `, \[id, now\]\);\n      return \(delRes\.rows && delRes\.rows\.length > 0\) \? delRes\.rows\[0\] : null;\n    \}\);\n  \}/,
  `async deleteAndReturnUnlock(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const delRes = await client.query<PasteRow>(\`
        DELETE FROM pastes
        WHERE id = $1
          AND (expires_at IS NULL OR expires_at > $2)
          AND views_remaining = 1
        RETURNING id, content, created_at, expires_at, max_views, views_remaining, password_hash, password_salt
      \`, [id, now]);
      const row = (delRes.rows && delRes.rows.length > 0) ? delRes.rows[0] : null;
      if (row) {
        await client.query('INSERT INTO sync_tombstones (id, deleted_at, epoch) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [id, now, expectedEpoch]);
      }
      return row;
    });
  }`
);

fs.writeFileSync('worker/db/postgres.ts', code);
console.log('postgres.ts patched!');
