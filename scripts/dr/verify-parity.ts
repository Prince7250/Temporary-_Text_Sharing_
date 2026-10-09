import { D1Adapter } from '../../worker/db/d1';
import { PostgresAdapter } from '../../worker/db/postgres';

// Note: This script is intended to be run in staging to verify D1/PG parity.
// It is the approved mechanism for production comparison once PG credentials 
// are safely exposed to a read-only operator terminal.
//
// SCHEMA ASSUMPTIONS:
// - `pastes` table exists with columns: id, version, views_remaining, expires_at, password_hash
// - `tombstones` table exists with columns: paste_id, version
// - `system_state` table exists with columns: id, epoch, primary_db, status

export async function verifyParity(d1Db: any, pgConnectionString: string) {
  const d1Adapter = new D1Adapter(d1Db);
  const pgAdapter = new PostgresAdapter(pgConnectionString);

  const d1State = await d1Adapter.getAuthorityState();
  const pgState = await pgAdapter.getAuthorityState();

  console.log(`[Parity] D1 Authority: ${d1State?.status} (Epoch ${d1State?.epoch})`);
  console.log(`[Parity] PG Authority: ${pgState?.status} (Epoch ${pgState?.epoch})`);

  if (d1State?.epoch !== pgState?.epoch) {
    console.warn(`[Parity] WARNING: Epoch mismatch!`);
  }

  // 1. Fetch D1 active pastes + tombstones
  const d1Query = `
    SELECT id, version, views_remaining, expires_at,
           CASE WHEN password_hash IS NOT NULL THEN 1 ELSE 0 END as has_password
    FROM pastes
    UNION ALL
    SELECT paste_id as id, version, NULL as views_remaining, NULL as expires_at, 0 as has_password
    FROM tombstones
  `;
  const d1Results = await d1Db.prepare(d1Query).all();

  // 2. Fetch PG active pastes + tombstones safely
  const pgQuery = `
    SELECT id, version, views_remaining, expires_at,
           CASE WHEN password_hash IS NOT NULL THEN 1 ELSE 0 END as has_password
    FROM pastes
    UNION ALL
    SELECT paste_id as id, version, NULL as views_remaining, NULL as expires_at, 0 as has_password
    FROM tombstones
  `;
  const pgClient = pgAdapter['client'];
  let pgResults;
  try {
    await pgClient.connect();
    const res = await pgClient.query(pgQuery);
    pgResults = res.rows;
  } finally {
    await pgClient.end();
  }

  // 3. Compare without exposing payload/content/passwords
  const d1Map = new Map();
  d1Results.results.forEach((row: any) => d1Map.set(row.id, row));

  const pgMap = new Map();
  pgResults.forEach((row: any) => pgMap.set(row.id, row));

  let missingInPg = 0;
  let missingInD1 = 0;
  let versionMismatches = 0;
  let viewMismatches = 0;
  let passwordMismatches = 0;

  for (const [id, d1Row] of d1Map) {
    const pgRow = pgMap.get(id);
    if (!pgRow) {
      missingInPg++;
      continue;
    }
    
    if (d1Row.version !== pgRow.version) versionMismatches++;
    if (d1Row.views_remaining != pgRow.views_remaining) viewMismatches++; 
    if (d1Row.has_password !== pgRow.has_password) passwordMismatches++;
  }

  for (const [id] of pgMap) {
    if (!d1Map.has(id)) missingInD1++;
  }

  console.log(`[Parity] Total Records: D1=${d1Map.size}, PG=${pgMap.size}`);
  console.log(`[Parity] Mismatches -> Missing in PG: ${missingInPg}, Missing in D1: ${missingInD1}`);
  console.log(`[Parity] Divergences -> Version: ${versionMismatches}, Views: ${viewMismatches}, Passwords: ${passwordMismatches}`);

  return {
    success: missingInPg === 0 && missingInD1 === 0 && versionMismatches === 0 && viewMismatches === 0 && passwordMismatches === 0,
    metrics: { missingInPg, missingInD1, versionMismatches, viewMismatches, passwordMismatches }
  };
}

if (require.main === module) {
  // If invoked directly, we expect a wrapper or proxy to provide the D1 interface
  // For actual execution, this script requires a Node.js D1 proxy or REST client injection.
  console.error('[Parity] Standalone execution requires dependency injection of D1 binding. See PRODUCTION_PARITY_RUNBOOK.md');
  process.exit(1);
}
