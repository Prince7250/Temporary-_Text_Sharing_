with open('worker/index.ts', 'r') as f:
    content = f.read()

replacement = """        if (event.source === 'D1') {
          // --- Phase 5I.3: Process D1 outbox event to PG ---
          if (!env.HYPERDRIVE) {
            throw new Error(`[sync] PG database required to process D1 outbox event`);
          }
          const { PostgresAdapter } = await import('./db/postgres');
          const pgAdapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
          const { processD1OutboxEvent } = await import('./services/outbox-sweeper');
          await processD1OutboxEvent(event, env, d1Adapter, pgAdapter);
          message.ack();
        } else if (event.source === 'WAKEUP') {
          const { runOutboxSweeper } = await import('./services/outbox-sweeper');
          await runOutboxSweeper(env);
          message.ack();
        } else {"""
content = content.replace("        if (event.source === 'D1') {\n          // --- Phase 5I.3: Process D1 outbox event to PG ---\n          if (!env.HYPERDRIVE) {\n            throw new Error(`[sync] PG database required to process D1 outbox event`);\n          }\n          const { PostgresAdapter } = await import('./db/postgres');\n          const pgAdapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);\n          const { processD1OutboxEvent } = await import('./services/outbox-sweeper');\n          await processD1OutboxEvent(event, env, d1Adapter, pgAdapter);\n          message.ack();\n        } else {", replacement)

with open('worker/index.ts', 'w') as f:
    f.write(content)
