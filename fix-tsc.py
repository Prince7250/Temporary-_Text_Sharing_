with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

replacement = """  async updateOutboxStatus(sequenceId: number, status: string): Promise<void> {
    await this.db.prepare('UPDATE sync_outbox SET status = ? WHERE sequence_id = ?').bind(status, sequenceId).run();
  }
}"""
content = content.replace("\n}", replacement)

with open('worker/db/d1.ts', 'w') as f:
    f.write(content)

with open('worker/index.ts', 'r') as f:
    content2 = f.read()

content2 = content2.replace("await d1Adapter.db.prepare('UPDATE sync_outbox SET status = ? WHERE sequence_id = ?').bind('QUARANTINED', event.sequence_id).run();", "await d1Adapter.updateOutboxStatus(event.sequence_id, 'QUARANTINED');")
content2 = content2.replace("await d1Adapter.db.prepare('UPDATE sync_outbox SET status = ? WHERE sequence_id = ?').bind('DONE', event.sequence_id).run();", "await d1Adapter.updateOutboxStatus(event.sequence_id, 'DONE');")

with open('worker/index.ts', 'w') as f:
    f.write(content2)

with open('worker/db/adapter.ts', 'r') as f:
    content3 = f.read()
content3 = content3.replace("getTombstonesBatch?(lastId: string, limit: number): Promise<{id: string, deleted_at: number, epoch: number | null}[]>;\n}", "getTombstonesBatch?(lastId: string, limit: number): Promise<{id: string, deleted_at: number, epoch: number | null}[]>;\n  updateOutboxStatus?(sequenceId: number, status: string): Promise<void>;\n}")
with open('worker/db/adapter.ts', 'w') as f:
    f.write(content3)

with open('worker/__tests__/pg-outbox-fencing.test.ts', 'r') as f:
    content4 = f.read()
import re
content4 = re.sub(r"import \{ vi \} from 'vitest';\n", "", content4)
content4 = content4.replace("expect(insertCall[1]).toContain(2);", "expect(insertCall![1]).toContain(2);")

with open('worker/__tests__/pg-outbox-fencing.test.ts', 'w') as f:
    f.write(content4)

with open('worker/__tests__/pg-queue-consumer.test.ts', 'r') as f:
    content5 = f.read()
content5 = content5.replace("mockD1Adapter = {\n      db: {\n        prepare: vi.fn().mockReturnThis(),\n        bind: vi.fn().mockReturnThis(),\n        run: vi.fn().mockResolvedValue({})\n      }", "mockD1Adapter = {\n      updateOutboxStatus: vi.fn().mockResolvedValue({}),")
content5 = content5.replace("expect(mockD1Adapter.db.prepare).toHaveBeenCalledWith('UPDATE sync_outbox SET status = ? WHERE sequence_id = ?');\n    expect(mockD1Adapter.db.bind).toHaveBeenCalledWith('DONE', 100);", "expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'DONE');")
content5 = content5.replace("expect(mockD1Adapter.db.prepare).toHaveBeenCalledWith('UPDATE sync_outbox SET status = ? WHERE sequence_id = ?');\n    expect(mockD1Adapter.db.bind).toHaveBeenCalledWith('QUARANTINED', 100);", "expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'QUARANTINED');")
content5 = content5.replace("expect(mockD1Adapter.db.bind).toHaveBeenCalledWith('QUARANTINED', 100);", "expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(100, 'QUARANTINED');")

with open('worker/__tests__/pg-queue-consumer.test.ts', 'w') as f:
    f.write(content5)
