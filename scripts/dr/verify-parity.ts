import { Client } from 'pg';
import { D1Adapter } from '../../worker/db/d1';
import { PostgresAdapter } from '../../worker/db/postgres';
import { fileURLToPath } from 'url';

// Note: This script is intended to verify D1/PG parity in staging and production.
// It is the approved mechanism for comparison once PG credentials 
// are safely exposed to a read-only operator terminal.
//
// SCHEMA ASSUMPTIONS:
// - `pastes` table exists in D1
// - `pastes_metadata_vw` view exists in PG (exposing id, version, views_remaining, expires_at, has_password)
// - `sync_tombstones` table exists with columns: id, version
// - `system_state` table exists with columns: id, epoch, primary_db, status

export interface ParityMetrics {
  missingInPg: number;
  missingInD1: number;
  versionMismatches: number;
  viewMismatches: number;
  expiryMismatches: number;
  passwordMismatches: number;
  tombstoneMismatches: number;
  duplicateIdsInD1: number;
  duplicateIdsInPg: number;
  authorityMismatches: number;
  queryFailures: number;
}

export interface VerifyParityResult {
  success: boolean;
  metrics: ParityMetrics;
  error?: string;
}

export interface VerifyParityOptions {
  pgClient?: Client;
  throwOnError?: boolean;
}

export interface NormalizedParityRow {
  id: string;
  version: number;
  views_remaining: number | null;
  expires_at: number | null;
  has_password: boolean;
  is_tombstone: boolean;
}

export function sanitizeErrorMessage(msg: string): string {
  if (!msg) return '';
  return msg
    .replace(/postgres(ql)?:\/\/[^@\s]+@[^\s]+/gi, 'postgresql://<REDACTED>@<HOST>/<DB>')
    .replace(/password(=|:|\s+)[^\s;,]+/gi, 'password=<REDACTED>');
}

export function normalizeParityRow(raw: any): NormalizedParityRow {
  const id = String(raw?.id ?? '');
  const version = raw?.version !== undefined && raw?.version !== null ? Number(raw.version) : 1;

  const views_remaining =
    raw?.views_remaining === null || raw?.views_remaining === undefined
      ? null
      : Number(raw.views_remaining);

  const expires_at =
    raw?.expires_at === null || raw?.expires_at === undefined
      ? null
      : Number(raw.expires_at);

  const has_password = Boolean(
    raw?.has_password === true ||
    raw?.has_password === 1 ||
    raw?.has_password === '1' ||
    raw?.has_password === 't' ||
    raw?.has_password === 'true'
  );

  const is_tombstone = Boolean(
    raw?.is_tombstone === true ||
    raw?.is_tombstone === 1 ||
    raw?.is_tombstone === '1'
  );

  return {
    id,
    version,
    views_remaining,
    expires_at,
    has_password,
    is_tombstone
  };
}

interface ProcessedDataset {
  map: Map<string, NormalizedParityRow>;
  duplicateIds: number;
  collisions: number;
  conflictedIds: Set<string>;
}

function processDataset(rows: any[], dbLabel: string): ProcessedDataset {
  const map = new Map<string, NormalizedParityRow>();
  let duplicateIds = 0;
  let collisions = 0;
  const conflictedIds = new Set<string>();

  for (const raw of rows) {
    if (!raw || raw.id === undefined || raw.id === null) continue;
    const norm = normalizeParityRow(raw);

    if (map.has(norm.id)) {
      duplicateIds++;
      conflictedIds.add(norm.id);
      const existing = map.get(norm.id)!;
      if (existing.is_tombstone !== norm.is_tombstone) {
        collisions++;
        console.error(`[Parity] Collision in ${dbLabel}: ID '${norm.id}' appears as both active paste and tombstone!`);
      } else {
        console.error(`[Parity] Duplicate ID in ${dbLabel}: ID '${norm.id}' appears multiple times!`);
      }
      // Never silently overwrite conflicting or duplicate rows
      continue;
    }

    map.set(norm.id, norm);
  }

  return { map, duplicateIds, collisions, conflictedIds };
}

