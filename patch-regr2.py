with open('worker/__tests__/phase4e-regression.test.ts', 'r') as f:
    content = f.read()

content = content.replace("vi.mock('../db/manager');", "vi.mock('../db/manager', () => ({\n  getActiveDatabase: vi.fn()\n}));")

with open('worker/__tests__/phase4e-regression.test.ts', 'w') as f:
    f.write(content)
