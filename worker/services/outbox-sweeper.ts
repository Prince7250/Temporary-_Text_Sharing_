import type { Env } from '../types';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';
import { emitOutboxDiagnostic, type OutboxDiagnosticContext } from '../utils/outbox-diagnostics';
import { isSyncOperation } from './sync-service';

type OutboxLease = { lockedAt: number; retryCount: number };

function emitSweeperLog(level: 'log' | 'warn' | 'error', record: Record<string, string | number | undefined>): void {
  try {
    console[level](JSON.stringify(record));
  } catch {
    // Observability must not change lease, quarantine, or acknowledgment outcomes.
  }
}

async function updateTerminalStatus(d1Adapter: D1Adapter, sequenceId: number, status: string, diagnostic: OutboxDiagnosticContext, lease?: OutboxLease): Promise<void> {
  diagnostic.stage = 'd1_ack';
  diagnostic.connectionPhase = undefined;
  emitOutboxDiagnostic('d1_ack_started', diagnostic);
  try {
    if (lease) await d1Adapter.updateOutboxStatus(sequenceId, status, lease);
    else await d1Adapter.updateOutboxStatus(sequenceId, status);
  } catch (error) {
    emitOutboxDiagnostic('d1_ack_guard_failed', diagnostic);
    throw error;
  }
  emitOutboxDiagnostic('d1_ack_succeeded', diagnostic);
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

  // Claim near execution; never let a queued batch age behind a slow PG call.
  const BATCH_SIZE = 1;
  const LEASE_EXPIRY_SECONDS = 30;
  const EVENT_DEADLINE_MS = 25000;
  const SWEEP_BUDGET_MS = 25000;
  const MIN_EVENT_BUDGET_MS = 5000;
  const MAX_EVENTS = 50;
  let claimedCount = 0;
  // Claim one row immediately before processing it. Fast backlogs still drain
  // within one invocation; a slow row cannot age a pre-claimed batch.
  while (claimedCount < MAX_EVENTS && Date.now() - startTime <= SWEEP_BUDGET_MS - MIN_EVENT_BUDGET_MS) {
    const claimed = await d1Adapter.acquireOutboxLeases(
      Math.floor(Date.now() / 1000), LEASE_EXPIRY_SECONDS, BATCH_SIZE
    );
    if (!claimed || claimed.length === 0) break;
    if (claimed.length !== 1) throw new Error('Unexpected outbox claim count');
    const event = claimed[0];
    claimedCount++;
    if (claimedCount === 1) emitSweeperLog('log', {
      component: 'outbox-sweeper', event: 'sweep_started', batch_size: 1,
      timestamp: new Date().toISOString()
    });
    let deadlineReached = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const ownsLease = async (): Promise<boolean> =>
      !deadlineReached && await d1Adapter.ownsOutboxLease(
        event.sequence_id, event.locked_at, event.retry_count, LEASE_EXPIRY_SECONDS
      );
    const diagnostic: OutboxDiagnosticContext = {
      sequenceId: event.sequence_id,
      operation: event.operation,
      retryCount: event.retry_count,
      staging: env.ENVIRONMENT === 'staging'
    };
    emitOutboxDiagnostic('outbox_lease_acquired', diagnostic);
    try {
      const deadline = new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(() => {
          deadlineReached = true;
          emitOutboxDiagnostic('outbox_event_deadline', diagnostic);
          pgAdapter.abortActiveClients();
          reject(new Error('Outbox event deadline exceeded'));
        }, Math.min(EVENT_DEADLINE_MS, SWEEP_BUDGET_MS - (Date.now() - startTime)));
      });
      await Promise.race([processClaim(), deadline]);
    } catch (err: any) {
      failed++;
      emitOutboxDiagnostic('outbox_event_failed', diagnostic, err);
      // Leaves it in PROCESSING; it will be retried when lease expires
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    }
    // A failed/unknown PG or D1 outcome must not be followed by more claims.
    if (failed > 0) break;

    async function processClaim(): Promise<void> {
      let payloadObj;
      try {
        payloadObj = event.payload ? JSON.parse(event.payload) : undefined;
      } catch (parseErr) {
        if (!await ownsLease()) throw new Error('Outbox lease lost');
        await updateTerminalStatus(d1Adapter, event.sequence_id, 'QUARANTINED', diagnostic, {
          lockedAt: event.locked_at, retryCount: event.retry_count
        });
        emitSweeperLog('error', {
          component: 'outbox-sweeper',
          event: 'event_quarantined',
          sequence_id: event.sequence_id,
          reason: 'malformed_payload',
          timestamp: new Date().toISOString()
        });
        quarantined++;
        return;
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

      const result = await processD1OutboxEvent(formattedEvent, env, d1Adapter, pgAdapter, diagnostic, {
        lockedAt: event.locked_at, retryCount: event.retry_count
      }, ownsLease);
      if (result === 'QUARANTINED') {
        quarantined++;
      } else {
        processed++;
        emitSweeperLog('log', {
          component: 'outbox-sweeper',
          event: 'event_replicated',
          sequence_id: event.sequence_id,
          operation: diagnostic.operation === 'CREATE' || diagnostic.operation === 'UPDATE_VIEWS' || diagnostic.operation === 'DELETE'
            ? diagnostic.operation : 'UNKNOWN',
          retry_count: event.retry_count,
          timestamp: new Date().toISOString()
        });
      }
    }
  }

  const durationMs = Date.now() - startTime;
  if (claimedCount === 0) return;
  emitSweeperLog('log', {
    component: 'outbox-sweeper',
    event: 'sweep_completed',
    processed,
    failed,
    quarantined,
    duration_ms: durationMs,
    timestamp: new Date().toISOString()
  });
  
  if (failed > 0) {
    throw new Error(`Outbox sweep completed with ${failed} failures.`);
  }
}

