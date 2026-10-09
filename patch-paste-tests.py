import re

with open('worker/__tests__/paste-service.test.ts', 'r') as f:
    content = f.read()

content = re.sub(
    r'(const (paste|result|created) = await createPaste.*?;\n)',
    r'\1    if (\'error\' in \2) throw new Error("Creation failed: " + \2.error);\n',
    content
)

with open('worker/__tests__/paste-service.test.ts', 'w') as f:
    f.write(content)
