with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

methods = """
  async acquireOutboxLeases(now: number, limit: number, leaseExpirySeconds: number): Promise<any[]> {
    const results = await this.db.prepare(`
      UPDATE sync_outbox
      SET status = 'PROCESSING', locked_at = ?, retry_count = retry_count + 1
      WHERE sequence_id IN (
        SELECT sequence_id FROM sync_outbox
        WHERE status = 'PENDING'
           OR (status = 'PROCESSING' AND locked_at < ?)
        ORDER BY sequence_id ASC
        LIMIT ?
      )
      RETURNING *
    `).bind(now, now - leaseExpirySeconds, limit).all();
    return results.results || [];
  }

  async updateOutboxStatus(sequenceId: number, status: string): Promise<void> {
    await this.db.prepare(`
      UPDATE sync_outbox
      SET status = ?, locked_at = NULL
      WHERE sequence_id = ?
    `).bind(status, sequenceId).run();
  }
"""

content = content.replace("export class D1Adapter implements DatabaseAdapter {", "export class D1Adapter implements DatabaseAdapter {\n" + methods)

with open('worker/db/d1.ts', 'w') as f:
    f.write(content)
