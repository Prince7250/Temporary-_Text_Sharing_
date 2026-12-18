/**
 * Txtli Disaster Recovery — Gate A Staging Inspection Runner
 * 
 * Executes the authorized read-only baseline catalog inspection (Gate A)
 * against staging Supabase (db.plmzzxhldmlydbkdyjiz.supabase.co).
 * 
 * Safety & Invariant Guarantees:
 * - Window Enforcement: Checks current UTC timestamp against recorded Step 58 window.
 * - Staging Target Fencing: Fails closed on any production bleed (ABORT-03).
 * - Mandatory TLS: Requires sslmode=verify-full with server identity verification (ABORT-02).
 * - Read-Only Transaction: Sets transaction read only, statement timeout 5s, lock timeout 2s.
 * - Active Session Ceiling: Enforces 15-minute continuous execution deadline (ABORT-05).
 * - In-Memory Ephemeral Secret: Immediately deletes process.env.STAGING_RO_DB_URL upon ingestion.
 * - Allowlist Enforcement: Strictly executes catalog queries Q-01 through Q-08 only.
 * - Sanitized Diagnostics: Redacts all credentials and connection URLs from logs/errors.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Client } from 'pg';
import { sanitizeDiagnostic } from './cold-restore-preflight';

export interface GateARunnerConfig {
  windowStartUtc: string; // ISO string
  windowEndUtc: string;   // ISO string
  maxSessionDurationMs: number; // 900,000 ms (15 min)
  statementTimeoutMs: number;  // 5,000 ms
  lockTimeoutMs: number;       // 2,000 ms
  evidenceOutputPath: string;
  connectionUrl?: string; // Optional direct in-memory credential (for testing/programmatic injection)
  readFromStdinIfMissing?: boolean; // If true and env var missing, attempts to read credential from piped stdin
}

export const DEFAULT_GATE_A_CONFIG: GateARunnerConfig = {
  windowStartUtc: '2026-10-24T13:05:12.000Z',
  windowEndUtc: '2026-10-24T15:05:12.000Z',
  maxSessionDurationMs: 900_000,
  statementTimeoutMs: 5_000,
  lockTimeoutMs: 2_000,
  evidenceOutputPath: path.resolve(process.cwd(), 'docs/dr/evidence/gate-a-staging-baseline.json')
};

export interface GateAExecutionResult {
  status: 'SUCCESS' | 'ABORTED — NO REMOTE CONNECTION' | 'FAILED_DURING_EXECUTION';
  abortCode?: string;
  reason?: string;
  utcStartTime?: string;
  utcEndTime?: string;
  remoteConnectionAttempted: boolean;
  queriesExecuted: string[];
  evidenceWritten: boolean;
  evidenceFilePath?: string;
}

export const APPROVED_GATE_A_QUERIES: Record<string, string> = {
  'Q-01': `SELECT current_setting('server_version_num')::int AS server_version_num, version();`,
  'Q-02': `SELECT current_database() AS db, current_user AS usr, session_user AS s_usr, inet_server_addr() AS s_addr;`,
  'Q-03': `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;`,
  'Q-04': `SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position;`,
  'Q-05': `SELECT tc.table_name, kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema WHERE tc.table_schema = 'public' AND tc.constraint_type = 'PRIMARY KEY' ORDER BY tc.table_name;`,
  'Q-06': `SELECT viewname, definition FROM pg_catalog.pg_views WHERE schemaname = 'public' AND viewname = 'pastes_metadata_vw';`,
  'Q-07': `WITH RECURSIVE role_tree AS (SELECT am.member, am.roleid FROM pg_catalog.pg_auth_members am UNION SELECT rt.member, am.roleid FROM role_tree rt JOIN pg_catalog.pg_auth_members am ON rt.roleid = am.member) SELECT r.rolname, ARRAY(SELECT DISTINCT m.rolname::text FROM role_tree rt JOIN pg_catalog.pg_roles m ON rt.roleid = m.oid WHERE rt.member = r.oid ORDER BY m.rolname::text) AS member_of_roles FROM pg_catalog.pg_roles r WHERE r.rolname IN ('txtli_app_standby', 'txtli_recovery', 'postgres', 'supabase_admin', current_user) ORDER BY r.rolname;`,
  'Q-08': `SELECT table_name, has_table_privilege('txtli_app_standby', 'public.' || table_name, 'SELECT') AS can_select, has_table_privilege('txtli_app_standby', 'public.' || table_name, 'INSERT') AS can_insert, has_table_privilege('txtli_app_standby', 'public.' || table_name, 'UPDATE') AS can_update, has_table_privilege('txtli_app_standby', 'public.' || table_name, 'DELETE') AS can_delete FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name;`
};

/**
 * Validates the current execution window against the recorded UTC boundary.
 */
