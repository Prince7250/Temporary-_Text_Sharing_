with open('worker/index.ts', 'r') as f:
    content = f.read()

content = content.replace("async scheduled(controller: ScheduledController", "async scheduled(event: ScheduledEvent")

with open('worker/index.ts', 'w') as f:
    f.write(content)

with open('worker/db/d1.ts', 'r') as f:
    content2 = f.read()

replacement = """  async acquireOutboxLeases(now: number, leaseExpirySeconds: number, limit: number): Promise<any[]> {
    const { results } = await this.db.prepare(`
      UPDATE sync_outbox
      SET status = 'PROCESSING', locked_at = ?, retry_count = retry_count + 1
      WHERE sequence_id IN (
        SELECT sequence_id FROM sync_outbox
        WHERE (status = 'PENDING')
           OR (status = 'PROCESSING' AND locked_at < ?)
        ORDER BY sequence_id ASC
        LIMIT ?
      )
      RETURNING *
    `).bind(now, now - leaseExpirySeconds, limit).all();
    return results || [];
  }
}"""
content2 = content2.replace("\n}", "\n" + replacement)
with open('worker/db/d1.ts', 'w') as f:
    f.write(content2)

with open('worker/db/adapter.ts', 'r') as f:
    content3 = f.read()
content3 = content3.replace("updateOutboxStatus?(sequenceId: number, status: string): Promise<void>;\n}", "updateOutboxStatus?(sequenceId: number, status: string): Promise<void>;\n  acquireOutboxLeases?(now: number, leaseExpirySeconds: number, limit: number): Promise<any[]>;\n}")
with open('worker/db/adapter.ts', 'w') as f:
    f.write(content3)

with open('worker/services/outbox-sweeper.ts', 'r') as f:
    content4 = f.read()
content4 = content4.replace("""  const { results: claimed } = await d1Adapter.db.prepare(`
    UPDATE sync_outbox
    SET status = 'PROCESSING', locked_at = ?, retry_count = retry_count + 1
    WHERE sequence_id IN (
      SELECT sequence_id FROM sync_outbox
      WHERE (status = 'PENDING')
         OR (status = 'PROCESSING' AND locked_at < ?)
      ORDER BY sequence_id ASC
      LIMIT ?
    )
    RETURNING *
  `).bind(now, now - LEASE_EXPIRY_SECONDS, BATCH_SIZE).all();""", "  const claimed = await d1Adapter.acquireOutboxLeases(now, LEASE_EXPIRY_SECONDS, BATCH_SIZE);")
with open('worker/services/outbox-sweeper.ts', 'w') as f:
    f.write(content4)
