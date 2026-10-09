import re

with open('worker/__tests__/d1-tombstone.test.ts', 'r') as f:
    content = f.read()

content = content.replace("createMockD1([{ meta: { changes: 1 } }, { meta: { changes: 1 } }])", "createMockD1([{ meta: { changes: 1 } }, { meta: { changes: 1 } }, { meta: { changes: 1 } }])")
content = content.replace("createMockD1([{ meta: { changes: 0 } }, { meta: { changes: 0 } }])", "createMockD1([{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }])")
content = content.replace("expect(stmts.length).toBe(2);", "expect(stmts.length).toBe(3);")

with open('worker/__tests__/d1-tombstone.test.ts', 'w') as f:
    f.write(content)