export function validateExecutionWindow(now: Date, config: GateARunnerConfig): { valid: boolean; abortCode?: string; reason?: string } {
  const nowMs = now.getTime();
  const startMs = new Date(config.windowStartUtc).getTime();
  const endMs = new Date(config.windowEndUtc).getTime();

  if (nowMs < startMs) {
    return {
      valid: false,
      abortCode: 'ABORT-01',
      reason: `Current UTC time (${now.toISOString()}) is prior to authorized window start (${config.windowStartUtc}).`
    };
  }

  if (nowMs >= endMs) {
    return {
      valid: false,
      abortCode: 'ABORT-05',
      reason: `Current UTC time (${now.toISOString()}) has exceeded authorized window end (${config.windowEndUtc}). Execution window expired.`
    };
  }

  const remainingMs = endMs - nowMs;
  if (remainingMs < 60_000) { // Require at least 1 minute remaining
    return {
      valid: false,
      abortCode: 'ABORT-05',
      reason: `Insufficient time remaining in execution window (${Math.round(remainingMs / 1000)}s remaining).`
    };
  }

  return { valid: true };
}

/**
 * Ephemeral stdin stream reader with bounded timeout.
 */
export function readCredentialFromStdin(timeoutMs: number = 2000): Promise<string> {
  return new Promise((resolve) => {
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      finish(buffer.trim());
    }, timeoutMs);

    function finish(res: string) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        process.stdin.removeListener('data', onData);
        process.stdin.removeListener('end', onEnd);
        process.stdin.removeListener('error', onError);
        process.stdin.pause();
      } catch {
        // Ignore cleanup errors
      }
      resolve(res);
    }

    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      if (buffer.includes('\n')) {
        finish(buffer.split(/\r?\n/)[0].trim());
      }
    };

    const onEnd = () => finish(buffer.trim());
    const onError = () => finish('');

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();
  });
}

/**
 * Resolves the database connection credential from authorized runtime channels:
 * 1. Direct in-memory config (`config.connectionUrl`) — scrubbed immediately upon resolution
 * 2. Process environment variable (`process.env.STAGING_RO_DB_URL`) — scrubbed immediately with `delete`
 * 3. Piped stdin stream — consumed once and buffered strictly in ephemeral memory
 */
export async function resolveCredential(config: GateARunnerConfig): Promise<string | undefined> {
  // Channel 1: In-memory programmatic config
  if (config.connectionUrl && config.connectionUrl.trim() !== '') {
    const url = config.connectionUrl;
    delete config.connectionUrl;
    return url;
  }

  // Channel 2: Environment variable
  if (process.env.STAGING_RO_DB_URL && process.env.STAGING_RO_DB_URL.trim() !== '') {
    const url = process.env.STAGING_RO_DB_URL;
    delete process.env.STAGING_RO_DB_URL;
    return url;
  }

  // Channel 3: Piped stdin
  if (config.readFromStdinIfMissing && !process.stdin.isTTY) {
    try {
      const stdinData = await readCredentialFromStdin();
      if (stdinData && stdinData.trim() !== '') {
        return stdinData.trim();
      }
    } catch {
      // Ignore stdin read failure, will fail closed below
    }
  }

  return undefined;
}

/**
 * Validates connection string safety and fencing.
 */
export function validateConnectionString(connectionUrl?: string): {
  valid: boolean;
  abortCode?: string;
  reason?: string;
  isSuperuser?: boolean;
} {
  if (!connectionUrl || connectionUrl.trim() === '') {
    return {
      valid: false,
      abortCode: 'ABORT-02',
      reason: 'Missing STAGING_RO_DB_URL connection string from environment, programmatic config, or stdin stream.'
    };
  }

  const raw = connectionUrl.toLowerCase();

  // Production fencing check
  if (raw.includes('mrdbfqqwzvnbfyivmbmh') || raw.includes('pastedrop-db') || raw.includes('ac894692bb3c41399e03410a91da7a17')) {
    return {
      valid: false,
      abortCode: 'ABORT-03',
      reason: 'Production infrastructure detected in connection URL. Immediate abort triggered.'
    };
  }

  // Staging host verification
  if (!raw.includes('db.plmzzxhldmlydbkdyjiz.supabase.co')) {
    return {
      valid: false,
      abortCode: 'ABORT-02',
      reason: 'Endpoint cannot be verified as staging Supabase target (db.plmzzxhldmlydbkdyjiz.supabase.co).'
    };
  }

  // TLS verification
  if (!raw.includes('sslmode=verify-full')) {
    return {
      valid: false,
      abortCode: 'ABORT-02',
      reason: 'Mandatory TLS with server identity verification required. sslmode=verify-full is absent.'
    };
  }

  // Superuser check
  if (raw.includes('postgres:') || raw.includes('supabase_admin:')) {
    return {
      valid: false,
      abortCode: 'ABORT-04',
      reason: 'Superuser connection profile is prohibited for Gate A read-only baseline inspection.'
    };
  }

  return { valid: true };
}

