import type { Env, PasteRow } from '../types';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import { reportScheduledStatus, type ScheduledStatusReporter } from '../utils/scheduled-diagnostics';

export interface ReconciliationStats {
  pgChecked: number;
  d1Checked: number;
  inserted: number;
  updated: number;
  deleted: number;
  already_sync: number;
  errors: number;
  durationMs: number;
}

export const RECONCILIATION_BATCH_SIZE = 500;

function rowsEqual(a: PasteRow, b: PasteRow): boolean {
  return a.content === b.content &&
         a.created_at === b.created_at &&
         a.expires_at === b.expires_at &&
         a.password_hash === b.password_hash &&
         a.password_salt === b.password_salt &&
         a.max_views === b.max_views &&
         a.views_remaining === b.views_remaining;
}

export async function runReconciliation(env: Env, onStatus?: ScheduledStatusReporter): Promise<ReconciliationStats> {
  const startTime = Date.now();
  const stats: ReconciliationStats = {
    pgChecked: 0, d1Checked: 0, inserted: 0, updated: 0, deleted: 0, already_sync: 0, errors: 0, durationMs: 0
  };

  if (!env.DB || !env.HYPERDRIVE) {
    // Can only reconcile if both are present
    reportScheduledStatus(onStatus, 'skipped', 'dependency_unavailable');
    return stats;
  }

  const pg = new PostgresAdapter(env.HYPERDRIVE.connectionString);
  const d1 = new D1Adapter(env.DB);
  const now = Math.floor(Date.now() / 1000);

  const pgState = await pg.getAuthorityState();
  if (!pgState || pgState.status !== 'PRIMARY') {
    reportScheduledStatus(onStatus, 'skipped', 'reconciliation_authority_skip');
    return stats;
  }
  const expectedEpoch = pgState.epoch;

  // Pass 1: Sync PostgreSQL -> D1 (Fix missing and drifted rows in D1)
  let pgLastId = '';
  while (true) {
    const pgBatch = await pg.getPastesBatch(pgLastId, RECONCILIATION_BATCH_SIZE);
    if (pgBatch.length === 0) break;

    const d1Rows = await d1.getPastesByIds(pgBatch.map(p => p.id));
    const d1Map = new Map(d1Rows.map(r => [r.id, r]));

    for (const pgRow of pgBatch) {
      stats.pgChecked++;
      try {
        const d1Row = d1Map.get(pgRow.id);
        if (!d1Row) {
          await d1.syncForceUpsert(pgRow, expectedEpoch);
          stats.inserted++;
        } else if (!rowsEqual(pgRow, d1Row)) {
          await d1.syncForceUpsert(pgRow, expectedEpoch);
          stats.updated++;
        } else {
          stats.already_sync++;
        }
      } catch (e) {
         stats.errors++;
         try { console.error('[reconciliation] PG to D1 sync failed'); } catch { /* preserve checkpoint */ }
      }
      pgLastId = pgRow.id;
    }
  }

  // Pass 2: Sync D1 -> PostgreSQL (Delete D1-only rows)
  let d1LastId = '';
  while (true) {
    const d1Batch = await d1.getPastesBatch(d1LastId, RECONCILIATION_BATCH_SIZE);
    if (d1Batch.length === 0) break;

    const pgRows = await pg.getPastesByIds(d1Batch.map(p => p.id));
    const pgMap = new Map(pgRows.map(r => [r.id, r]));

    for (const d1Row of d1Batch) {
       stats.d1Checked++;
       if (!pgMap.has(d1Row.id)) {
          try {
            // Since PG is authoritative, if it's missing in PG, it must be deleted from D1.
            // Also write tombstone, so delayed CREATEs don't resurrect it.
            await d1.syncDeletePaste(d1Row.id, now, expectedEpoch);
            stats.deleted++;
          } catch (e) {
             stats.errors++;
             try { console.error('[reconciliation] D1 deletion failed'); } catch { /* preserve checkpoint */ }
          }
       }
       d1LastId = d1Row.id;
    }
  }

  stats.durationMs = Date.now() - startTime;
  if (stats.errors > 0) reportScheduledStatus(onStatus, 'partial_failure', 'reconciliation_partial_error');
  return stats;
}
