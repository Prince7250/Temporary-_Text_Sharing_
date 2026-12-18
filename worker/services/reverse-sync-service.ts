import type { Env, PasteRow } from '../types';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';

export interface ReverseSyncStats {
  d1Checked: number;
  pgUpserted: number;
  alreadySync: number;
  errors: number;
  deletionsSkipped: number;
  durationMs: number;
}

const REVERSE_SYNC_BATCH_SIZE = 500;

function rowsEqual(a: PasteRow, b: PasteRow): boolean {
  return a.content === b.content &&
         a.created_at === b.created_at &&
         a.expires_at === b.expires_at &&
         a.password_hash === b.password_hash &&
         a.password_salt === b.password_salt &&
         a.max_views === b.max_views &&
         a.views_remaining === b.views_remaining;
}

export async function runReverseSync(env: Env): Promise<ReverseSyncStats> {
  const startTime = Date.now();
  const stats: ReverseSyncStats = {
    d1Checked: 0, pgUpserted: 0, alreadySync: 0, errors: 0, deletionsSkipped: 0, durationMs: 0
  };

  if (!env.DB || !env.HYPERDRIVE) {
    return stats;
  }

  const pg = new PostgresAdapter(env.HYPERDRIVE.connectionString);
  const d1 = new D1Adapter(env.DB);

  // Authority + Epoch Safety:
  // Reverse sync is D1 -> PG. It must only run when PG is STANDBY/RECOVERY and D1 is PRIMARY.
  const d1State = await d1.getAuthorityState();
  if (!d1State || d1State.status !== 'PRIMARY') {
    return { ...stats, debug: 'D1 not primary', d1State } as any;
  }
  
  const pgState = await pg.getAuthorityState();
  if (!pgState || pgState.status !== 'STANDBY' || pgState.epoch !== d1State.epoch) {
    return { ...stats, debug: 'PG not standby or epoch mismatch', pgState, d1State } as any;
  }
  const expectedEpoch = d1State.epoch;

  // Pass 1: D1 -> PG (Upsert missing or updated rows)
  let d1LastId = '';
  while (true) {
    const d1Batch = await d1.getPastesBatch(d1LastId, REVERSE_SYNC_BATCH_SIZE);
    if (d1Batch.length === 0) break;

    const pgRows = await pg.getPastesByIds(d1Batch.map(p => p.id));
    const pgMap = new Map(pgRows.map(r => [r.id, r]));

    for (const d1Row of d1Batch) {
      stats.d1Checked++;
      try {
        const pgRow = pgMap.get(d1Row.id);
        if (!pgRow || !rowsEqual(pgRow, d1Row)) {
          if (pg.syncForceUpsert) {
            await pg.syncForceUpsert(d1Row, expectedEpoch);
            stats.pgUpserted++;
          }
        } else {
          stats.alreadySync++;
        }
      } catch (e) {
        stats.errors++;
        try { console.error('[reverse-sync] D1 to PG sync failed'); } catch { /* preserve checkpoint */ }
        // Checkpoint / Partial Failure Safety:
        // Do NOT advance checkpoint on failure. Stop and return so retries pick up here.
        stats.durationMs = Date.now() - startTime;
        return stats;
      }
      d1LastId = d1Row.id;
    }
  }

  // Pass 2: D1 -> PG (Deletion / Tombstones)
  // Phase 4D: Safe authoritative deletion based on epoch-stamped tombstones.
  let tombstoneLastId = '';
  while (true) {
    if (!d1.getTombstonesBatch) break; // defensive

    const tombstoneBatch = await d1.getTombstonesBatch(tombstoneLastId, REVERSE_SYNC_BATCH_SIZE);
    if (tombstoneBatch.length === 0) break;

    for (const tombstone of tombstoneBatch) {
      try {
        // Tombstone Epoch Safety:
        // We only process tombstones explicitly created under the current authority epoch.
        // This strictly prevents stale tombstones from previous failovers (e.g., epoch N-2)
        // from accidentally deleting new data created in the intervening epochs.
        if (tombstone.epoch !== expectedEpoch) {
          stats.deletionsSkipped++;
        } else {
          if (pg.syncDeletePaste) {
            await pg.syncDeletePaste(tombstone.id, tombstone.deleted_at, expectedEpoch);
            // We do NOT delete the tombstone from D1 immediately.
            // Tombstone retention allows for safe retries and delayed cleanup.
          }
        }
      } catch (e) {
        stats.errors++;
        try { console.error('[reverse-sync] Tombstone sync failed'); } catch { /* preserve checkpoint */ }
        // Checkpoint / Partial Failure Safety:
        // Do NOT advance checkpoint on failure. Stop and return so retries pick up here.
        stats.durationMs = Date.now() - startTime;
        return stats;
      }
      tombstoneLastId = tombstone.id;
    }
  }

  stats.durationMs = Date.now() - startTime;
  return stats;
}
