with open('worker/__tests__/paste-service.test.ts', 'r') as f:
    content = f.read()

content = content.replace("if (sql.includes('DELETE FROM pastes') && sql.includes('WHERE id IN')) {", "if (sql.includes('SELECT id FROM pastes WHERE expires_at IS NOT NULL')) {")
content = content.replace("storage.delete(key);", "")
content = content.replace("if ((sql.includes('UPDATE pastes') || sql.includes('DELETE FROM pastes')) && sql.includes('RETURNING')) {", "if (sql.includes('DELETE FROM pastes') && sql.includes('WHERE id IN (')) {\n              for (const id of args) {\n                if (typeof id === 'string') storage.delete(id);\n              }\n              return { results: args.filter(a => typeof a === 'string').map(id => ({ id })) as unknown as T[] };\n            }\n\n            if ((sql.includes('UPDATE pastes') || sql.includes('DELETE FROM pastes')) && sql.includes('RETURNING')) {")

with open('worker/__tests__/paste-service.test.ts', 'w') as f:
    f.write(content)
