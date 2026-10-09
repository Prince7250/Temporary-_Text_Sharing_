with open('worker/index.ts', 'r') as f:
    content = f.read()

import re

replacement = """  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      const deleted = await cleanupExpired(env);
      console.log(`Cleanup: deleted ${deleted} expired paste(s).`);
    } catch (error) {
      console.error('Cleanup failed:', error);
    }

    try {
      const { runReconciliation } = await import('./services/reconciliation-service');
      const stats = await runReconciliation(env);
      console.log(`Reconciliation stats:`, stats);
    } catch (error) {
      console.error('Reconciliation failed:', error);
    }

    try {
      const { runOutboxSweeper } = await import('./services/outbox-sweeper');
      await runOutboxSweeper(env);
    } catch (error) {
      console.error('Outbox sweeper failed:', error);
    }
  },"""
content = re.sub(r"\s+async scheduled\(controller: ScheduledController, env: Env, ctx: ExecutionContext\): Promise<void> \{.*?\s*\},(?=\s+async queue)", replacement, content, flags=re.DOTALL)


replacement_queue = """          if (event.source === 'D1') {
            // --- Phase 5I.3: Process D1 outbox event to PG ---
            if (!env.HYPERDRIVE) {
              throw new Error(`[sync] PG database required to process D1 outbox event`);
            }
            const { PostgresAdapter } = await import('./db/postgres');
            const pgAdapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
            const { processD1OutboxEvent } = await import('./services/outbox-sweeper');
            await processD1OutboxEvent(event, env, d1Adapter, pgAdapter);
            message.ack();
          } else {"""
content = re.sub(r"\s+if \(event\.source === 'D1'\) \{.*?(?=\s+else \{)", replacement_queue, content, flags=re.DOTALL)

with open('worker/index.ts', 'w') as f:
    f.write(content)
