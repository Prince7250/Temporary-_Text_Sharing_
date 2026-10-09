code = """import type { Env } from '../types';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';

export async function runOutboxSweeper(env: Env) {
  if (!env.DB || !env.HYPERDRIVE) return;

  const d1Adapter = new D1Adapter(env.DB);
  const pgAdapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);

  const d1State = await d1Adapter.getAuthorityState();
  if (!d1State || d1State.status !== 'PRIMARY') return;

  const BATCH_SIZE = 50;
  const LEASE_EXPIRY_SECONDS = 30;
  const now = Math.floor(Date.now() / 1000);

  const { results: claimed } = await d1Adapter.db.prepare(`
    UPDATE sync_outbox
    SET status = 'PROCESSING', locked_at = ?, retry_count = retry_count + 1
    WHERE sequence_id IN (
      SELECT sequence_id FROM sync_outbox
      WHERE (status = 'PENDING')
         OR (status = 'PROCESSING' AND locked_at < ?)
      ORDER BY sequence_id ASC
      LIMIT ?
    )
    RETURNING *
  `).bind(now, now - LEASE_EXPIRY_SECONDS, BATCH_SIZE).all();

  if (!claimed || claimed.length === 0) return;

  for (const event of claimed as any[]) {
    try {
      const formattedEvent = {
        version: 1,
        source: 'D1',
        sequence_id: event.sequence_id,
        operation: event.operation,
        pasteId: event.paste_id,
        payload: event.payload ? JSON.parse(event.payload) : undefined,
        epoch: event.epoch,
        paste_version: event.version,
        timestamp: event.created_at * 1000,
        created_at: event.created_at
      };

      await processD1OutboxEvent(formattedEvent, env, d1Adapter, pgAdapter);
    } catch (err) {
      console.error(`[sweeper] Failed processing event ${event.sequence_id}:`, err);
    }
  }
}

export async function processD1OutboxEvent(event: any, env: Env, d1Adapter: D1Adapter, pgAdapter: PostgresAdapter) {
  const pgState = await pgAdapter.getAuthorityState();
  if (!pgState) {
    throw new Error(`[sync] PG authority state unavailable`);
  }

  if (event.epoch < pgState.epoch) {
    console.warn(`[sync] Quarantining stale event (epoch ${event.epoch} < local ${pgState.epoch})`);
    await d1Adapter.updateOutboxStatus(event.sequence_id, 'QUARANTINED');
    return;
  }

  if (event.epoch > pgState.epoch) {
    throw new Error(`[sync] PG lagging behind D1 producer (epoch ${event.epoch} > local ${pgState.epoch})`);
  }

  if (pgState.status !== 'STANDBY') {
    throw new Error(`[sync] Configuration conflict: PG is at epoch ${pgState.epoch} but status is '${pgState.status}' (expected 'STANDBY')`);
  }

  const result = await pgAdapter.applyOutboxEvent(event);
  if (result === 'QUARANTINE') {
    await d1Adapter.updateOutboxStatus(event.sequence_id, 'QUARANTINED');
  } else {
    await d1Adapter.updateOutboxStatus(event.sequence_id, 'DONE');
  }
}
"""
with open("worker/services/outbox-sweeper.ts", "w") as f:
    f.write(code)
