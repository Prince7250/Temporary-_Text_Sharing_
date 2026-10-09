with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

content = content.replace("constructor(private db: D1Database) {}", "constructor(public db: D1Database, private queue?: any) {}")

# Also we need to add RETURNING to all INSERT INTO sync_outbox statements
content = content.replace(
    "INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at)",
    "INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at)"
)
# Wait, replacing all is error prone with python replace. Let's use a robust patch script.
