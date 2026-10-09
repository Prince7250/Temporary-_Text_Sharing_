with open('worker/__tests__/sync-service.test.ts', 'r') as f:
    content = f.read()

content = content.replace("sendSyncEvent(env,", "sendSyncEvent({ constructor: { name: 'PostgresAdapter' } } as any, env,")
content = content.replace("sendSyncEvent(noQueueEnv,", "sendSyncEvent({ constructor: { name: 'PostgresAdapter' } } as any, noQueueEnv,")
content = content.replace("sendSyncEvent(d1PrimaryEnv,", "sendSyncEvent({ constructor: { name: 'PostgresAdapter' } } as any, d1PrimaryEnv,")

with open('worker/__tests__/sync-service.test.ts', 'w') as f:
    f.write(content)
