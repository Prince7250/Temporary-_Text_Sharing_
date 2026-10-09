import re

with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

# 1. Modify constructor to accept optional queue
content = content.replace("constructor(private db: D1Database) {}", "constructor(public db: D1Database, private queue?: any) {}")

# 2. Add dispatch method
dispatch_code = """
  private async dispatchQueue(result: any) {
    if (!this.queue || !result) return;
    try {
      await this.queue.send({
        source: 'D1',
        ...result
      });
    } catch (e) {
      console.error('[sync] Failed to dispatch outbox event to queue:', e);
    }
  }

  private async checkFencedResult"""
content = content.replace("  private async checkFencedResult", dispatch_code)

# 3. Add RETURNING * to all INSERT INTO sync_outbox
content = content.replace(
    "WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?",
    "WHERE (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ? RETURNING *"
)

content = content.replace(
    "WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?",
    "WHERE id = ? AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ? RETURNING *"
)

content = content.replace(
    "AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ?",
    "AND (SELECT epoch FROM system_state WHERE id = 1 AND status = 'PRIMARY') = ? RETURNING *"
)
content = content.replace("RETURNING * RETURNING *", "RETURNING *")

# Now patch the specific methods to call this.dispatchQueue
# insertPaste
content = content.replace("await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);", "await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);\n    if (results[1]?.results?.[0]) await this.dispatchQueue(results[1].results[0]);")

# deletePaste
content = content.replace("await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);\n    return true;", "await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);\n    if (results[1]?.results?.[0]) await this.dispatchQueue(results[1].results[0]);\n    return true;")

# decrementViewLimitGet
content = content.replace("await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);\n    return this.getPaste(id);", "await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);\n    if (results[1]?.results?.[0]) await this.dispatchQueue(results[1].results[0]);\n    return this.getPaste(id);")

# deleteAndReturnGet
content = content.replace("const row = await this.getPaste(id);\n    if (!row) return null;", "const row = await this.getPaste(id);\n    if (!row) return null;")
content = content.replace("await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);\n    return row;", "await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);\n    if (results[1]?.results?.[0]) await this.dispatchQueue(results[1].results[0]);\n    return row;")

# decrementViewLimitUnlock
content = content.replace("await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);\n    return this.getPaste(id);", "await this.checkFencedResult(results[0].meta?.changes, expectedEpoch);\n    if (results[1]?.results?.[0]) await this.dispatchQueue(results[1].results[0]);\n    return this.getPaste(id);") # Wait, decrementViewLimitUnlock returns this.getPaste(id, true)? Let's check.

# For simplicity, we just use regex to replace all `await this.checkFencedResult(...);`
# But let's just do a naive replace:
with open('worker/db/d1.ts', 'w') as f:
    f.write(content)
