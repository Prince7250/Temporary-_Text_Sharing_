import type { Env } from '../types';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import { errorResponse } from '../utils/response';

export async function handleDrVerifyFailback(request: Request, env: Env): Promise<Response> {
  if (env.ENVIRONMENT !== 'staging') return errorResponse('Forbidden', 403);
  const authHeader = request.headers.get('Authorization');
  if (authHeader !== `Bearer ${env.DR_ADMIN_TOKEN}`) return errorResponse('Unauthorized', 401);

  try {
    if (!env.DB || !env.HYPERDRIVE) return errorResponse('Missing DB bindings', 400);
    const pg = new PostgresAdapter(env.HYPERDRIVE.connectionString);
    const d1 = new D1Adapter(env.DB);

    const d1State = await d1.getAuthorityState();
    if (!d1State || d1State.primary_db !== 'D1' || d1State.status !== 'READONLY') {
      return errorResponse('D1 is not READONLY', 409);
    }
    const expectedEpoch = d1State.epoch;

    const pgState = await pg.getAuthorityState();
    if (!pgState || pgState.epoch !== expectedEpoch || pgState.primary_db !== 'D1' || pgState.status !== 'STANDBY') {
      return errorResponse(`PG is not Epoch ${expectedEpoch} STANDBY`, 409);
    }

    // Dataset equality proves there is no pending reverse-sync work
    let lastId = '';
    const BATCH = 500;
    while (true) {
      const d1Batch = await d1.getPastesBatch(lastId, BATCH);
      if (d1Batch.length === 0) break;

      const pgRows = await pg.getPastesByIds(d1Batch.map(p => p.id));
      const pgMap = new Map(pgRows.map(r => [r.id, r]));

      for (const d1Row of d1Batch) {
        const pgRow = pgMap.get(d1Row.id);
        if (!pgRow) return errorResponse(`Missing PG row: ${d1Row.id}`, 409);
        
        if (
          pgRow.content !== d1Row.content ||
          pgRow.created_at !== d1Row.created_at ||
          pgRow.expires_at !== d1Row.expires_at ||
          pgRow.password_hash !== d1Row.password_hash ||
          pgRow.password_salt !== d1Row.password_salt ||
          pgRow.max_views !== d1Row.max_views ||
          pgRow.views_remaining !== d1Row.views_remaining
        ) {
          return errorResponse(`Data mismatch for row: ${d1Row.id}`, 409);
        }
      }
      lastId = d1Batch[d1Batch.length - 1].id;
    }

    // Check for unexpected PG rows
    lastId = '';
    while (true) {
      const pgBatch = await pg.getPastesBatch(lastId, BATCH);
      if (pgBatch.length === 0) break;
      const d1Rows = await d1.getPastesByIds(pgBatch.map(p => p.id));
      const d1Map = new Map(d1Rows.map(r => [r.id, r]));
      for (const pgRow of pgBatch) {
        if (!d1Map.has(pgRow.id)) return errorResponse(`Unexpected PG row: ${pgRow.id}`, 409);
      }
      lastId = pgBatch[pgBatch.length - 1].id;
    }

    // Verify Tombstones
    if (d1.getTombstonesBatch && pg.getTombstonesBatch) {
      lastId = '';
      while (true) {
        const d1Tombs = await d1.getTombstonesBatch(lastId, BATCH);
        if (d1Tombs.length === 0) break;
        
        const authTombs = d1Tombs.filter((t: any) => t.epoch === expectedEpoch);
        if (authTombs.length > 0) {
          const pgTombs = await pg.getTombstonesBatch('', 10000); 
          const pgMap = new Map(pgTombs.map((t: any) => [t.id, t]));
          
          for (const dt of authTombs) {
            const pt = pgMap.get(dt.id) as any;
            if (!pt) return errorResponse(`Tombstone missing in PG: ${dt.id}`, 409);
            if (pt.epoch !== expectedEpoch) return errorResponse(`Wrong tombstone epoch in PG for: ${dt.id}`, 409);
            if (pt.deleted_at !== dt.deleted_at) return errorResponse(`Tombstone mismatch for: ${dt.id}`, 409);
          }
        }
        lastId = d1Tombs[d1Tombs.length - 1].id;
      }
    }

    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } catch (error: any) {
    return errorResponse(`Verify failed: ${error.message}`, 500);
  }
}
