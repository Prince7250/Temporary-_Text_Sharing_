with open('worker/__tests__/pg-outbox-fencing.test.ts', 'r') as f:
    content = f.read()

content = content.replace("if (sql.includes('SELECT epoch'))", "if (sql.includes('SELECT 1 FROM system_state'))")

with open('worker/__tests__/pg-outbox-fencing.test.ts', 'w') as f:
    f.write(content)
