with open('worker/__tests__/phase4e-regression.test.ts', 'r') as f:
    content = f.read()

content = content.replace("vi.mocked(dbManager.getActiveDatabase).mockResolvedValue({", "(dbManager.getActiveDatabase as any).mockResolvedValue({")

with open('worker/__tests__/phase4e-regression.test.ts', 'w') as f:
    f.write(content)
