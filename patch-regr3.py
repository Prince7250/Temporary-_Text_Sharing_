with open('worker/__tests__/phase4e-regression.test.ts', 'r') as f:
    content = f.read()

content = content.replace("vi.mock('../db/manager', () => ({\n  getActiveDatabase: vi.fn()\n}));", "")
content = content.replace("(dbManager.getActiveDatabase as any).mockResolvedValue({\n      adapter: mockD1,\n      expectedEpoch: 3\n    } as any);", "mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 3, primary_db: 'D1' });")

with open('worker/__tests__/phase4e-regression.test.ts', 'w') as f:
    f.write(content)
