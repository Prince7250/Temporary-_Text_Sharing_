import type { Env, PasteRow } from '../types';
import { reportScheduledStatus, type ScheduledStatusReporter } from '../utils/scheduled-diagnostics';

export const SYNC_OPERATIONS = ['CREATE', 'UPDATE_VIEWS', 'DELETE'] as const;
export type SyncOperation = (typeof SYNC_OPERATIONS)[number];

export function isSyncOperation(value: unknown): value is SyncOperation {
  return typeof value === 'string' && (SYNC_OPERATIONS as readonly string[]).includes(value);
}

export interface SyncEvent {
  version: 1;
  eventId: string;
  operation: SyncOperation;
  pasteId: string;
  timestamp: number;
  epoch?: number;
  payload?: Partial<PasteRow>;
  source?: string;
}

export async function sendSyncEvent(
  db: any,
  env: Env, 
  operation: SyncOperation, 
  pasteId: string,
  expectedEpoch: number,
  payload?: Partial<PasteRow>,
  onStatus?: ScheduledStatusReporter
): Promise<void> {
  // If PostgresAdapter, dispatch standard DB_SYNC event for PG -> D1 replication.
  if (db.constructor.name === 'PostgresAdapter') {
    if (!env.DB_SYNC_QUEUE) return;
    if (!env.HYPERDRIVE) return;
    
    const event: SyncEvent = {
      version: 1,
      eventId: crypto.randomUUID(),
      operation,
      pasteId,
      timestamp: Date.now(),
      epoch: expectedEpoch,
      payload
    };

    try {
      await env.DB_SYNC_QUEUE.send(event);
    } catch {
      reportScheduledStatus(onStatus, 'partial_failure', 'queue_publish_error');
      if (!onStatus) {
        try { console.error('[sync] Queue publication failed'); } catch { /* preserve enqueue fallback */ }
      }
    }
  } else {
    // If D1Adapter, dispatch WAKEUP event to trigger the Outbox Sweeper for D1 -> PG replication.
    if (!env.DB_SYNC_QUEUE) return;
    try {
      await env.DB_SYNC_QUEUE.send({ version: 1, source: 'WAKEUP' });
    } catch {
      reportScheduledStatus(onStatus, 'partial_failure', 'queue_publish_error');
      if (!onStatus) {
        try { console.error('[sync] Queue publication failed'); } catch { /* preserve enqueue fallback */ }
      }
    }
  }
}
