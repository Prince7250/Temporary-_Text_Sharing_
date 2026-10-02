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
}

export async function sendSyncEvent(
  env: Env, 
  operation: SyncOperation, 
  pasteId: string,
  expectedEpoch: number,
  payload?: Partial<PasteRow>
): Promise<void> {
  if (!env.DB_SYNC_QUEUE) return;
  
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
    // Queue outage MUST NOT cause PostgreSQL write to fail
    console.error(`[sync] Failed to enqueue ${operation} for ${pasteId}:`, error);
  }
}
