import re

with open('worker/__tests__/authority-state.test.ts', 'r') as f:
    content = f.read()

content = content.replace("batch: vi.fn().mockResolvedValue([{ meta: { changes: 0 } }, { meta: { changes: 0 } }])", "batch: vi.fn().mockResolvedValue([{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }])")
content = content.replace("batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }, { meta: { changes: 1 } }])", "batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }, { meta: { changes: 1 } }, { meta: { changes: 1 } }])")

with open('worker/__tests__/authority-state.test.ts', 'w') as f:
    f.write(content)
