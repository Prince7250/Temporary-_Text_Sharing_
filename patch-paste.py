with open('worker/services/paste-service.ts', 'r') as f:
    content = f.read()

content = content.replace("await sendSyncEvent(env,", "await sendSyncEvent(db, env,")

with open('worker/services/paste-service.ts', 'w') as f:
    f.write(content)