/**
 * Main execution harness for Gate A.
 */
export async function runGateA(config: GateARunnerConfig = DEFAULT_GATE_A_CONFIG): Promise<GateAExecutionResult> {
  const executionStart = new Date();

  // 1. Validate Execution Window
  const windowCheck = validateExecutionWindow(executionStart, config);
  if (!windowCheck.valid) {
    return {
      status: 'ABORTED — NO REMOTE CONNECTION',
      abortCode: windowCheck.abortCode,
      reason: windowCheck.reason,
      utcStartTime: executionStart.toISOString(),
      remoteConnectionAttempted: false,
      queriesExecuted: [],
      evidenceWritten: false
    };
  }

  // 2. Ingest & Scrub Credential via Multi-Channel Handoff
  const rawUrl = await resolveCredential(config);

  // 3. Validate Connection URL
  const connCheck = validateConnectionString(rawUrl);
  if (!connCheck.valid) {
    return {
      status: 'ABORTED — NO REMOTE CONNECTION',
      abortCode: connCheck.abortCode,
      reason: connCheck.reason,
      utcStartTime: executionStart.toISOString(),
      remoteConnectionAttempted: false,
      queriesExecuted: [],
      evidenceWritten: false
    };
  }

  // If a valid connection URL was present, proceed with live session under active timers
  const client = new Client({
    connectionString: rawUrl,
    ssl: {
      rejectUnauthorized: true
    },
    statement_timeout: config.statementTimeoutMs,
    query_timeout: config.statementTimeoutMs,
    connectionTimeoutMillis: 5000
  });

  const queriesExecuted: string[] = [];
  const rawResults: Record<string, unknown> = {};

  try {
    // 4. Connect with Session Timeout Deadline
    const sessionDeadline = Date.now() + config.maxSessionDurationMs;
    await client.connect();

    // 5. Enforce Read-Only Transaction & Timeouts
    await client.query(`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;`);
    await client.query(`SET statement_timeout = ${config.statementTimeoutMs};`);
    await client.query(`SET lock_timeout = ${config.lockTimeoutMs};`);

    // 6. Execute Q-01 through Q-08 Sequentially
    for (const [qid, sql] of Object.entries(APPROVED_GATE_A_QUERIES)) {
      if (Date.now() >= sessionDeadline) {
        throw new Error(`[ABORT-05] 15-minute active database session deadline reached prior to ${qid}.`);
      }
      const res = await client.query(sql);
      rawResults[qid] = res.rows;
      queriesExecuted.push(qid);
    }

    // 7. Write Genuine Evidence Output
    const evidencePayload = {
      gate: 'A',
      environment: 'staging',
      targetHost: 'db.plmzzxhldmlydbkdyjiz.supabase.co',
      executedAt: executionStart.toISOString(),
      completedAt: new Date().toISOString(),
      results: rawResults
    };

    fs.writeFileSync(config.evidenceOutputPath, JSON.stringify(evidencePayload, null, 2), 'utf-8');

    return {
      status: 'SUCCESS',
      utcStartTime: executionStart.toISOString(),
      utcEndTime: new Date().toISOString(),
      remoteConnectionAttempted: true,
      queriesExecuted,
      evidenceWritten: true,
      evidenceFilePath: config.evidenceOutputPath
    };
  } catch (err: any) {
    const sanitized = sanitizeDiagnostic(err.message || String(err));
    return {
      status: 'FAILED_DURING_EXECUTION',
      abortCode: sanitized.includes('ABORT') ? sanitized.match(/ABORT-\d+/)?.[0] : 'ABORT-09',
      reason: sanitized,
      utcStartTime: executionStart.toISOString(),
      utcEndTime: new Date().toISOString(),
      remoteConnectionAttempted: true,
      queriesExecuted,
      evidenceWritten: false
    };
  } finally {
    try {
      await client.end();
    } catch {
      // Ignore disconnect errors during teardown
    }
  }
}

// Direct execution entrypoint
const isDirectExecution = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isDirectExecution) {
  const readStdin = process.argv.includes('--stdin') || !process.stdin.isTTY;
  runGateA({
    ...DEFAULT_GATE_A_CONFIG,
    readFromStdinIfMissing: readStdin
  }).then(res => {
    console.log(JSON.stringify(res, null, 2));
    if (res.status !== 'SUCCESS') {
      process.exit(1);
    }
  }).catch(err => {
    console.error('Fatal Runner Exception:', sanitizeDiagnostic(err.message || String(err)));
    process.exit(1);
  });
}
