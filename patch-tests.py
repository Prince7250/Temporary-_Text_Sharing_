with open('worker/__tests__/paste-service.test.ts', 'r') as f:
    content = f.read()

content = content.replace(
    "if (stmt.sql && stmt.sql.includes('INSERT INTO sync_tombstones')) {",
    "if (stmt.sql && (stmt.sql.includes('INSERT INTO sync_tombstones') || stmt.sql.includes('sync_outbox'))) {"
)

with open('worker/__tests__/paste-service.test.ts', 'w') as f:
    f.write(content)
