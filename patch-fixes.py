import re

with open('worker/__tests__/paste-service.test.ts', 'r') as f:
    content = f.read()

replacement = """
      const collisionDB = {
        batch: vi.fn(async (statements: any[]) => {
          insertCount++;
          if (insertCount === 1) return [{ meta: { changes: 0 } }, { meta: { changes: 0 } }];
          return [{ meta: { changes: 1 } }, { meta: { changes: 1 } }];
        }),
        prepare: vi.fn((sql: string) => ({
"""

content = content.replace(
"""      const collisionDB = {
        prepare: vi.fn((sql: string) => ({""", replacement)

with open('worker/__tests__/paste-service.test.ts', 'w') as f:
    f.write(content)

with open('worker/__tests__/d1-tombstone.test.ts', 'r') as f:
    content2 = f.read()
content2 = content2.replace("expect(stmts[0].query).toContain('INSERT INTO sync_tombstones (id, deleted_at, epoch)')", "expect(stmts[0].query).toContain('INSERT INTO sync_tombstones (id, deleted_at, epoch, version)')")
with open('worker/__tests__/d1-tombstone.test.ts', 'w') as f:
    f.write(content2)