export async function processD1OutboxEvent(event: any, env: Env, d1Adapter: D1Adapter, pgAdapter: PostgresAdapter, context?: OutboxDiagnosticContext, lease?: OutboxLease, ownsLease?: () => Promise<boolean>) {
  const diagnostic: OutboxDiagnosticContext = context ?? {
    sequenceId: event.sequence_id,
    operation: event.operation,
    retryCount: event.retry_count,
    staging: env.ENVIRONMENT === 'staging'
  };
  diagnostic.stage = 'pg_authority';
  diagnostic.connectionPhase = 'preflight';
  const pgState = await pgAdapter.getAuthorityState(diagnostic);
  diagnostic.stage = 'pg_authority';
  diagnostic.connectionPhase = 'preflight';
  if (!pgState) {
    throw new Error(`[sync] PG authority state unavailable`);
  }

  if (event.epoch < pgState.epoch) {
    if (ownsLease && !await ownsLease()) throw new Error('Outbox lease lost');
    await updateTerminalStatus(d1Adapter, event.sequence_id, 'QUARANTINED', diagnostic, lease);
    emitSweeperLog('warn', {
      component: 'outbox-sweeper',
      event: 'event_quarantined',
      sequence_id: Number.isSafeInteger(event.sequence_id) && event.sequence_id >= 0
        ? event.sequence_id : undefined,
      reason: 'stale_epoch',
      epoch: event.epoch,
      pg_epoch: pgState.epoch,
      timestamp: new Date().toISOString()
    });
    return 'QUARANTINED';
  }

  if (event.epoch > pgState.epoch) {
    throw new Error(`PG lagging behind D1 producer (epoch ${event.epoch} > local ${pgState.epoch})`);
  }

  if (pgState.status !== 'STANDBY') {
    throw new Error(`Configuration conflict: PG is at epoch ${pgState.epoch} but status is '${pgState.status}' (expected 'STANDBY')`);
  }

  if (!isSyncOperation(event.operation)) {
    if (ownsLease && !await ownsLease()) throw new Error('Outbox lease lost');
    diagnostic.stage = 'queue_validation';
    diagnostic.connectionPhase = undefined;
    await updateTerminalStatus(d1Adapter, event.sequence_id, 'QUARANTINED', diagnostic, lease);
    emitSweeperLog('warn', {
      component: 'outbox-sweeper',
      event: 'event_quarantined',
      sequence_id: Number.isSafeInteger(event.sequence_id) && event.sequence_id >= 0
        ? event.sequence_id : undefined,
      reason: 'unsupported_operation',
      timestamp: new Date().toISOString()
    });
    return 'QUARANTINED';
  }

  diagnostic.stage = 'pg_apply';
  diagnostic.connectionPhase = 'apply';
  if (ownsLease && !await ownsLease()) {
    emitOutboxDiagnostic('outbox_lease_lost', diagnostic);
    throw new Error('Outbox lease lost');
  }
  const result = await pgAdapter.applyOutboxEvent(event, diagnostic);
  if (ownsLease && !await ownsLease()) {
    emitOutboxDiagnostic('outbox_lease_lost', diagnostic);
    throw new Error('Outbox lease lost');
  }
  if (result === 'QUARANTINE') {
    await updateTerminalStatus(d1Adapter, event.sequence_id, 'QUARANTINED', diagnostic, lease);
    return 'QUARANTINED';
  } else {
    await updateTerminalStatus(d1Adapter, event.sequence_id, 'DONE', diagnostic, lease);
    return 'DONE';
  }
}
