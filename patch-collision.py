with open('worker/__tests__/paste-service.test.ts', 'r') as f:
    lines = f.readlines()

for i, line in enumerate(lines):
    if "const collisionDB =" in line:
        lines.insert(i+1, "        batch: vi.fn(async (statements: any[]) => { insertCount++; if (insertCount === 1) return [{ meta: { changes: 0 } }, { meta: { changes: 0 } }]; return [{ meta: { changes: 1 } }, { meta: { changes: 1 } }]; }),\n")
        break

with open('worker/__tests__/paste-service.test.ts', 'w') as f:
    f.writelines(lines)