export async function verifyParity(
  d1Db: any,
  pgConnectionString: string,
  options?: VerifyParityOptions
): Promise<VerifyParityResult> {
  const d1Adapter = new D1Adapter(d1Db);
  const pgAdapter = new PostgresAdapter(pgConnectionString);

  let authorityMismatches = 0;
  let queryFailures = 0;

  // 1. Validate authority state between D1 and PostgreSQL
  let d1State: any = null;
  let pgState: any = null;

  try {
    d1State = await d1Adapter.getAuthorityState();
  } catch (err: any) {
    queryFailures++;
    console.error(`[Parity] Failed to read D1 authority state: ${sanitizeErrorMessage(err.message)}`);
    if (options?.throwOnError) throw err;
  }

  try {
    pgState = await pgAdapter.getAuthorityState();
  } catch (err: any) {
    queryFailures++;
    console.error(`[Parity] Failed to read PostgreSQL authority state: ${sanitizeErrorMessage(err.message)}`);
    if (options?.throwOnError) throw err;
  }

  console.log(`[Parity] D1 Authority: ${d1State?.status ?? 'UNKNOWN'} (Epoch ${d1State?.epoch ?? 'UNKNOWN'})`);
  console.log(`[Parity] PG Authority: ${pgState?.status ?? 'UNKNOWN'} (Epoch ${pgState?.epoch ?? 'UNKNOWN'})`);

  if (!d1State || !pgState) {
    authorityMismatches++;
    console.error(`[Parity] AUTHORITY ERROR: Missing authority state (D1: ${!!d1State}, PG: ${!!pgState})`);
  } else {
    // Check epoch parity
    if (d1State.epoch !== pgState.epoch) {
      authorityMismatches++;
      console.error(`[Parity] AUTHORITY ERROR: Epoch mismatch (D1 Epoch ${d1State.epoch} !== PG Epoch ${pgState.epoch})`);
    }

    // Check designated primary_db consensus
    if (d1State.primary_db && pgState.primary_db && d1State.primary_db !== pgState.primary_db) {
      authorityMismatches++;
      console.error(`[Parity] AUTHORITY ERROR: Primary DB mismatch (D1 says '${d1State.primary_db}' !== PG says '${pgState.primary_db}')`);
    }

    // Check status sanity
    if (d1State.status === pgState.status) {
      // Both cannot be PRIMARY (split-brain) or both STANDBY (service outage)
      authorityMismatches++;
      console.error(`[Parity] AUTHORITY ERROR: Both databases report status '${d1State.status}' (split-brain or unserved)`);
    } else {
      const isHealthyD1Primary = d1State.status === 'PRIMARY' && pgState.status === 'STANDBY';
      const isHealthyPgPrimary = pgState.status === 'PRIMARY' && d1State.status === 'STANDBY';
      if (!isHealthyD1Primary && !isHealthyPgPrimary) {
        authorityMismatches++;
        console.error(`[Parity] AUTHORITY ERROR: Invalid status topology: D1=${d1State.status}, PG=${pgState.status}`);
      } else if (d1State.primary_db && pgState.primary_db && d1State.primary_db === pgState.primary_db) {
        // Both agree on primary_db: check that status matches designated primary
        if (d1State.primary_db === 'D1' && d1State.status !== 'PRIMARY') {
          authorityMismatches++;
          console.error(`[Parity] AUTHORITY ERROR: primary_db is 'D1' but D1 status is '${d1State.status}'`);
        } else if ((pgState.primary_db === 'POSTGRES' || pgState.primary_db === 'PG') && pgState.status !== 'PRIMARY') {
          authorityMismatches++;
          console.error(`[Parity] AUTHORITY ERROR: primary_db is '${pgState.primary_db}' but PG status is '${pgState.status}'`);
        }
      }
    }
  }

  // 2. Fetch D1 active pastes + tombstones (zero secret or content columns queried)
  const d1Query = `
    SELECT id, version, views_remaining, expires_at,
           CASE WHEN password_hash IS NOT NULL THEN 1 ELSE 0 END as has_password,
           0 as is_tombstone
    FROM pastes
    UNION ALL
    SELECT id, version, NULL as views_remaining, NULL as expires_at, 0 as has_password,
           1 as is_tombstone
    FROM sync_tombstones
  `;

  let d1Results: any = { results: [] };
  try {
    d1Results = await d1Db.prepare(d1Query).all();
  } catch (err: any) {
    queryFailures++;
    console.error(`[Parity] D1 query failure: ${sanitizeErrorMessage(err.message)}`);
    if (options?.throwOnError) throw err;
  }

  // 3. Fetch PG active pastes + tombstones safely using verified read-only view and tables
  // Never query `pastes` table directly; verifier role lacks direct table privileges
  const pgQuery = `
    SELECT id, version, views_remaining, expires_at,
           (CASE WHEN has_password = true THEN 1 ELSE 0 END) as has_password,
           0 as is_tombstone
    FROM pastes_metadata_vw
    UNION ALL
    SELECT id, version, NULL as views_remaining, NULL as expires_at, 0 as has_password,
           1 as is_tombstone
    FROM sync_tombstones
  `;

  const pgClient = options?.pgClient ?? new Client({ connectionString: pgConnectionString });
  let pgRows: any[] = [];

  try {
    await pgClient.connect();
    const res = await pgClient.query(pgQuery);
    pgRows = res?.rows ?? [];
  } catch (err: any) {
    queryFailures++;
    console.error(`[Parity] PostgreSQL query failure: ${sanitizeErrorMessage(err.message)}`);
    if (options?.throwOnError) throw err;
  } finally {
    try {
      await pgClient.end();
    } catch {
      // Ignore client end failure to prevent masking root exception
    }
  }

  // 4. Process datasets and detect duplicate IDs or active/tombstone collisions
  const d1RawRows = Array.isArray(d1Results?.results) ? d1Results.results : [];
  const d1Data = processDataset(d1RawRows, 'D1');
  const pgData = processDataset(pgRows, 'PG');

  const duplicateIdsInD1 = d1Data.duplicateIds;
  const duplicateIdsInPg = pgData.duplicateIds;

  // 5. Compare records across databases
  let missingInPg = 0;
  let missingInD1 = 0;
  let versionMismatches = 0;
  let viewMismatches = 0;
  let expiryMismatches = 0;
  let passwordMismatches = 0;
  let tombstoneMismatches = d1Data.collisions + pgData.collisions;

  for (const [id, d1Row] of d1Data.map) {
    const pgRow = pgData.map.get(id);
    if (!pgRow) {
      missingInPg++;
      continue;
    }

    // Check tombstone status match
    if (d1Row.is_tombstone !== pgRow.is_tombstone) {
      tombstoneMismatches++;
      continue;
    }

    // For tombstones: verify version match
    if (d1Row.is_tombstone && pgRow.is_tombstone) {
      if (d1Row.version !== pgRow.version) {
        versionMismatches++;
      }
      continue;
    }

    // For active pastes: verify all metadata fields
    if (d1Row.version !== pgRow.version) versionMismatches++;
    if (d1Row.views_remaining !== pgRow.views_remaining) viewMismatches++;
    if (d1Row.expires_at !== pgRow.expires_at) expiryMismatches++;
    if (d1Row.has_password !== pgRow.has_password) passwordMismatches++;
  }

  for (const [id] of pgData.map) {
    if (!d1Data.map.has(id)) {
      missingInD1++;
    }
  }

  const metrics: ParityMetrics = {
    missingInPg,
    missingInD1,
    versionMismatches,
    viewMismatches,
    expiryMismatches,
    passwordMismatches,
    tombstoneMismatches,
    duplicateIdsInD1,
    duplicateIdsInPg,
    authorityMismatches,
    queryFailures
  };

  const totalDiscrepancies =
    missingInPg +
    missingInD1 +
    versionMismatches +
    viewMismatches +
    expiryMismatches +
    passwordMismatches +
    tombstoneMismatches +
    duplicateIdsInD1 +
    duplicateIdsInPg +
    authorityMismatches +
    queryFailures;

  const success = totalDiscrepancies === 0;

  console.log(`[Parity] Total Records: D1=${d1Data.map.size}, PG=${pgData.map.size}`);
  console.log(`[Parity] Mismatches -> Missing in PG: ${missingInPg}, Missing in D1: ${missingInD1}`);
  console.log(`[Parity] Divergences -> Version: ${versionMismatches}, Views: ${viewMismatches}, Expiry: ${expiryMismatches}, Passwords: ${passwordMismatches}, Tombstones: ${tombstoneMismatches}`);
  console.log(`[Parity] Anomalies -> Duplicates D1: ${duplicateIdsInD1}, Duplicates PG: ${duplicateIdsInPg}, Authority: ${authorityMismatches}, Query Failures: ${queryFailures}`);

  return {
    success,
    metrics
  };
}

if (import.meta.url.startsWith('file:')) {
  const scriptPath = fileURLToPath(import.meta.url);
  if (process.argv[1] === scriptPath) {
    // If invoked directly, we expect a wrapper or proxy to provide the D1 interface
    // For actual execution, this script requires a Node.js D1 proxy or REST client injection.
    console.error('[Parity] Standalone execution requires dependency injection of D1 binding. See PRODUCTION_PARITY_RUNBOOK.md');
    process.exit(1);
  }
}
