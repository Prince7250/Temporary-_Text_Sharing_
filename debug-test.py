with open('worker/index.ts', 'r') as f:
    content = f.read()

content = content.replace("if (event.source === 'D1') {", "console.log('REACHED D1 OUTBOX EVENT'); if (event.source === 'D1') {")

with open('worker/index.ts', 'w') as f:
    f.write(content)
