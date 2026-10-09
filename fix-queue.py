with open('worker/index.ts', 'r') as f:
    content = f.read()

import re

replacement = """  async queue(batch: MessageBatch<any>, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (!env.DB) return;
    const { D1Adapter } = await import('./db/d1');
    const d1Adapter = new D1Adapter(env.DB);

    for (const message of batch.messages) {
      try {
        const event = message.body;
        
        if (!event || event.version !== 1) {
          console.warn(`[sync] Dropping unsupported or malformed event:`, event);
          message.ack();
          continue;
        }

        if (!event.epoch) {
          console.warn(`[sync] Dropping event without epoch:`, event);
          message.ack();
          continue;
        }

        if (event.source === 'D1') {
          // --- Phase 5I.3: Process D1 outbox event to PG ---
          if (!env.HYPERDRIVE) {
            throw new Error(`[sync] PG database required to process D1 outbox event`);
          }
          const { PostgresAdapter } = await import('./db/postgres');
          const pgAdapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
          const { processD1OutboxEvent } = await import('./services/outbox-sweeper');
          await processD1OutboxEvent(event, env, d1Adapter, pgAdapter);
          message.ack();
        } else {
          // --- STAGE 1: Explicit Authority State Validation (PG -> D1 path) ---
          const d1State = await d1Adapter.getAuthorityState();
          if (!d1State) {
            throw new Error(`[sync] D1 authority state unavailable`);
          }

          if (event.epoch < d1State.epoch) {
            console.warn(`[sync] Dropping stale event (epoch ${event.epoch} < local ${d1State.epoch})`);
            message.ack();
            continue;
          }

          if (event.epoch > d1State.epoch) {
            throw new Error(`[sync] D1 lagging behind producer (epoch ${event.epoch} > local ${d1State.epoch})`);
          }

          if (d1State.status !== 'STANDBY') {
            throw new Error(`[sync] Configuration conflict: D1 is at epoch ${d1State.epoch} but status is '${d1State.status}' (expected 'STANDBY')`);
          }
          // ----------------------------------------------------

          switch (event.operation) {
            case 'CREATE':
              if (event.payload) {
                await d1Adapter.syncCreatePaste(event.payload, event.epoch);
              }
              break;
            case 'UPDATE_VIEWS':
              if (event.payload?.views_remaining !== undefined) {
                await d1Adapter.syncUpdateViews(event.pasteId, event.payload.views_remaining, event.epoch);
              }
              break;
            case 'DELETE':
              await d1Adapter.syncDeletePaste(event.pasteId, Math.floor(event.timestamp / 1000), event.epoch);
              break;
            default:
              console.warn(`[sync] Unknown operation: ${event.operation}`);
              break;
          }

          message.ack();
        }
      } catch (error) {
        console.error(`[sync] Error processing event ${message.body?.eventId || message.body?.sequence_id}:`, error);
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env, any, any>;
"""

content = re.sub(r"\s+async queue\(batch: MessageBatch<any>, env: Env, _ctx: ExecutionContext\): Promise<void> \{.*", "\n" + replacement, content, flags=re.DOTALL)

with open('worker/index.ts', 'w') as f:
    f.write(content)
