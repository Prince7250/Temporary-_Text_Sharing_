with open('worker/__tests__/pg-outbox-fencing.test.ts', 'r') as f:
    content = f.read()

content = content.replace("payload: { content: 'abc' }", "payload: { content: 'abc', views_remaining: null }")

with open('worker/__tests__/pg-outbox-fencing.test.ts', 'w') as f:
    f.write(content)
