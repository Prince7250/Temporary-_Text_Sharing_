import type { Env, PasteRow } from '../types';

export type SyncOperation = 'CREATE' | 'UPDATE_VIEWS' | 'DELETE';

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
  payload?: Partial<PasteRow>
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
    } catch (error) {
      console.error(`[sync] Failed to enqueue ${operation} for ${pasteId}:`, error);
    }
  } else {
    // If D1Adapter, dispatch WAKEUP event to trigger the Outbox Sweeper for D1 -> PG replication.
    if (!env.DB_SYNC_QUEUE) return;
    try {
      await env.DB_SYNC_QUEUE.send({ version: 1, source: 'WAKEUP' });
    } catch (error) {
      console.error(`[sync] Failed to enqueue WAKEUP for ${pasteId}:`, error);
    }
  }
}
