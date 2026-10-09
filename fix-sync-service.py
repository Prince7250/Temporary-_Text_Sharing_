with open('worker/services/sync-service.ts', 'r') as f:
    content = f.read()

content = content.replace("if (!env.DB_SYNC_QUEUE) return;", "if (!env.DB_SYNC_QUEUE) return;\n    if (!env.HYPERDRIVE) return;", 1)

with open('worker/services/sync-service.ts', 'w') as f:
    f.write(content)
