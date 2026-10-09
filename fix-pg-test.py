with open('worker/__tests__/pg-outbox-fencing.test.ts', 'r') as f:
    content = f.read()

content = content.replace("new PostgresAdapter('mock')", "new PostgresAdapter('postgres://mock:mock@mock:5432/mock')")

with open('worker/__tests__/pg-outbox-fencing.test.ts', 'w') as f:
    f.write(content)
