import type { Env } from '../types';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';

function sanitizeError(err: any): string {
  if (!err) return 'unknown_error';
  const msg = err.message || String(err);
  const lowerMsg = msg.toLowerCase();
  if (lowerMsg.includes('pg authority state unavailable')) return 'pg_authority_unavailable';
  if (lowerMsg.includes('pg lagging behind')) return 'pg_lagging';
  if (lowerMsg.includes('configuration conflict')) return 'configuration_conflict';
  if (lowerMsg.includes('relation') && lowerMsg.includes('does not exist')) return 'pg_schema_error';
  if (lowerMsg.includes('connect') || lowerMsg.includes('timeout') || lowerMsg.includes('network') || lowerMsg.includes('econnrefused')) return 'pg_connection_error';
  if (lowerMsg.includes('constraint')) return 'pg_constraint_violation';
  if (lowerMsg.includes('d1')) return 'd1_adapter_error';
  return 'database_operation_failed'; // Catch-all for other errors to avoid leaking secrets
}

export async function runOutboxSweeper(env: Env) {
  if (!env.DB || !env.HYPERDRIVE) return;

  const startTime = Date.now();
  let processed = 0;
  let failed = 0;
  let quarantined = 0;

  const d1Adapter = new D1Adapter(env.DB);
  const pgAdapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);

  const d1State = await d1Adapter.getAuthorityState();
  if (!d1State || d1State.status !== 'PRIMARY') return;

  const BATCH_SIZE = 50;
  const LEASE_EXPIRY_SECONDS = 30;
  const now = Math.floor(startTime / 1000);

  const claimed = await d1Adapter.acquireOutboxLeases(now, LEASE_EXPIRY_SECONDS, BATCH_SIZE);

  if (!claimed || claimed.length === 0) return;
  
  console.log(JSON.stringify({
    component: 'outbox-sweeper',
    event: 'sweep_started',
    batch_size: claimed.length,
    timestamp: new Date().toISOString()
  }));

  for (const event of claimed as any[]) {
    try {
      let payloadObj;
      try {
        payloadObj = event.payload ? JSON.parse(event.payload) : undefined;
      } catch (parseErr) {
        console.error(JSON.stringify({
          component: 'outbox-sweeper',
          event: 'event_quarantined',
          sequence_id: event.sequence_id,
          reason: 'malformed_payload',
          timestamp: new Date().toISOString()
        }));
        await d1Adapter.updateOutboxStatus(event.sequence_id, 'QUARANTINED');
        quarantined++;
        continue;
      }

      const formattedEvent = {
        version: 1,
        source: 'D1',
        sequence_id: event.sequence_id,
        operation: event.operation,
        pasteId: event.paste_id,
        payload: payloadObj,
        epoch: event.epoch,
        paste_version: event.version,
        timestamp: event.created_at * 1000,
        created_at: event.created_at
      };

      const result = await processD1OutboxEvent(formattedEvent, env, d1Adapter, pgAdapter);
      if (result === 'QUARANTINED') {
        quarantined++;
      } else {
        processed++;
        console.log(JSON.stringify({
          component: 'outbox-sweeper',
          event: 'event_replicated',
          sequence_id: event.sequence_id,
          operation: event.operation,
          retry_count: event.retry_count,
          timestamp: new Date().toISOString()
        }));
      }
    } catch (err: any) {
      failed++;
      console.error(JSON.stringify({
        component: 'outbox-sweeper',
        event: 'event_failed',
        sequence_id: event.sequence_id,
        error_category: sanitizeError(err),
        timestamp: new Date().toISOString()
      }));
      // Leaves it in PROCESSING; it will be retried when lease expires
    }
  }

  const durationMs = Date.now() - startTime;
  console.log(JSON.stringify({
    component: 'outbox-sweeper',
    event: 'sweep_completed',
    processed,
    failed,
    quarantined,
    duration_ms: durationMs,
    timestamp: new Date().toISOString()
  }));
  
  if (failed > 0) {
    throw new Error(`Outbox sweep completed with ${failed} failures.`);
  }
}

export async function processD1OutboxEvent(event: any, env: Env, d1Adapter: D1Adapter, pgAdapter: PostgresAdapter) {
  const pgState = await pgAdapter.getAuthorityState();
  if (!pgState) {
    throw new Error(`[sync] PG authority state unavailable`);
  }

  if (event.epoch < pgState.epoch) {
    console.warn(JSON.stringify({
      component: 'outbox-sweeper',
      event: 'event_quarantined',
      sequence_id: event.sequence_id,
      reason: 'stale_epoch',
      epoch: event.epoch,
      pg_epoch: pgState.epoch,
      timestamp: new Date().toISOString()
    }));
    await d1Adapter.updateOutboxStatus(event.sequence_id, 'QUARANTINED');
    return 'QUARANTINED';
  }

  if (event.epoch > pgState.epoch) {
    throw new Error(`PG lagging behind D1 producer (epoch ${event.epoch} > local ${pgState.epoch})`);
  }

  if (pgState.status !== 'STANDBY') {
    throw new Error(`Configuration conflict: PG is at epoch ${pgState.epoch} but status is '${pgState.status}' (expected 'STANDBY')`);
  }

  const result = await pgAdapter.applyOutboxEvent(event);
  if (result === 'QUARANTINE') {
    await d1Adapter.updateOutboxStatus(event.sequence_id, 'QUARANTINED');
    return 'QUARANTINED';
  } else {
    await d1Adapter.updateOutboxStatus(event.sequence_id, 'DONE');
    return 'DONE';
  }
}
