with open('worker/services/sync-service.ts', 'r') as f:
    content = f.read()
content = content.replace("export async function sendSyncEvent(\n  env: Env,", "export async function sendSyncEvent(\n  db: any,\n  env: Env,")
content = content.replace("if (!env.DB_SYNC_QUEUE) return;", "if (db.constructor.name !== 'PostgresAdapter') return;\n  if (!env.DB_SYNC_QUEUE) return;")
with open('worker/services/sync-service.ts', 'w') as f:
    f.write(content)
