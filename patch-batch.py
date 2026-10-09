with open('worker/__tests__/paste-service.test.ts', 'r') as f:
    content = f.read()

content = content.replace(
    "if (stmt.all) results.push(await stmt.all());",
    "if (stmt.sql && (stmt.sql.includes('INSERT') || stmt.sql.includes('UPDATE') || stmt.sql.includes('DELETE')) && !stmt.sql.includes('RETURNING')) results.push(await stmt.run()); else if (stmt.all) results.push(await stmt.all());"
)

with open('worker/__tests__/paste-service.test.ts', 'w') as f:
    f.write(content)
