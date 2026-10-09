with open('worker/index.ts', 'r') as f:
    content = f.read()
content = content.replace("if (result === 'QUARANTINED')", "if (result === 'QUARANTINE')")
with open('worker/index.ts', 'w') as f:
    f.write(content)
