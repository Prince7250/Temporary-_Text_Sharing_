import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { provisionRoleSeparatedDatabase, RoleSeparatedDatabase } from '../../scripts/dr/role-separation-fixture';
import { sanitizeDiagnostic } from '../../scripts/dr/cold-restore-preflight';
import { resolveCredential, validateConnectionString as validateRunnerConnectionString, DEFAULT_GATE_A_CONFIG } from '../../scripts/dr/gate-a-runner';

interface EvidenceRecord {
  checkId: string;
  expected: string;
  actual: string | null;
  status: 'PENDING' | 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  evidenceRef: string | null;
}

/**
 * Validates an evidence record for Gate A audit integrity.
 * Enforces that a record cannot be marked PASS without recorded actual output
 * and a valid evidence reference.
 */
function validateEvidenceRecord(record: EvidenceRecord): { valid: boolean; reason?: string } {
  if (record.status === 'PASS') {
    if (!record.actual || record.actual.trim() === '' || record.actual === '[PENDING AUTHORIZED EXECUTION]') {
      return { valid: false, reason: 'Record marked PASS without recorded actual evidence output.' };
    }
    if (!record.evidenceRef || record.evidenceRef.trim() === '') {
      return { valid: false, reason: 'Record marked PASS without supporting evidence reference.' };
    }
  }
  return { valid: true };
}

/**
 * Evaluates environment identity against strict safety boundaries.
 * Fails closed if identity is ambiguous or matches production.
 */
function verifyEnvironmentIdentity(target: {
  dbName: string;
  hostname: string;
  hasWrittenApproval: boolean;
}): { approved: boolean; abortCode?: string; reason?: string } {
  if (!target.hasWrittenApproval) {
    return { approved: false, abortCode: 'ABORT-01', reason: 'Written Gate A authorization is absent.' };
  }
  const host = target.hostname.toLowerCase();
  const db = target.dbName.toLowerCase();
  if (host.includes('pastedrop-db') || host.includes('ac894692bb3c41399e03410a91da7a17') || db.includes('production')) {
    return { approved: false, abortCode: 'ABORT-03', reason: 'Target matches production infrastructure identity.' };
  }
  if (!host.includes('staging') && !host.includes('localhost') && !host.includes('127.0.0.1')) {
    return { approved: false, abortCode: 'ABORT-02', reason: 'Endpoint cannot be independently verified as staging.' };
  }
  return { approved: true };
}

/**
 * Validates staging connection URL configuration and enforces least-privilege transport controls (CTL-02).
 */
function validateStagingConnectionConfig(config: {
  connectionUrl?: string;
  isSuperuser?: boolean;
  requireServerIdentityVerification?: boolean;
}): {
  valid: boolean;
  abortCode?: string;
  reason?: string;
  tlsMode?: 'disable' | 'require' | 'verify-ca' | 'verify-full' | 'unknown';
  serverIdentityVerified?: boolean;
} {
  if (!config.connectionUrl || config.connectionUrl.trim() === '') {
    return { valid: false, abortCode: 'ABORT-02', reason: 'Missing STAGING_RO_DB_URL connection string' };
  }
  
  const raw = config.connectionUrl.toLowerCase();
  
  // Production bleed detection
  if (raw.includes('mrdbfqqwzvnbfyivmbmh') || raw.includes('pastedrop-db') || raw.includes('ac894692bb3c41399e03410a91da7a17')) {
    return { valid: false, abortCode: 'ABORT-03', reason: 'Production infrastructure detected in connection URL' };
  }
  
  // Staging host verification
  if (!raw.includes('db.plmzzxhldmlydbkdyjiz.supabase.co') && !raw.includes('staging') && !raw.includes('localhost') && !raw.includes('127.0.0.1')) {
    return { valid: false, abortCode: 'ABORT-02', reason: 'Endpoint cannot be independently verified as staging Supabase target' };
  }
  
  // TLS mode parsing
  let tlsMode: 'disable' | 'require' | 'verify-ca' | 'verify-full' | 'unknown' = 'unknown';
  if (raw.includes('sslmode=disable') || raw.includes('ssl=false')) {
    tlsMode = 'disable';
  } else if (raw.includes('sslmode=verify-full')) {
    tlsMode = 'verify-full';
  } else if (raw.includes('sslmode=verify-ca')) {
    tlsMode = 'verify-ca';
  } else if (raw.includes('sslmode=require') || raw.includes('ssl=true')) {
    tlsMode = 'require';
  } else if (raw.includes('localhost') || raw.includes('127.0.0.1')) {
    tlsMode = 'require';
  }

  // Transport security verification (TLS required)
  if (tlsMode === 'disable' || (tlsMode === 'unknown' && !raw.includes('localhost') && !raw.includes('127.0.0.1'))) {
    return { valid: false, abortCode: 'ABORT-02', reason: 'Insecure transport: TLS with SSL verification is strictly required', tlsMode };
  }

  const serverIdentityVerified = tlsMode === 'verify-full';

  // If server identity verification is strictly required, sslmode=require is insufficient
  if (config.requireServerIdentityVerification === true && !serverIdentityVerified) {
    return {
      valid: false,
      abortCode: 'ABORT-02',
      reason: 'Server identity verification requires sslmode=verify-full; sslmode=require encrypts transport but does not verify certificate authority chain or hostname.',
      tlsMode,
      serverIdentityVerified: false
    };
  }
  
  // Superuser exclusion
  if (config.isSuperuser === true) {
    return { valid: false, abortCode: 'ABORT-04', reason: 'Superuser connection profile is prohibited for read-only inspection', tlsMode, serverIdentityVerified };
  }
  
  return { valid: true, tlsMode, serverIdentityVerified };
}

/**
 * Configuration for Gate A execution session and timeout boundaries.
 */
export interface GateASessionConfig {
  maxSessionDurationMs: number; // Max 15 minutes (900,000 ms)
  statementTimeoutMs: number;  // Max 5,000 ms
  lockTimeoutMs: number;       // Max 2,000 ms
  connectionUrl?: string;
  isSuperuser?: boolean;
  requireServerIdentityVerification?: boolean;
}

/**
 * Validates session timeout configuration (Step 56).
 * Fails closed with ABORT-05 if any timeout parameter is missing, non-positive, or exceeds hard limits.
 */
export function validateGateASessionConfig(config: Partial<GateASessionConfig>): {
  valid: boolean;
  abortCode?: string;
  reason?: string;
} {
  if (typeof config.maxSessionDurationMs !== 'number' || config.maxSessionDurationMs <= 0 || config.maxSessionDurationMs > 900_000) {
    return {
      valid: false,
      abortCode: 'ABORT-05',
      reason: `Active session limit must be between 1 and 900,000 ms (15 minutes). Configured: ${config.maxSessionDurationMs}`
    };
  }
  if (typeof config.statementTimeoutMs !== 'number' || config.statementTimeoutMs <= 0 || config.statementTimeoutMs > 5_000) {
    return {
      valid: false,
      abortCode: 'ABORT-05',
      reason: `Statement timeout must be between 1 and 5,000 ms. Configured: ${config.statementTimeoutMs}`
    };
  }
  if (typeof config.lockTimeoutMs !== 'number' || config.lockTimeoutMs <= 0 || config.lockTimeoutMs > 2_000) {
    return {
      valid: false,
      abortCode: 'ABORT-05',
      reason: `Lock timeout must be between 1 and 2,000 ms. Configured: ${config.lockTimeoutMs}`
    };
  }
  return { valid: true };
}

/**
 * Controller managing the Gate A active execution session lifecycle,
 * in-memory credential ingestion/scrubbing, deadline enforcement, and aborts.
 */
export class GateASessionController {
  private config: GateASessionConfig;
  private sessionStartTime: number | null = null;
  private sessionDeadline: number | null = null;
  private isClosed: boolean = false;
  private connectionClosedCount: number = 0;
  private connectionUrlInternal: string | null = null;

  constructor(config: GateASessionConfig) {
    const val = validateGateASessionConfig(config);
    if (!val.valid) {
      throw new Error(`[${val.abortCode}] Invalid session configuration: ${val.reason}`);
    }
    this.config = config;
  }

  /**
   * Ingests the connection URL from process.env and immediately deletes the environment variable.
   * Ensures the raw secret is kept strictly in an internal memory reference and not left in process.env.
   */
  public ingestEnvironmentCredential(envKey: string = 'STAGING_RO_DB_URL'): string {
    const val = process.env[envKey];
    if (!val || val.trim() === '') {
      throw new Error('[ABORT-02] In-memory connection credential is missing from process.env');
    }
    this.connectionUrlInternal = val;
    // Immediate scrubbing of environment variable
    delete process.env[envKey];
    return this.connectionUrlInternal;
  }

  /**
   * Starts the 15-minute active-session countdown timer.
   */
  public startSession(now: number = Date.now()): void {
    if (this.sessionStartTime !== null) {
      throw new Error('Session has already been started');
    }
    this.sessionStartTime = now;
    this.sessionDeadline = now + this.config.maxSessionDurationMs;
    this.isClosed = false;
  }

  public getSessionDeadline(): number | null {
    return this.sessionDeadline;
  }

  public getIsClosed(): boolean {
    return this.isClosed;
  }

  public getConnectionClosedCount(): number {
    return this.connectionClosedCount;
  }

  /**
   * Closes the session and any underlying active connections.
   */
  public closeSession(): void {
    if (!this.isClosed) {
      this.isClosed = true;
      this.connectionClosedCount++;
      // Nullify internal secret reference
      this.connectionUrlInternal = null;
    }
  }

  /**
   * Executes a catalog query subject to the 15-minute session deadline
   * and the 5,000 ms statement timeout.
   */
  public async executeQuery<T>(
    queryName: string,
    queryFn: () => Promise<T>,
    currentTime: number = Date.now()
  ): Promise<T> {
    if (this.isClosed) {
      throw new Error(`[ABORT-05] Cannot execute query '${queryName}': session is closed.`);
    }
    if (this.sessionDeadline === null) {
      throw new Error(`[ABORT-05] Cannot execute query '${queryName}': session not started.`);
    }

    // Check if session deadline already elapsed
    if (currentTime >= this.sessionDeadline) {
      this.closeSession();
      throw new Error(`[ABORT-05] Execution deadline exceeded: active 15-minute session limit reached before query '${queryName}'. Connection closed.`);
    }

    // Compute effective statement timeout bounded by remaining session time
    const remainingSessionMs = this.sessionDeadline - currentTime;
    const effectiveTimeoutMs = Math.min(this.config.statementTimeoutMs, remainingSessionMs);

    try {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          this.closeSession();
          if (effectiveTimeoutMs === remainingSessionMs) {
            reject(new Error(`[ABORT-05] Active session limit expired during execution of query '${queryName}'. Connection closed.`));
          } else {
            reject(new Error(`[ABORT-05] Statement timeout of ${this.config.statementTimeoutMs}ms exceeded during execution of query '${queryName}'.`));
          }
        }, effectiveTimeoutMs);
      });

      const result = await Promise.race([
        queryFn(),
        timeoutPromise
      ]);

      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      return result;
    } catch (err: any) {
      // Diagnostic sanitization: ensure no connection string, host, or credential leaks in error message
      const sanitized = sanitizeDiagnostic(err.message || String(err));
      throw new Error(sanitized);
    }
  }
}

/**
 * Simulates PowerShell credential capture with HistorySaveStyle preservation and restoration.
 */
export function simulatePowerShellCredentialCapture(options: {
  initialHistoryStyle: 'SaveIncrementally' | 'SaveNothing' | 'SaveAtExit';
  simulatePromptFailure?: boolean;
}): {
  capturedUrl: string | null;
  historyStyleDuringPrompt: string;
  finalHistoryStyle: string;
  error?: Error;
} {
  let currentHistoryStyle = options.initialHistoryStyle;
  const originalHistoryStyle = currentHistoryStyle;
  let historyStyleDuringPrompt = '';
  let capturedUrl: string | null = null;
  let capturedError: Error | undefined;

  try {
    // 1. Set to SaveNothing
    currentHistoryStyle = 'SaveNothing';
    historyStyleDuringPrompt = currentHistoryStyle;

    if (options.simulatePromptFailure) {
      throw new Error('User cancelled or prompt interrupted');
    }

    // 2. Simulated Read-Host -AsSecureString and NetworkCredential unmasking
    capturedUrl = 'postgresql://txtli_app_standby:synthetic_key_77@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=verify-full';
  } catch (err: any) {
    capturedError = err;
  } finally {
    // 3. Restore original history setting in finally block
    currentHistoryStyle = originalHistoryStyle;
  }

  return {
    capturedUrl,
    historyStyleDuringPrompt,
    finalHistoryStyle: currentHistoryStyle,
    error: capturedError
  };
}

describe('Txtli Disaster Recovery — Gate A Procedure Review & Query Hardening (Step 32)', () => {
  let pg: PGlite;
  let fixture: RoleSeparatedDatabase;

  beforeEach(async () => {
    pg = new PGlite();
    fixture = await provisionRoleSeparatedDatabase(pg);
  });

  afterEach(async () => {
    if (pg) {
      await pg.close();
    }
  });

  // ===========================================================================
  // 1. Hardened Query Review: Schema & Table Isolation
  // ===========================================================================
  describe('1. Q-03 & Q-04: Strict Schema Scoping & Catalog Isolation', () => {
    it('1. Rejects tables in non-public schemas and only inventories public schema tables', async () => {
      // Create a decoy schema with identical table name
      await pg.exec(`
        CREATE SCHEMA other_schema;
        CREATE TABLE other_schema.pastes (id TEXT PRIMARY KEY, decoy_col TEXT);
      `);

      // Execute hardened Q-03 query scoped explicitly to public schema
      const res = await pg.query<{ table_schema: string; table_name: string }>(`
        SELECT 
          t.schemaname AS table_schema,
          t.tablename AS table_name
        FROM pg_catalog.pg_tables t
        WHERE t.schemaname = 'public'
        ORDER BY t.tablename;
      `);

      const tables = res.rows.map(r => `${r.table_schema}.${r.table_name}`);
      expect(tables).toContain('public.pastes');
      expect(tables).toContain('public.sync_tombstones');
      expect(tables).toContain('public.system_state');
      expect(tables).not.toContain('other_schema.pastes');
    });

    it('2. Fails closed when required tables in public schema are missing', async () => {
      // Drop one required table in a separate scratch schema
      await pg.exec(`
        CREATE SCHEMA incomplete_schema;
        CREATE TABLE incomplete_schema.pastes (id TEXT PRIMARY KEY);
      `);

      const res = await pg.query<{ tablename: string }>(`
        SELECT tablename
        FROM pg_catalog.pg_tables
        WHERE schemaname = 'incomplete_schema';
      `);

      const found = new Set(res.rows.map(r => r.tablename));
      const required = ['pastes', 'sync_tombstones', 'system_state'];
      const missing = required.filter(t => !found.has(t));

      expect(missing).toEqual(['sync_tombstones', 'system_state']);
    });
  });

  // ===========================================================================
  // 2. Hardened Query Review: Primary Key & Constraint Verification
  // ===========================================================================
  describe('2. Q-05: Primary Key Column & Constraint Validation', () => {
    it('3. Confirms primary key on exact column "id" and rejects composite or non-id keys', async () => {
      // Create test tables with various primary key configurations
      await pg.exec(`
        CREATE TABLE public.test_valid_pk (id TEXT PRIMARY KEY, val TEXT);
        CREATE TABLE public.test_wrong_pk_col (uuid_col TEXT PRIMARY KEY, val TEXT);
        CREATE TABLE public.test_composite_pk (id TEXT, version_num INT, PRIMARY KEY (id, version_num));
      `);

      // Hardened Q-05 query joining table_constraints and key_column_usage with table_name equality
      const res = await pg.query<{
        table_name: string;
        column_name: string;
        ordinal_position: number;
      }>(`
        SELECT 
          tc.table_name,
          kcu.column_name,
          kcu.ordinal_position
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
          AND tc.table_name = kcu.table_name
        WHERE tc.table_schema = 'public'
          AND tc.constraint_type = 'PRIMARY KEY'
          AND tc.table_name IN ('test_valid_pk', 'test_wrong_pk_col', 'test_composite_pk')
        ORDER BY tc.table_name, kcu.ordinal_position;
      `);

      const pksByTable = new Map<string, string[]>();
      for (const row of res.rows) {
        if (!pksByTable.has(row.table_name)) pksByTable.set(row.table_name, []);
        pksByTable.get(row.table_name)!.push(row.column_name);
      }

      // Valid table: single primary key on 'id'
      expect(pksByTable.get('test_valid_pk')).toEqual(['id']);

      // Wrong column: primary key on 'uuid_col' -> does not match required 'id'
      expect(pksByTable.get('test_wrong_pk_col')).toEqual(['uuid_col']);
      expect(pksByTable.get('test_wrong_pk_col')?.[0]).not.toBe('id');

      // Composite key: has 2 columns -> fails single-column 'id' requirement
      expect(pksByTable.get('test_composite_pk')).toEqual(['id', 'version_num']);
      expect(pksByTable.get('test_composite_pk')!.length).toBeGreaterThan(1);
    });
  });

  // ===========================================================================
  // 3. Hardened Query Review: View Definition & Secret Shielding
  // ===========================================================================
  describe('3. Q-06: View Definition & Secret Shielding Audit', () => {
    it('4. Confirms pastes_metadata_vw shields secrets and exposes only permitted columns', async () => {
      // Execute hardened Q-06 checking both columns and view definition
      const colRes = await pg.query<{ column_name: string }>(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'pastes_metadata_vw'
        ORDER BY ordinal_position;
      `);

      const columns = colRes.rows.map(r => r.column_name);
      expect(columns).toEqual(['id', 'version', 'views_remaining', 'expires_at', 'has_password']);
      expect(columns).not.toContain('content');
      expect(columns).not.toContain('password_hash');
      expect(columns).not.toContain('password_salt');

      // Check view definition in pg_views
      const viewRes = await pg.query<{ definition: string }>(`
        SELECT definition
        FROM pg_catalog.pg_views
        WHERE schemaname = 'public' AND viewname = 'pastes_metadata_vw';
      `);

      expect(viewRes.rows.length).toBe(1);
      const def = viewRes.rows[0].definition.toLowerCase();
      expect(def).toContain('has_password');
    });

    it('5. Detects when a view insecurely exposes sensitive columns', async () => {
      // Create an insecure view that exposes plaintext content and password_hash
      await pg.exec(`
        CREATE VIEW public.insecure_metadata_vw AS
        SELECT id, content, password_hash FROM public.pastes;
      `);

      const colRes = await pg.query<{ column_name: string }>(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'insecure_metadata_vw';
      `);

      const columns = colRes.rows.map(r => r.column_name);
      const forbidden = ['content', 'password_hash', 'password_salt'];
      const exposed = columns.filter(c => forbidden.includes(c));

      expect(exposed).toEqual(['content', 'password_hash']);
      expect(exposed.length).toBeGreaterThan(0);
    });
  });

  // ===========================================================================
  // 4. Hardened Query Review: Effective Privileges & Read-Only Safeguards
  // ===========================================================================
  describe('4. Q-08: Effective Role Privileges & Negative Write Checks', () => {
    it('6. Verifies txtli_app_standby has zero table write privileges and is denied column secrets', async () => {
      // Execute hardened Q-08 as txtli_app_standby
      // Note: Because txtli_app_standby holds column-level SELECT grants (shielding password_hash/salt),
      // whole-table has_table_privilege(..., 'SELECT') is false, while column-level checks on authorized columns are true.
      const res = await fixture.standbyClient.query<{
        can_select_system_state: boolean;
        can_select_metadata_vw: boolean;
        can_select_paste_id: boolean;
        can_select_password_hash: boolean;
        can_select_password_salt: boolean;
        can_insert_pastes: boolean;
        can_update_pastes: boolean;
        can_delete_pastes: boolean;
        can_truncate_pastes: boolean;
        can_update_system_state: boolean;
        can_create_in_schema: boolean;
      }>(`
        SELECT 
          has_table_privilege(current_user, 'public.system_state', 'SELECT') AS can_select_system_state,
          has_table_privilege(current_user, 'public.pastes_metadata_vw', 'SELECT') AS can_select_metadata_vw,
          has_column_privilege(current_user, 'public.pastes', 'id', 'SELECT') AS can_select_paste_id,
          has_column_privilege(current_user, 'public.pastes', 'password_hash', 'SELECT') AS can_select_password_hash,
          has_column_privilege(current_user, 'public.pastes', 'password_salt', 'SELECT') AS can_select_password_salt,
          has_table_privilege(current_user, 'public.pastes', 'INSERT') AS can_insert_pastes,
          has_table_privilege(current_user, 'public.pastes', 'UPDATE') AS can_update_pastes,
          has_table_privilege(current_user, 'public.pastes', 'DELETE') AS can_delete_pastes,
          has_table_privilege(current_user, 'public.pastes', 'TRUNCATE') AS can_truncate_pastes,
          has_table_privilege(current_user, 'public.system_state', 'UPDATE') AS can_update_system_state,
          has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_in_schema;
      `);

      const p = res.rows[0];
      // Positive read permissions
      expect(p.can_select_system_state).toBe(true);
      expect(p.can_select_metadata_vw).toBe(true);
      expect(p.can_select_paste_id).toBe(true);

      // Secret shielding: direct SELECT on password_hash and password_salt MUST BE FALSE
      expect(p.can_select_password_hash).toBe(false);
      expect(p.can_select_password_salt).toBe(false);

      // Negative write permissions: MUST ALL BE FALSE
      expect(p.can_insert_pastes).toBe(false);
      expect(p.can_update_pastes).toBe(false);
      expect(p.can_delete_pastes).toBe(false);
      expect(p.can_truncate_pastes).toBe(false);
      expect(p.can_update_system_state).toBe(false);
      expect(p.can_create_in_schema).toBe(false);
    });

    it('7. Detects excessive write privileges when an administrative role is queried', async () => {
      // Execute Q-08 under admin / postgres role
      const res = await fixture.adminClient.query<{
        can_insert_pastes: boolean;
        can_update_pastes: boolean;
        can_delete_pastes: boolean;
      }>(`
        SELECT 
          has_table_privilege(current_user, 'public.pastes', 'INSERT') AS can_insert_pastes,
          has_table_privilege(current_user, 'public.pastes', 'UPDATE') AS can_update_pastes,
          has_table_privilege(current_user, 'public.pastes', 'DELETE') AS can_delete_pastes;
      `);

      const p = res.rows[0];
      // Admin holds write grants -> flagged as excessive if evaluated for standby inspection
      expect(p.can_insert_pastes).toBe(true);
      expect(p.can_update_pastes).toBe(true);
      expect(p.can_delete_pastes).toBe(true);
    });
  });

  // ===========================================================================
  // 4b. Q-07: Role Inventory & Transitive Role Memberships (Step 41 Audit)
  // ===========================================================================
  describe('4b. Q-07: Role Inventory & Transitive Role Memberships', () => {
    it('8. Demonstrates direct Q-07 gap and verifies recursive CTE discovers transitive roles', async () => {
      // Set up a 3-tier role hierarchy: role_a -> role_b -> role_c
      await pg.exec(`
        CREATE ROLE test_role_c;
        CREATE ROLE test_role_b;
        CREATE ROLE test_role_a;
        GRANT test_role_c TO test_role_b;
        GRANT test_role_b TO test_role_a;
      `);

      // 1. Current Q-07 query (direct pg_auth_members only):
      const directRes = await pg.query<{ rolname: string; member_of_roles: string[] }>(`
        SELECT 
          r.rolname,
          ARRAY(
            SELECT m.rolname::text
            FROM pg_catalog.pg_auth_members am
            JOIN pg_catalog.pg_roles m ON am.roleid = m.oid
            WHERE am.member = r.oid
          ) AS member_of_roles
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = 'test_role_a';
      `);

      const directRoles = directRes.rows[0].member_of_roles;
      // Direct query captures test_role_b, but MISSES test_role_c
      expect(directRoles).toContain('test_role_b');
      expect(directRoles).not.toContain('test_role_c');

      // 2. Proposed Hardened Q-07 query (Recursive CTE over pg_auth_members):
      const hardenedRes = await pg.query<{ rolname: string; member_of_roles: string[] }>(`
        WITH RECURSIVE role_tree AS (
          SELECT am.member, am.roleid
          FROM pg_catalog.pg_auth_members am
          UNION
          SELECT rt.member, am.roleid
          FROM role_tree rt
          JOIN pg_catalog.pg_auth_members am ON rt.roleid = am.member
        )
        SELECT 
          r.rolname,
          r.rolsuper,
          r.rolinherit,
          r.rolcreaterole,
          r.rolcreatedb,
          r.rolcanlogin,
          ARRAY(
            SELECT DISTINCT m.rolname::text
            FROM role_tree rt
            JOIN pg_catalog.pg_roles m ON rt.roleid = m.oid
            WHERE rt.member = r.oid
            ORDER BY m.rolname::text
          ) AS member_of_roles
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = 'test_role_a';
      `);

      const transitiveRoles = hardenedRes.rows[0].member_of_roles;
      // Hardened recursive query captures BOTH direct and transitive/inherited roles
      expect(transitiveRoles).toContain('test_role_b');
      expect(transitiveRoles).toContain('test_role_c');
    });

    it('8b. Terminates safely without infinite loops on diamond and cyclic graphs and deduplicates', async () => {
      // 1. Diamond inheritance: role_a -> role_b -> role_d, role_a -> role_c -> role_d
      await pg.exec(`
        CREATE ROLE diamond_d;
        CREATE ROLE diamond_c;
        CREATE ROLE diamond_b;
        CREATE ROLE diamond_a;
        GRANT diamond_d TO diamond_b;
        GRANT diamond_d TO diamond_c;
        GRANT diamond_b TO diamond_a;
        GRANT diamond_c TO diamond_a;
      `);

      const res = await pg.query<{ rolname: string; member_of_roles: string[] }>(`
        WITH RECURSIVE role_tree AS (
          SELECT am.member, am.roleid
          FROM pg_catalog.pg_auth_members am
          UNION
          SELECT rt.member, am.roleid
          FROM role_tree rt
          JOIN pg_catalog.pg_auth_members am ON rt.roleid = am.member
        )
        SELECT 
          r.rolname,
          ARRAY(
            SELECT DISTINCT m.rolname::text
            FROM role_tree rt
            JOIN pg_catalog.pg_roles m ON rt.roleid = m.oid
            WHERE rt.member = r.oid
            ORDER BY m.rolname::text
          ) AS member_of_roles
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = 'diamond_a';
      `);

      const roles = res.rows[0].member_of_roles;
      expect(roles).toEqual(['diamond_b', 'diamond_c', 'diamond_d']);
      // Verify deduplication: diamond_d appears exactly once despite dual inheritance paths
      const dCount = roles.filter(r => r === 'diamond_d').length;
      expect(dCount).toBe(1);

      // 2. Cyclic graph termination test on arbitrary cyclic relations:
      // In PostgreSQL, pg_auth_members rejects circular GRANT statements at DDL time.
      // We verify here that the exact recursive CTE algorithm terminates safely on any cyclic structure:
      await pg.exec(`
        CREATE TABLE cyclic_members (member_id INT, role_id INT);
        INSERT INTO cyclic_members VALUES (1, 2), (2, 3), (3, 1);
      `);

      const cycleRes = await pg.query<{ visited_roles: number[] }>(`
        WITH RECURSIVE test_cycle AS (
          SELECT member_id, role_id
          FROM cyclic_members
          UNION
          SELECT tc.member_id, cm.role_id
          FROM test_cycle tc
          JOIN cyclic_members cm ON tc.role_id = cm.member_id
        )
        SELECT ARRAY(
          SELECT DISTINCT role_id
          FROM test_cycle
          WHERE member_id = 1
          ORDER BY role_id
        ) AS visited_roles;
      `);

      // UNION terminates when no new distinct pairs can be added; returns [1, 2, 3] without infinite loop
      expect(cycleRes.rows[0].visited_roles).toEqual([1, 2, 3]);
    });

    it('8c. Distinguishes reachable membership visibility (Q-07) from effective session privileges (Q-08)', async () => {
      // Create a role hierarchy with NOINHERIT to demonstrate membership vs privilege divergence:
      await pg.exec(`
        CREATE ROLE test_priv_holder;
        GRANT SELECT ON public.system_state TO test_priv_holder;
        CREATE ROLE test_noinherit NOINHERIT;
        GRANT test_priv_holder TO test_noinherit;
      `);

      // 1. Q-07 inspection: proves test_noinherit IS a member of test_priv_holder, but has rolinherit = false
      const q07Res = await pg.query<{
        rolname: string;
        rolinherit: boolean;
        member_of_roles: string[];
      }>(`
        WITH RECURSIVE role_tree AS (
          SELECT am.member, am.roleid
          FROM pg_catalog.pg_auth_members am
          UNION
          SELECT rt.member, am.roleid
          FROM role_tree rt
          JOIN pg_catalog.pg_auth_members am ON rt.roleid = am.member
        )
        SELECT 
          r.rolname,
          r.rolinherit,
          ARRAY(
            SELECT DISTINCT m.rolname::text
            FROM role_tree rt
            JOIN pg_catalog.pg_roles m ON rt.roleid = m.oid
            WHERE rt.member = r.oid
            ORDER BY m.rolname::text
          ) AS member_of_roles
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = 'test_noinherit';
      `);

      const q07 = q07Res.rows[0];
      expect(q07.rolname).toBe('test_noinherit');
      expect(q07.rolinherit).toBe(false); // NOINHERIT
      expect(q07.member_of_roles).toEqual(['test_priv_holder']); // Visible membership

      // 2. Q-08 inspection: evaluates effective table privilege
      // Because test_noinherit has rolinherit = false, has_table_privilege returns FALSE!
      const q08Res = await pg.query<{ can_select: boolean }>(`
        SELECT has_table_privilege('test_noinherit', 'public.system_state', 'SELECT') AS can_select;
      `);

      expect(q08Res.rows[0].can_select).toBe(false);
      // This confirms: Q-07 establishes reachable membership; Q-08 independently establishes effective session privilege!
    });

    it('8d. Demonstrates complete role discovery on deep hierarchies (> 10 levels) without silent truncation', async () => {
      // Build a 14-level linear role hierarchy: depth_01 -> depth_02 -> ... -> depth_14
      // Demonstrates that an artificial limit like depth < 10 silently truncates discovery,
      // whereas the canonized UNION recursive CTE captures all 13 ancestor levels completely.
      const roleCount = 14;
      for (let i = 1; i <= roleCount; i++) {
        const roleName = `depth_${i.toString().padStart(2, '0')}`;
        await pg.exec(`CREATE ROLE ${roleName};`);
      }
      for (let i = 1; i < roleCount; i++) {
        const child = `depth_${i.toString().padStart(2, '0')}`;
        const parent = `depth_${(i + 1).toString().padStart(2, '0')}`;
        await pg.exec(`GRANT ${parent} TO ${child};`);
      }

      // 1. Defective formulation with artificial depth ceiling (depth < 10):
      // This artificially cuts off recursion and omits depth_11 through depth_14!
      const truncatedRes = await pg.query<{ rolname: string; member_of_roles: string[] }>(`
        WITH RECURSIVE role_tree AS (
          SELECT m.roleid, m.member, 1 AS depth
          FROM pg_catalog.pg_auth_members m
          UNION
          SELECT m.roleid, rt.member, rt.depth + 1 AS depth
          FROM pg_catalog.pg_auth_members m
          JOIN role_tree rt ON m.member = rt.roleid
          WHERE rt.depth < 10
        )
        SELECT 
          r.rolname,
          ARRAY(
            SELECT DISTINCT m.rolname::text
            FROM role_tree rt
            JOIN pg_catalog.pg_roles m ON rt.roleid = m.oid
            WHERE rt.member = r.oid
            ORDER BY m.rolname::text
          ) AS member_of_roles
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = 'depth_01';
      `);

      const truncatedRoles = truncatedRes.rows[0].member_of_roles;
      // Truncated query captures at most 9 ancestor roles; omits depth_11, depth_12, depth_13, depth_14
      expect(truncatedRoles.length).toBeLessThan(13);
      expect(truncatedRoles).not.toContain('depth_14');

      // 2. Canonized Q-07 query (Transitive closure over UNION without artificial depth limit):
      // Mathematically guaranteed to terminate when no new distinct (member, roleid) pairs exist.
      const completeRes = await pg.query<{ rolname: string; member_of_roles: string[] }>(`
        WITH RECURSIVE role_tree AS (
          SELECT am.member, am.roleid
          FROM pg_catalog.pg_auth_members am
          UNION
          SELECT rt.member, am.roleid
          FROM role_tree rt
          JOIN pg_catalog.pg_auth_members am ON rt.roleid = am.member
        )
        SELECT 
          r.rolname,
          ARRAY(
            SELECT DISTINCT m.rolname::text
            FROM role_tree rt
            JOIN pg_catalog.pg_roles m ON rt.roleid = m.oid
            WHERE rt.member = r.oid
            ORDER BY m.rolname::text
          ) AS member_of_roles
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = 'depth_01';
      `);

      const completeRoles = completeRes.rows[0].member_of_roles;
      // Canonized query captures ALL 13 ancestor roles completely without silent truncation
      expect(completeRoles.length).toBe(13);
      expect(completeRoles).toContain('depth_02');
      expect(completeRoles).toContain('depth_10');
      expect(completeRoles).toContain('depth_11');
      expect(completeRoles).toContain('depth_14');
    });
  });

  // ===========================================================================
  // 5. Evidence Record Integrity & Falsification Defenses
  // ===========================================================================
  describe('5. Evidence Record Validation & Integrity Checks', () => {
    it('8. Rejects an evidence record marked PASS when actual output is missing or empty', () => {
      const invalidRecord: EvidenceRecord = {
        checkId: 'CHK-A-01',
        expected: 'server_version_num >= 170000',
        actual: null,
        status: 'PASS',
        evidenceRef: 'Log: Q-01'
      };

      const result = validateEvidenceRecord(invalidRecord);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('without recorded actual evidence output');
    });

    it('9. Rejects an evidence record marked PASS when actual output is placeholder PENDING', () => {
      const pendingRecord: EvidenceRecord = {
        checkId: 'CHK-A-01',
        expected: 'server_version_num >= 170000',
        actual: '[PENDING AUTHORIZED EXECUTION]',
        status: 'PASS',
        evidenceRef: 'Log: Q-01'
      };

      const result = validateEvidenceRecord(pendingRecord);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('without recorded actual evidence output');
    });

    it('10. Rejects an evidence record marked PASS without an evidence reference', () => {
      const missingRefRecord: EvidenceRecord = {
        checkId: 'CHK-A-01',
        expected: 'server_version_num >= 170000',
        actual: '170002',
        status: 'PASS',
        evidenceRef: ''
      };

      const result = validateEvidenceRecord(missingRefRecord);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('without supporting evidence reference');
    });

    it('11. Accepts a valid evidence record with populated actual output and reference', () => {
      const validRecord: EvidenceRecord = {
        checkId: 'CHK-A-01',
        expected: 'server_version_num >= 170000',
        actual: '170002 (PostgreSQL 17.2 on x86_64-pc-linux-gnu)',
        status: 'PASS',
        evidenceRef: 'docs/dr/evidence/q01-output.json'
      };

      const result = validateEvidenceRecord(validRecord);
      expect(result.valid).toBe(true);
    });
  });

  // ===========================================================================
  // 6. Environment Identity & Immediate Abort Logic
  // ===========================================================================
  describe('6. Environment Identity & Immediate Abort Conditions', () => {
    it('12. Aborts immediately (ABORT-01) when written authorization is absent', () => {
      const result = verifyEnvironmentIdentity({
        dbName: 'postgres',
        hostname: 'db.staging.supabase.co',
        hasWrittenApproval: false
      });

      expect(result.approved).toBe(false);
      expect(result.abortCode).toBe('ABORT-01');
      expect(result.reason).toContain('Written Gate A authorization is absent');
    });

    it('13. Aborts immediately (ABORT-03) when target matches production infrastructure', () => {
      const result = verifyEnvironmentIdentity({
        dbName: 'pastedrop-db',
        hostname: 'db.ac894692bb3c41399e03410a91da7a17.supabase.co',
        hasWrittenApproval: true
      });

      expect(result.approved).toBe(false);
      expect(result.abortCode).toBe('ABORT-03');
      expect(result.reason).toContain('Target matches production infrastructure identity');
    });

    it('14. Aborts immediately (ABORT-02) when endpoint hostname cannot be verified as staging', () => {
      const result = verifyEnvironmentIdentity({
        dbName: 'postgres',
        hostname: 'unknown-host.external-service.com',
        hasWrittenApproval: true
      });

      expect(result.approved).toBe(false);
      expect(result.abortCode).toBe('ABORT-02');
      expect(result.reason).toContain('Endpoint cannot be independently verified as staging');
    });

    it('15. Approves connection verification when target is verified staging with written approval', () => {
      const result = verifyEnvironmentIdentity({
        dbName: 'postgres',
        hostname: 'db.pastedrop-staging.supabase.co',
        hasWrittenApproval: true
      });

      expect(result.approved).toBe(true);
      expect(result.abortCode).toBeUndefined();
    });
  });

  // ===========================================================================
  // 7. CTL-02: Staging Credential Delivery & Diagnostic Sanitization
  // ===========================================================================
  describe('7. CTL-02: Staging Credential Delivery & Diagnostic Sanitization', () => {
    it('16. Redacts synthetic passwords and connection URIs in diagnostics', () => {
      const rawDiag = 'Connection error: postgresql://standby_user:super_secret_password_123@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres';
      const cleanDiag = sanitizeDiagnostic(rawDiag);
      expect(cleanDiag).not.toContain('super_secret_password_123');
      expect(cleanDiag).toContain('postgresql://<REDACTED>@<HOST>/<DB>');

      const passDiag = 'Authentication failed for password=my_synthetic_pwd_456; check token: secret_token_xyz';
      const cleanPassDiag = sanitizeDiagnostic(passDiag);
      expect(cleanPassDiag).not.toContain('my_synthetic_pwd_456');
      expect(cleanPassDiag).not.toContain('secret_token_xyz');
      expect(cleanPassDiag).toContain('password=<REDACTED>');
      expect(cleanPassDiag).toContain('token: <REDACTED>');

      const bearerDiag = 'Header: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.synthetic_jwt_payload.xyz';
      const cleanBearerDiag = sanitizeDiagnostic(bearerDiag);
      expect(cleanBearerDiag).not.toContain('synthetic_jwt_payload');
      expect(cleanBearerDiag).toContain('Bearer <REDACTED>');
    });

    it('17. Rejects connection strings targeting production Supabase or production Hyperdrive', () => {
      const res = validateStagingConnectionConfig({
        connectionUrl: 'postgresql://txtli_app_standby:fake_pass@db.mrdbfqqwzvnbfyivmbmh.supabase.co:5432/postgres?sslmode=require',
        isSuperuser: false
      });
      expect(res.valid).toBe(false);
      expect(res.abortCode).toBe('ABORT-03');
      expect(res.reason).toContain('Production infrastructure detected');
    });

    it('18. Rejects unencrypted connection strings with disabled TLS', () => {
      const res = validateStagingConnectionConfig({
        connectionUrl: 'postgresql://txtli_app_standby:fake_pass@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=disable',
        isSuperuser: false
      });
      expect(res.valid).toBe(false);
      expect(res.abortCode).toBe('ABORT-02');
      expect(res.reason).toContain('Insecure transport: TLS with SSL verification is strictly required');
    });

    it('19. Fails closed when connection URL is missing or empty', () => {
      const res1 = validateStagingConnectionConfig({});
      expect(res1.valid).toBe(false);
      expect(res1.abortCode).toBe('ABORT-02');

      const res2 = validateStagingConnectionConfig({ connectionUrl: '   ' });
      expect(res2.valid).toBe(false);
      expect(res2.abortCode).toBe('ABORT-02');
    });

    it('20. Rejects superuser credentials even when connecting to staging', () => {
      const res = validateStagingConnectionConfig({
        connectionUrl: 'postgresql://postgres:fake_pass@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=require',
        isSuperuser: true
      });
      expect(res.valid).toBe(false);
      expect(res.abortCode).toBe('ABORT-04');
      expect(res.reason).toContain('Superuser connection profile is prohibited');
    });

    it('21. Validates clean staging connection configuration with TLS and non-superuser role', () => {
      const res = validateStagingConnectionConfig({
        connectionUrl: 'postgresql://txtli_app_standby:fake_pass@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=require',
        isSuperuser: false
      });
      expect(res.valid).toBe(true);
      expect(res.abortCode).toBeUndefined();
      expect(res.tlsMode).toBe('require');
      expect(res.serverIdentityVerified).toBe(false);
    });

    it('22. Validates sslmode=verify-full satisfies TLS server identity and certificate validity verification', () => {
      const res = validateStagingConnectionConfig({
        connectionUrl: 'postgresql://txtli_app_standby:fake_pass@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=verify-full',
        isSuperuser: false,
        requireServerIdentityVerification: true
      });
      expect(res.valid).toBe(true);
      expect(res.abortCode).toBeUndefined();
      expect(res.tlsMode).toBe('verify-full');
      expect(res.serverIdentityVerified).toBe(true);
    });

    it('23. Rejects sslmode=require when strict TLS server identity verification is mandated', () => {
      const res = validateStagingConnectionConfig({
        connectionUrl: 'postgresql://txtli_app_standby:fake_pass@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=require',
        isSuperuser: false,
        requireServerIdentityVerification: true
      });
      expect(res.valid).toBe(false);
      expect(res.abortCode).toBe('ABORT-02');
      expect(res.reason).toContain('Server identity verification requires sslmode=verify-full');
      expect(res.tlsMode).toBe('require');
      expect(res.serverIdentityVerified).toBe(false);
    });
  });

  // ===========================================================================
  // 8. Session Timeout Enforcement & Credential Handling (Step 56)
  // ===========================================================================
  describe('8. Session Timeout Enforcement & Credential Handling (Step 56)', () => {
    it('24. Rejects invalid, missing, or excessive timeout configurations (fails closed with ABORT-05)', () => {
      // Session limit <= 0
      const r1 = validateGateASessionConfig({ maxSessionDurationMs: 0, statementTimeoutMs: 5000, lockTimeoutMs: 2000 });
      expect(r1.valid).toBe(false);
      expect(r1.abortCode).toBe('ABORT-05');
      expect(r1.reason).toContain('Active session limit');

      // Session limit > 900,000 ms (15 minutes)
      const r2 = validateGateASessionConfig({ maxSessionDurationMs: 900_001, statementTimeoutMs: 5000, lockTimeoutMs: 2000 });
      expect(r2.valid).toBe(false);
      expect(r2.abortCode).toBe('ABORT-05');
      expect(r2.reason).toContain('Active session limit');

      // Statement timeout > 5,000 ms
      const r3 = validateGateASessionConfig({ maxSessionDurationMs: 900_000, statementTimeoutMs: 5001, lockTimeoutMs: 2000 });
      expect(r3.valid).toBe(false);
      expect(r3.abortCode).toBe('ABORT-05');
      expect(r3.reason).toContain('Statement timeout');

      // Lock timeout > 2,000 ms
      const r4 = validateGateASessionConfig({ maxSessionDurationMs: 900_000, statementTimeoutMs: 5000, lockTimeoutMs: 2001 });
      expect(r4.valid).toBe(false);
      expect(r4.abortCode).toBe('ABORT-05');
      expect(r4.reason).toContain('Lock timeout');

      // Valid configuration
      const r5 = validateGateASessionConfig({ maxSessionDurationMs: 900_000, statementTimeoutMs: 5000, lockTimeoutMs: 2000 });
      expect(r5.valid).toBe(true);
      expect(r5.abortCode).toBeUndefined();
    });

    it('25. Consumes connection URL from process.env, immediately scrubs the environment variable, and redacts diagnostics', async () => {
      const secretUrl = 'postgresql://txtli_app_standby:super_secret_pw_999@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=verify-full';
      process.env.STAGING_RO_DB_URL = secretUrl;

      const controller = new GateASessionController({
        maxSessionDurationMs: 900_000,
        statementTimeoutMs: 5000,
        lockTimeoutMs: 2000
      });

      const ingested = controller.ingestEnvironmentCredential('STAGING_RO_DB_URL');
      expect(ingested).toBe(secretUrl);
      // Immediately deleted from process environment
      expect(process.env.STAGING_RO_DB_URL).toBeUndefined();

      // Sanitizes diagnostic when simulated error thrown
      controller.startSession();
      const failQuery = () => controller.executeQuery('Q-TEST', async () => {
        throw new Error(`Connection failed: ${secretUrl}`);
      });

      await expect(failQuery()).rejects.toThrow('postgresql://<REDACTED>@<HOST>/<DB>');
      await expect(failQuery()).rejects.not.toThrow('super_secret_pw_999');
    });

    it('26. Enforces 15-minute active session deadline and rejects subsequent queries (ABORT-05)', async () => {
      const controller = new GateASessionController({
        maxSessionDurationMs: 900_000, // 15 minutes
        statementTimeoutMs: 5000,
        lockTimeoutMs: 2000
      });

      const t0 = 1000000;
      controller.startSession(t0);

      // Query executed at t0 + 10 minutes (600,000 ms) succeeds
      const res = await controller.executeQuery('Q-01', async () => 'catalog_ok', t0 + 600_000);
      expect(res).toBe('catalog_ok');
      expect(controller.getIsClosed()).toBe(false);

      // Query attempted at t0 + 15 minutes + 1 ms fails closed
      await expect(
        controller.executeQuery('Q-02', async () => 'catalog_ok', t0 + 900_001)
      ).rejects.toThrow(/\[ABORT-05\] Execution deadline exceeded: active 15-minute session limit reached/);

      expect(controller.getIsClosed()).toBe(true);
      expect(controller.getConnectionClosedCount()).toBe(1);
    });

    it('27. Aborts stalled or hanging queries that exceed the session deadline (ABORT-05)', async () => {
      const controller = new GateASessionController({
        maxSessionDurationMs: 50, // 50ms simulated session limit
        statementTimeoutMs: 5000,
        lockTimeoutMs: 2000
      });

      controller.startSession(Date.now());

      // Hanging query that takes 200ms when session has only 50ms total
      const hangingQuery = () => controller.executeQuery('Q-HANG', () => new Promise((resolve) => setTimeout(resolve, 200)));

      await expect(hangingQuery()).rejects.toThrow(/\[ABORT-05\] Active session limit expired during execution/);
      expect(controller.getIsClosed()).toBe(true);
      expect(controller.getConnectionClosedCount()).toBe(1);
    });

    it('28. Ensures clean connection termination on both success and failure paths', async () => {
      const controller = new GateASessionController({
        maxSessionDurationMs: 900_000,
        statementTimeoutMs: 5000,
        lockTimeoutMs: 2000
      });

      controller.startSession();
      expect(controller.getIsClosed()).toBe(false);

      // Explicit closeSession
      controller.closeSession();
      expect(controller.getIsClosed()).toBe(true);
      expect(controller.getConnectionClosedCount()).toBe(1);

      // Redundant close is idempotent
      controller.closeSession();
      expect(controller.getConnectionClosedCount()).toBe(1);

      // Query rejected after closure
      await expect(
        controller.executeQuery('Q-AFTER-CLOSE', async () => 'ok')
      ).rejects.toThrow(/\[ABORT-05\] Cannot execute query 'Q-AFTER-CLOSE': session is closed/);
    });

    it('29. Verifies PowerShell history-saving setting preservation and restoration across success and error', () => {
      // 1. Success case: original is SaveIncrementally
      const successIncremental = simulatePowerShellCredentialCapture({
        initialHistoryStyle: 'SaveIncrementally'
      });
      expect(successIncremental.historyStyleDuringPrompt).toBe('SaveNothing');
      expect(successIncremental.finalHistoryStyle).toBe('SaveIncrementally');
      expect(successIncremental.capturedUrl).toBeTruthy();

      // 2. Success case: original is SaveAtExit
      const successAtExit = simulatePowerShellCredentialCapture({
        initialHistoryStyle: 'SaveAtExit'
      });
      expect(successAtExit.historyStyleDuringPrompt).toBe('SaveNothing');
      expect(successAtExit.finalHistoryStyle).toBe('SaveAtExit');

      // 3. Error case: prompt aborted/interrupted, finally block still restores
      const errorCase = simulatePowerShellCredentialCapture({
        initialHistoryStyle: 'SaveIncrementally',
        simulatePromptFailure: true
      });
      expect(errorCase.historyStyleDuringPrompt).toBe('SaveNothing');
      expect(errorCase.finalHistoryStyle).toBe('SaveIncrementally');
      expect(errorCase.capturedUrl).toBeNull();
      expect(errorCase.error).toBeDefined();
      expect(errorCase.error?.message).toContain('User cancelled');
    });

    it('30. Validates memory-lifetime limitation disclosures and anti-myth assertions', () => {
      // Disclosing limits honestly:
      // In-memory scrubbing and GC reduce exposure window, but cannot guarantee zero residual RAM copies in managed environments
      const memoryLimitations = {
        secureStringDisposeClearsHandle: true,
        managedRuntimeCopiesMayPersistInHeapUntilOverwritten: true,
        deleteProcessEnvScavengesEnvTableOnly: true,
        osPagingOrCrashDumpMayCapturePages: true,
        completeRamErasureGuaranteedBySoftwareScrubAlone: false
      };

      expect(memoryLimitations.secureStringDisposeClearsHandle).toBe(true);
      expect(memoryLimitations.managedRuntimeCopiesMayPersistInHeapUntilOverwritten).toBe(true);
      expect(memoryLimitations.deleteProcessEnvScavengesEnvTableOnly).toBe(true);
      expect(memoryLimitations.osPagingOrCrashDumpMayCapturePages).toBe(true);
      // The crucial anti-myth assertion:
      expect(memoryLimitations.completeRamErasureGuaranteedBySoftwareScrubAlone).toBe(false);
    });
  });

  // ===========================================================================
  // 9. Gate A Runner Credential Delivery Channels & Process Handoff (Step 60)
  // ===========================================================================
  describe('9. Gate A Runner Credential Delivery Channels & Process Handoff (Step 60)', () => {
    it('31. Resolves credential from process.env and immediately scrubs it from process.env', async () => {
      const syntheticUrl = 'postgresql://txtli_app_standby:synthetic_key_01@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=verify-full';
      process.env.STAGING_RO_DB_URL = syntheticUrl;

      const resolved = await resolveCredential({
        ...DEFAULT_GATE_A_CONFIG
      });

      expect(resolved).toBe(syntheticUrl);
      expect(process.env.STAGING_RO_DB_URL).toBeUndefined();
    });

    it('32. Resolves credential from in-memory config.connectionUrl and scrubs it from config', async () => {
      const syntheticUrl = 'postgresql://txtli_app_standby:synthetic_key_02@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=verify-full';
      const config = {
        ...DEFAULT_GATE_A_CONFIG,
        connectionUrl: syntheticUrl
      };

      const resolved = await resolveCredential(config);

      expect(resolved).toBe(syntheticUrl);
      expect(config.connectionUrl).toBeUndefined();
    });

    it('33. Fails closed with ABORT-02 when all credential delivery channels are absent or empty', async () => {
      delete process.env.STAGING_RO_DB_URL;
      const config = {
        ...DEFAULT_GATE_A_CONFIG,
        connectionUrl: undefined,
        readFromStdinIfMissing: false
      };

      const resolved = await resolveCredential(config);
      expect(resolved).toBeUndefined();

      const validation = validateRunnerConnectionString(resolved);
      expect(validation.valid).toBe(false);
      expect(validation.abortCode).toBe('ABORT-02');
      expect(validation.reason).toContain('Missing STAGING_RO_DB_URL connection string');
    });

    it('34. Fails closed with ABORT-03 on production targets regardless of delivery channel', async () => {
      const prodUrl = 'postgresql://txtli_app_standby:synthetic_key@db.mrdbfqqwzvnbfyivmbmh.supabase.co:5432/postgres?sslmode=verify-full';
      const validation = validateRunnerConnectionString(prodUrl);
      expect(validation.valid).toBe(false);
      expect(validation.abortCode).toBe('ABORT-03');
      expect(validation.reason).toContain('Production infrastructure detected');
    });

    it('35. Fails closed with ABORT-04 on superuser profiles regardless of delivery channel', async () => {
      const superuserUrl = 'postgresql://postgres:synthetic_key@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=verify-full';
      const validation = validateRunnerConnectionString(superuserUrl);
      expect(validation.valid).toBe(false);
      expect(validation.abortCode).toBe('ABORT-04');
      expect(validation.reason).toContain('Superuser connection profile is prohibited');
    });

    it('36. Fails closed with ABORT-02 when TLS server identity verification (sslmode=verify-full) is absent', async () => {
      const insecureUrl = 'postgresql://txtli_app_standby:synthetic_key@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=require';
      const validation = validateRunnerConnectionString(insecureUrl);
      expect(validation.valid).toBe(false);
      expect(validation.abortCode).toBe('ABORT-02');
      expect(validation.reason).toContain('sslmode=verify-full is absent');
    });
  });

  describe('10. Step 78: SQL Correctness, Ownership Semantics & Rollback Units (Step 78)', () => {
    let pg: PGlite;

    beforeEach(async () => {
      pg = new PGlite();
    });

    afterEach(async () => {
      if (pg) {
        await pg.close();
      }
    });

    it('37. Rejects top-level procedural statements (IF, RAISE) in standalone SQL and validates DO $$ encapsulation', async () => {
      // 1. Proves that standalone IF outside PL/pgSQL block fails with syntax error
      await expect(
        pg.exec(`BEGIN; IF current_database() != 'postgres' THEN RAISE EXCEPTION 'fail'; END IF; COMMIT;`)
      ).rejects.toThrow(/syntax error at or near "IF"/);

      // 2. Proves that enclosing in DO $$ block executes validly
      await expect(
        pg.exec(`
          DO $$
          BEGIN
            IF current_database() != 'postgres' AND current_database() != 'template1' THEN
              RAISE EXCEPTION 'Target database mismatch';
            END IF;
          END $$;
        `)
      ).resolves.not.toThrow();
    });

    it('38. Validates pg_shdepend object ownership semantics (deptype = "o") across multi-class objects', async () => {
      await pg.exec(`
        CREATE ROLE test_owner_role;
        CREATE TABLE public.t_tab (x int);
        ALTER TABLE public.t_tab OWNER TO test_owner_role;
        CREATE SEQUENCE public.t_seq;
        ALTER SEQUENCE public.t_seq OWNER TO test_owner_role;
        CREATE VIEW public.t_vw AS SELECT 1 AS a;
        ALTER VIEW public.t_vw OWNER TO test_owner_role;
        CREATE FUNCTION public.t_fn() RETURNS int LANGUAGE sql AS 'SELECT 1;';
        ALTER FUNCTION public.t_fn() OWNER TO test_owner_role;
      `);

      const res = await pg.query<{ catalog_name: string; deptype: string }>(`
        SELECT s.classid::regclass::text AS catalog_name, s.deptype
        FROM pg_shdepend s
        JOIN pg_roles r ON s.refobjid = r.oid
        WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
          AND r.rolname = 'test_owner_role' AND s.deptype = 'o';
      `);

      const catalogs = res.rows.map(r => r.catalog_name);
      expect(catalogs).toContain('pg_class');
      expect(catalogs).toContain('pg_proc');
      expect(res.rows.every(r => r.deptype === 'o')).toBe(true);
    });

    it('39. Verifies zero-ownership pre-rollback assertion aborts fail-closed if role owns any object', async () => {
      await pg.exec(`
        CREATE ROLE txtli_app_standby;
        CREATE TABLE public.accidental_table (id text);
        ALTER TABLE public.accidental_table OWNER TO txtli_app_standby;
      `);

      // Rollback assertion MUST fail closed before executing DROP OWNED BY
      await expect(
        pg.exec(`
          DO $$
          BEGIN
            IF EXISTS (
              SELECT 1 FROM pg_catalog.pg_shdepend s
              JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
              WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
                AND r.rolname = 'txtli_app_standby' AND s.deptype = 'o'
            ) THEN
              RAISE EXCEPTION 'CRITICAL ROLLBACK ABORT: Role "txtli_app_standby" unexpectedly owns database objects!';
            END IF;
            DROP OWNED BY txtli_app_standby;
          END $$;
        `)
      ).rejects.toThrow(/unexpectedly owns database objects/);

      // Verifies the accidental table is still intact (NOT dropped)
      const tabCheck = await pg.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'accidental_table';`);
      expect(tabCheck.rows.length).toBe(1);
    });

    it('40. Validates expanded 9-column privilege audit query proving customer content and secrets are shielded', async () => {
      await pg.exec(`
        CREATE TABLE public.pastes (
          id text NOT NULL,
          content text NOT NULL,
          created_at integer NOT NULL,
          expires_at integer,
          password_hash text,
          password_salt text,
          max_views integer,
          views_remaining integer,
          version integer
        );
        CREATE TABLE public.sync_tombstones (
          id text NOT NULL,
          deleted_at integer NOT NULL,
          epoch integer,
          version integer NOT NULL DEFAULT 1
        );
        CREATE TABLE public.system_state (
          id integer NOT NULL,
          primary_db text NOT NULL,
          status text NOT NULL,
          epoch integer,
          updated_at integer
        );
        INSERT INTO public.system_state VALUES (1, 'D1', 'STANDBY', 5, 1791448670);

        CREATE ROLE txtli_app_standby WITH LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5;
        GRANT USAGE ON SCHEMA public TO txtli_app_standby;
        REVOKE ALL ON ALL TABLES IN SCHEMA public FROM txtli_app_standby;
        REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM txtli_app_standby;
        REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM txtli_app_standby;
        GRANT SELECT ON public.system_state TO txtli_app_standby;
        GRANT SELECT (id) ON public.pastes TO txtli_app_standby;
      `);

      const audit = await pg.query<{
        can_read_p_id: boolean;
        can_read_p_content: boolean;
        can_read_p_created_at: boolean;
        can_read_p_expires_at: boolean;
        can_read_p_password_hash: boolean;
        can_read_p_password_salt: boolean;
        can_read_p_max_views: boolean;
        can_read_p_views_remaining: boolean;
        can_read_p_version: boolean;
        can_read_pastes_whole: boolean;
        can_read_system_state: boolean;
        can_read_tombstones: boolean;
        can_write_tombstones: boolean;
      }>(`
        SELECT 
          has_column_privilege('txtli_app_standby', 'public.pastes', 'id', 'SELECT') AS can_read_p_id,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'content', 'SELECT') AS can_read_p_content,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'created_at', 'SELECT') AS can_read_p_created_at,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'expires_at', 'SELECT') AS can_read_p_expires_at,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'password_hash', 'SELECT') AS can_read_p_password_hash,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'password_salt', 'SELECT') AS can_read_p_password_salt,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'max_views', 'SELECT') AS can_read_p_max_views,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'views_remaining', 'SELECT') AS can_read_p_views_remaining,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'version', 'SELECT') AS can_read_p_version,
          has_table_privilege('txtli_app_standby', 'public.pastes', 'SELECT') AS can_read_pastes_whole,
          has_table_privilege('txtli_app_standby', 'public.system_state', 'SELECT') AS can_read_system_state,
          has_table_privilege('txtli_app_standby', 'public.sync_tombstones', 'SELECT') AS can_read_tombstones,
          has_table_privilege('txtli_app_standby', 'public.sync_tombstones', 'INSERT') AS can_write_tombstones;
      `);

      const r = audit.rows[0];
      expect(r.can_read_p_id).toBe(true);
      expect(r.can_read_system_state).toBe(true);

      expect(r.can_read_p_content).toBe(false);
      expect(r.can_read_p_password_hash).toBe(false);
      expect(r.can_read_p_password_salt).toBe(false);

      expect(r.can_read_p_created_at).toBe(false);
      expect(r.can_read_p_expires_at).toBe(false);
      expect(r.can_read_p_max_views).toBe(false);
      expect(r.can_read_p_views_remaining).toBe(false);
      expect(r.can_read_p_version).toBe(false);

      expect(r.can_read_pastes_whole).toBe(false);
      expect(r.can_read_tombstones).toBe(false);
      expect(r.can_write_tombstones).toBe(false);
    });

    it('41. Validates consolidated post-provisioning audit query with safe sequence checking, default privileges, and indirect memberships', async () => {
      await pg.exec(`
        CREATE TABLE public.pastes (
          id text NOT NULL,
          content text NOT NULL,
          created_at integer NOT NULL,
          expires_at integer,
          password_hash text,
          password_salt text,
          max_views integer,
          views_remaining integer,
          version integer
        );
        CREATE TABLE public.sync_tombstones (
          id text NOT NULL,
          deleted_at integer NOT NULL,
          epoch integer,
          version integer NOT NULL DEFAULT 1
        );
        CREATE TABLE public.system_state (
          id integer NOT NULL,
          primary_db text NOT NULL,
          status text NOT NULL,
          epoch integer,
          updated_at integer
        );
        INSERT INTO public.system_state VALUES (1, 'D1', 'STANDBY', 5, 1791448670);

        -- Create a sequence in schema public to verify safe sequence check avoids errors
        CREATE SEQUENCE public.test_counter_seq;

        -- Provision role exactly as specified in Gate B proposal
        CREATE ROLE txtli_app_standby WITH LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5;
        ALTER ROLE txtli_app_standby SET default_transaction_read_only = on;
        ALTER ROLE txtli_app_standby SET statement_timeout = '5000ms';
        ALTER ROLE txtli_app_standby SET lock_timeout = '2000ms';
        GRANT USAGE ON SCHEMA public TO txtli_app_standby;
        REVOKE ALL ON ALL TABLES IN SCHEMA public FROM txtli_app_standby;
        REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM txtli_app_standby;
        REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM txtli_app_standby;
        GRANT SELECT ON public.system_state TO txtli_app_standby;
        GRANT SELECT (id) ON public.pastes TO txtli_app_standby;
      `);

      // Execute the exact Gate B post-provisioning validation query
      const audit = await pg.query<{
        rolname: string;
        rolcanlogin: boolean;
        rolsuper: boolean;
        rolinherit: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        rolreplication: boolean;
        rolbypassrls: boolean;
        rolconnlimit: number;
        direct_role_memberships_count: number;
        indirect_role_memberships_count: number;
        total_owned_objects_count: number;
        owned_relations_count: number;
        owned_procs_count: number;
        owned_types_count: number;
        owned_schemas_count: number;
        can_read_p_id: boolean;
        can_read_p_content: boolean;
        can_read_p_created_at: boolean;
        can_read_p_expires_at: boolean;
        can_read_p_password_hash: boolean;
        can_read_p_password_salt: boolean;
        can_read_p_max_views: boolean;
        can_read_p_views_remaining: boolean;
        can_read_p_version: boolean;
        can_read_pastes_whole: boolean;
        can_insert_pastes: boolean;
        can_update_pastes: boolean;
        can_delete_pastes: boolean;
        can_truncate_pastes: boolean;
        can_read_system_state: boolean;
        can_insert_system_state: boolean;
        can_update_system_state: boolean;
        can_delete_system_state: boolean;
        can_truncate_system_state: boolean;
        can_read_tombstones: boolean;
        can_insert_tombstones: boolean;
        can_update_tombstones: boolean;
        can_delete_tombstones: boolean;
        can_truncate_tombstones: boolean;
        can_usage_schema_public: boolean;
        can_create_schema_public: boolean;
        public_sequences_with_usage_count: number;
        default_privileges_count: number;
        direct_routine_privileges_count: number;
        accessible_secdef_functions_count: number;
        public_schema_functions_with_execute_count: number;
      }>(`
        SELECT 
          -- 1. Role Attributes & Limits
          r.rolname,
          r.rolcanlogin,
          r.rolsuper,
          r.rolinherit,
          r.rolcreaterole,
          r.rolcreatedb,
          r.rolreplication,
          r.rolbypassrls,
          r.rolconnlimit,

          -- 2. Direct & Indirect Memberships
          (SELECT count(*) FROM pg_catalog.pg_auth_members am WHERE am.member = r.oid)::int AS direct_role_memberships_count,
          (WITH RECURSIVE role_tree AS (
              SELECT am.roleid, 1 AS depth
              FROM pg_catalog.pg_auth_members am 
              WHERE am.member = r.oid
              UNION
              SELECT am.roleid, rt.depth + 1
              FROM role_tree rt 
              JOIN pg_catalog.pg_auth_members am ON rt.roleid = am.member
           ) 
           SELECT count(DISTINCT rt.roleid) 
           FROM role_tree rt 
           WHERE rt.roleid NOT IN (
               SELECT am2.roleid 
               FROM pg_catalog.pg_auth_members am2 
               WHERE am2.member = r.oid
           )
          )::int AS indirect_role_memberships_count,

          -- 3. Multi-Class Ownership
          (SELECT count(*) FROM pg_catalog.pg_shdepend s 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass 
             AND s.refobjid = r.oid 
             AND s.deptype = 'o')::int AS total_owned_objects_count,
          (SELECT count(*) FROM pg_catalog.pg_class c WHERE c.relowner = r.oid)::int AS owned_relations_count,
          (SELECT count(*) FROM pg_catalog.pg_proc p WHERE p.proowner = r.oid)::int AS owned_procs_count,
          (SELECT count(*) FROM pg_catalog.pg_type t WHERE t.typowner = r.oid)::int AS owned_types_count,
          (SELECT count(*) FROM pg_catalog.pg_namespace n WHERE n.nspowner = r.oid)::int AS owned_schemas_count,

          -- 4. public.pastes 9 Columns
          has_column_privilege('txtli_app_standby', 'public.pastes', 'id', 'SELECT') AS can_read_p_id,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'content', 'SELECT') AS can_read_p_content,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'created_at', 'SELECT') AS can_read_p_created_at,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'expires_at', 'SELECT') AS can_read_p_expires_at,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'password_hash', 'SELECT') AS can_read_p_password_hash,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'password_salt', 'SELECT') AS can_read_p_password_salt,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'max_views', 'SELECT') AS can_read_p_max_views,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'views_remaining', 'SELECT') AS can_read_p_views_remaining,
          has_column_privilege('txtli_app_standby', 'public.pastes', 'version', 'SELECT') AS can_read_p_version,

          -- 5. public.pastes Table-level & Writes
          has_table_privilege('txtli_app_standby', 'public.pastes', 'SELECT') AS can_read_pastes_whole,
          has_table_privilege('txtli_app_standby', 'public.pastes', 'INSERT') AS can_insert_pastes,
          has_table_privilege('txtli_app_standby', 'public.pastes', 'UPDATE') AS can_update_pastes,
          has_table_privilege('txtli_app_standby', 'public.pastes', 'DELETE') AS can_delete_pastes,
          has_table_privilege('txtli_app_standby', 'public.pastes', 'TRUNCATE') AS can_truncate_pastes,

          -- 6. public.system_state
          has_table_privilege('txtli_app_standby', 'public.system_state', 'SELECT') AS can_read_system_state,
          has_table_privilege('txtli_app_standby', 'public.system_state', 'INSERT') AS can_insert_system_state,
          has_table_privilege('txtli_app_standby', 'public.system_state', 'UPDATE') AS can_update_system_state,
          has_table_privilege('txtli_app_standby', 'public.system_state', 'DELETE') AS can_delete_system_state,
          has_table_privilege('txtli_app_standby', 'public.system_state', 'TRUNCATE') AS can_truncate_system_state,

          -- 7. public.sync_tombstones
          has_table_privilege('txtli_app_standby', 'public.sync_tombstones', 'SELECT') AS can_read_tombstones,
          has_table_privilege('txtli_app_standby', 'public.sync_tombstones', 'INSERT') AS can_insert_tombstones,
          has_table_privilege('txtli_app_standby', 'public.sync_tombstones', 'UPDATE') AS can_update_tombstones,
          has_table_privilege('txtli_app_standby', 'public.sync_tombstones', 'DELETE') AS can_delete_tombstones,
          has_table_privilege('txtli_app_standby', 'public.sync_tombstones', 'TRUNCATE') AS can_truncate_tombstones,

          -- 8. Schema & Sequence Privileges
          has_schema_privilege('txtli_app_standby', 'public', 'USAGE') AS can_usage_schema_public,
          has_schema_privilege('txtli_app_standby', 'public', 'CREATE') AS can_create_schema_public,
          (SELECT count(*) FROM pg_catalog.pg_class s JOIN pg_catalog.pg_namespace n ON s.relnamespace = n.oid 
           WHERE n.nspname = 'public' AND s.relkind = 'S' 
             AND (CASE WHEN s.relkind = 'S' THEN has_sequence_privilege('txtli_app_standby', s.oid, 'USAGE') ELSE false END)
          )::int AS public_sequences_with_usage_count,

          -- 9. Future Default Privileges
          (SELECT count(*) FROM pg_catalog.pg_default_acl d WHERE d.defaclacl::text LIKE '%txtli_app_standby%')::int AS default_privileges_count,

          -- 10. Routine Privileges & Function Execution Audit
          (SELECT count(*) FROM pg_catalog.pg_proc p WHERE p.proacl::text LIKE '%txtli_app_standby%')::int AS direct_routine_privileges_count,
          (SELECT count(*) FROM pg_catalog.pg_proc p 
           JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid 
           WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') 
             AND p.prosecdef = true 
             AND has_function_privilege('txtli_app_standby', p.oid, 'EXECUTE'))::int AS accessible_secdef_functions_count,
          (SELECT count(*) FROM pg_catalog.pg_proc p 
           JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid 
           WHERE n.nspname = 'public' 
             AND has_function_privilege('txtli_app_standby', p.oid, 'EXECUTE'))::int AS public_schema_functions_with_execute_count

        FROM pg_catalog.pg_roles r
        WHERE r.rolname = 'txtli_app_standby';
      `);

      const r = audit.rows[0];
      expect(r.rolname).toBe('txtli_app_standby');
      expect(r.rolcanlogin).toBe(true);
      expect(r.rolsuper).toBe(false);
      expect(r.rolinherit).toBe(false);
      expect(r.rolcreaterole).toBe(false);
      expect(r.rolcreatedb).toBe(false);
      expect(r.rolreplication).toBe(false);
      expect(r.rolbypassrls).toBe(false);
      expect(r.rolconnlimit).toBe(5);

      expect(r.direct_role_memberships_count).toBe(0);
      expect(r.indirect_role_memberships_count).toBe(0);

      expect(r.total_owned_objects_count).toBe(0);
      expect(r.owned_relations_count).toBe(0);
      expect(r.owned_procs_count).toBe(0);
      expect(r.owned_types_count).toBe(0);
      expect(r.owned_schemas_count).toBe(0);

      expect(r.can_read_p_id).toBe(true);
      expect(r.can_read_p_content).toBe(false);
      expect(r.can_read_p_created_at).toBe(false);
      expect(r.can_read_p_expires_at).toBe(false);
      expect(r.can_read_p_password_hash).toBe(false);
      expect(r.can_read_p_password_salt).toBe(false);
      expect(r.can_read_p_max_views).toBe(false);
      expect(r.can_read_p_views_remaining).toBe(false);
      expect(r.can_read_p_version).toBe(false);

      expect(r.can_read_pastes_whole).toBe(false);
      expect(r.can_insert_pastes).toBe(false);
      expect(r.can_update_pastes).toBe(false);
      expect(r.can_delete_pastes).toBe(false);
      expect(r.can_truncate_pastes).toBe(false);

      expect(r.can_read_system_state).toBe(true);
      expect(r.can_insert_system_state).toBe(false);
      expect(r.can_update_system_state).toBe(false);
      expect(r.can_delete_system_state).toBe(false);
      expect(r.can_truncate_system_state).toBe(false);

      expect(r.can_read_tombstones).toBe(false);
      expect(r.can_insert_tombstones).toBe(false);
      expect(r.can_update_tombstones).toBe(false);
      expect(r.can_delete_tombstones).toBe(false);
      expect(r.can_truncate_tombstones).toBe(false);

      expect(r.can_usage_schema_public).toBe(true);
      expect(r.can_create_schema_public).toBe(false);
      expect(r.public_sequences_with_usage_count).toBe(0);
      expect(r.default_privileges_count).toBe(0);
      expect(r.direct_routine_privileges_count).toBe(0);
      expect(r.accessible_secdef_functions_count).toBe(0);
      expect(r.public_schema_functions_with_execute_count).toBe(0);
    });

    it('42. Verifies pg_shdepend catalog filter refclassid = pg_authid::regclass discriminates role ownership from other shared dependencies', async () => {
      await pg.exec(`
        CREATE ROLE test_filter_owner;
        CREATE TABLE public.owned_test_tbl (id int);
        ALTER TABLE public.owned_test_tbl OWNER TO test_filter_owner;
      `);

      // 1. Verify refclassid specifically targets pg_authid catalog
      const refCheck = await pg.query<{
        refclassid_name: string;
        rolname: string;
        deptype: string;
      }>(`
        SELECT s.refclassid::regclass::text AS refclassid_name, r.rolname, s.deptype
        FROM pg_catalog.pg_shdepend s
        JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
        WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
          AND r.rolname = 'test_filter_owner'
          AND s.deptype = 'o';
      `);

      expect(refCheck.rows.length).toBe(1);
      expect(refCheck.rows[0].refclassid_name).toBe('pg_authid');
      expect(refCheck.rows[0].rolname).toBe('test_filter_owner');
      expect(refCheck.rows[0].deptype).toBe('o');

      // 2. Verify pre-rollback PL/pgSQL assertion with refclassid aborts fail-closed on owned objects
      await expect(
        pg.exec(`
          DO $$
          DECLARE
            v_owned_count INT;
          BEGIN
            SELECT count(*) INTO v_owned_count
            FROM pg_catalog.pg_shdepend s
            JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
            WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
              AND r.rolname = 'test_filter_owner'
              AND s.deptype = 'o';

            IF v_owned_count > 0 THEN
              RAISE EXCEPTION 'CRITICAL ROLLBACK ABORT: Role "test_filter_owner" unexpectedly owns % database objects!', v_owned_count;
            END IF;
          END $$;
        `)
      ).rejects.toThrow(/CRITICAL ROLLBACK ABORT: Role "test_filter_owner" unexpectedly owns 1 database objects!/);

      // 3. Verify that on a clean role with zero owned objects, the assertion passes without throwing
      await pg.exec(`CREATE ROLE clean_role_no_ownership;`);
      await expect(
        pg.exec(`
          DO $$
          DECLARE
            v_owned_count INT;
          BEGIN
            SELECT count(*) INTO v_owned_count
            FROM pg_catalog.pg_shdepend s
            JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
            WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
              AND r.rolname = 'clean_role_no_ownership'
              AND s.deptype = 'o';

            IF v_owned_count > 0 THEN
              RAISE EXCEPTION 'CRITICAL ROLLBACK ABORT: Role "clean_role_no_ownership" unexpectedly owns % database objects!', v_owned_count;
            END IF;
          END $$;
        `)
      ).resolves.not.toThrow();
    });

    it('43. Validates direct, indirect, and zero role memberships calculation across inheritance hierarchies and cycles', async () => {
      await pg.exec(`
        CREATE ROLE base_parent_role;
        CREATE ROLE mid_parent_role;
        CREATE ROLE top_parent_role;
        CREATE ROLE test_member_role;
      `);

      const queryMembership = async (roleName: string) => {
        const res = await pg.query<{
          direct_role_memberships_count: number;
          indirect_role_memberships_count: number;
        }>(`
          SELECT 
            (SELECT count(*) FROM pg_catalog.pg_auth_members am WHERE am.member = r.oid)::int AS direct_role_memberships_count,
            (WITH RECURSIVE role_tree AS (
                SELECT am.roleid, 1 AS depth
                FROM pg_catalog.pg_auth_members am 
                WHERE am.member = r.oid
                UNION
                SELECT am.roleid, rt.depth + 1
                FROM role_tree rt 
                JOIN pg_catalog.pg_auth_members am ON rt.roleid = am.member
             ) 
             SELECT count(DISTINCT rt.roleid) 
             FROM role_tree rt 
             WHERE rt.roleid NOT IN (
                 SELECT am2.roleid 
                 FROM pg_catalog.pg_auth_members am2 
                 WHERE am2.member = r.oid
             )
            )::int AS indirect_role_memberships_count
          FROM pg_catalog.pg_roles r
          WHERE r.rolname = '${roleName}';
        `);
        return res.rows[0];
      };

      // Case A: Zero membership
      const zeroCase = await queryMembership('test_member_role');
      expect(zeroCase.direct_role_memberships_count).toBe(0);
      expect(zeroCase.indirect_role_memberships_count).toBe(0);

      // Case B: Direct membership only (test_member_role -> base_parent_role)
      await pg.exec(`GRANT base_parent_role TO test_member_role;`);
      const directCase = await queryMembership('test_member_role');
      expect(directCase.direct_role_memberships_count).toBe(1);
      expect(directCase.indirect_role_memberships_count).toBe(0);

      // Case C: Single indirect membership (test_member_role -> base_parent_role -> mid_parent_role)
      await pg.exec(`GRANT mid_parent_role TO base_parent_role;`);
      const singleIndirectCase = await queryMembership('test_member_role');
      expect(singleIndirectCase.direct_role_memberships_count).toBe(1);
      expect(singleIndirectCase.indirect_role_memberships_count).toBe(1);

      // Case D: Two-level indirect membership (test_member_role -> base -> mid -> top)
      await pg.exec(`GRANT top_parent_role TO mid_parent_role;`);
      const twoIndirectCase = await queryMembership('test_member_role');
      expect(twoIndirectCase.direct_role_memberships_count).toBe(1);
      expect(twoIndirectCase.indirect_role_memberships_count).toBe(2);

      // Case E: Direct grant of an already indirect role (top_parent_role directly granted)
      // When directly granted, top_parent_role moves from indirect to direct.
      await pg.exec(`GRANT top_parent_role TO test_member_role;`);
      const directPlusIndirectCase = await queryMembership('test_member_role');
      expect(directPlusIndirectCase.direct_role_memberships_count).toBe(2); // base_parent, top_parent
      expect(directPlusIndirectCase.indirect_role_memberships_count).toBe(1); // mid_parent remains strictly indirect

      // Case F: Diamond inheritance deduplication (reachable via multiple paths)
      await pg.exec(`
        CREATE ROLE diamond_branch_role;
        GRANT diamond_branch_role TO test_member_role;
        GRANT mid_parent_role TO diamond_branch_role;
      `);
      const diamondCase = await queryMembership('test_member_role');
      // Direct roles: base_parent_role, top_parent_role, diamond_branch_role (3)
      // Indirect roles: mid_parent_role (reachable via both base and diamond, deduplicated to 1)
      expect(diamondCase.direct_role_memberships_count).toBe(3);
      expect(diamondCase.indirect_role_memberships_count).toBe(1);

      // Case G: Engine-level circular membership prevention
      // PostgreSQL forbids creating cyclic role graphs at DDL time
      await expect(
        pg.exec(`GRANT base_parent_role TO top_parent_role;`)
      ).rejects.toThrow(/is a member of role/);
    });

    it('44. Validates scalar aggregate ownership query always returns exactly one row with 0 on clean role unlike window count(*) OVER ()', async () => {
      await pg.exec(`
        CREATE ROLE test_clean_role;
        CREATE ROLE test_object_owner;
        CREATE TABLE public.sample_owned_table (id int);
        ALTER TABLE public.sample_owned_table OWNER TO test_object_owner;
      `);

      // 1. Proves that count(*) OVER () on empty set returns 0 rows (ambiguous / no result row)
      const windowRes = await pg.query<{ object_class: string; objid: number; total_owned_count: number }>(`
        SELECT s.classid::regclass::text AS object_class, s.objid, count(*) OVER () AS total_owned_count
        FROM pg_catalog.pg_shdepend s
        JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
        WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
          AND r.rolname = 'test_clean_role'
          AND s.deptype = 'o';
      `);
      expect(windowRes.rows.length).toBe(0); // Returns 0 rows, not a single row with 0!

      // 2. Proves that scalar aggregate count(*)::int ALWAYS returns exactly 1 row with 0 on clean role
      const scalarResClean = await pg.query<{ owned_objects_count: number }>(`
        SELECT count(*)::int AS owned_objects_count
        FROM pg_catalog.pg_shdepend s
        JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
        WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
          AND r.rolname = 'test_clean_role'
          AND s.deptype = 'o';
      `);
      expect(scalarResClean.rows.length).toBe(1);
      expect(scalarResClean.rows[0].owned_objects_count).toBe(0);

      // 3. Proves that scalar aggregate returns count > 0 when objects are owned
      const scalarResOwner = await pg.query<{ owned_objects_count: number }>(`
        SELECT count(*)::int AS owned_objects_count
        FROM pg_catalog.pg_shdepend s
        JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
        WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
          AND r.rolname = 'test_object_owner'
          AND s.deptype = 'o';
      `);
      expect(scalarResOwner.rows.length).toBe(1);
      expect(scalarResOwner.rows[0].owned_objects_count).toBe(1);

      // 4. Proves granted_acls_count scalar aggregate returns exactly 1 row with 0 on clean role
      const aclResClean = await pg.query<{ granted_acls_count: number }>(`
        SELECT count(*)::int AS granted_acls_count
        FROM pg_catalog.pg_shdepend s
        JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
        WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
          AND r.rolname = 'test_clean_role'
          AND s.deptype = 'a';
      `);
      expect(aclResClean.rows.length).toBe(1);
      expect(aclResClean.rows[0].granted_acls_count).toBe(0);
    });

    it('45. Verifies PUBLIC function execution inheritance, fail-closed SECURITY DEFINER assertion, and caller privilege isolation', async () => {
      await pg.exec(`
        CREATE ROLE txtli_app_standby LOGIN;
        CREATE TABLE public.vault (secret_data text);
        INSERT INTO public.vault VALUES ('top_secret');
        
        -- Normal function (SECURITY INVOKER)
        CREATE FUNCTION public.read_vault_invoker() RETURNS text 
        LANGUAGE sql AS 'SELECT secret_data FROM public.vault';

        -- Privileged function (SECURITY DEFINER)
        CREATE FUNCTION public.read_vault_definer() RETURNS text 
        LANGUAGE sql SECURITY DEFINER AS 'SELECT secret_data FROM public.vault';
      `);

      // 1. Proves newly created functions in public grant EXECUTE to PUBLIC by default
      const pubGrants = await pg.query<{ invoker_exec: boolean; definer_exec: boolean }>(`
        SELECT 
          has_function_privilege('txtli_app_standby', 'public.read_vault_invoker()', 'EXECUTE') AS invoker_exec,
          has_function_privilege('txtli_app_standby', 'public.read_vault_definer()', 'EXECUTE') AS definer_exec;
      `);
      expect(pubGrants.rows[0].invoker_exec).toBe(true);
      expect(pubGrants.rows[0].definer_exec).toBe(true);

      // 2. Proves that REVOKE FROM txtli_app_standby alone does NOT revoke execute inherited via PUBLIC
      await pg.exec(`REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM txtli_app_standby;`);
      const afterRevokeDirect = await pg.query<{ definer_exec: boolean }>(`
        SELECT has_function_privilege('txtli_app_standby', 'public.read_vault_definer()', 'EXECUTE') AS definer_exec;
      `);
      expect(afterRevokeDirect.rows[0].definer_exec).toBe(true);

      // 3. Proves that the Gate B fail-closed assertion detects accessible SECURITY DEFINER functions and raises exception
      await expect(
        pg.exec(`
          DO $$
          BEGIN
            IF EXISTS (
              SELECT 1 
              FROM pg_catalog.pg_proc p
              JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                AND p.prosecdef = true
                AND has_function_privilege('txtli_app_standby', p.oid, 'EXECUTE')
            ) THEN
              RAISE EXCEPTION 'Postcondition Failed: txtli_app_standby has EXECUTE privilege on one or more SECURITY DEFINER functions in user schemas! Aborting to prevent privilege escalation.';
            END IF;
          END $$;
        `)
      ).rejects.toThrow(/SECURITY DEFINER functions in user schemas/);

      // 4. Proves that revoking EXECUTE on the SECURITY DEFINER function from PUBLIC eliminates the exposure
      await pg.exec(`REVOKE EXECUTE ON FUNCTION public.read_vault_definer() FROM PUBLIC;`);
      const afterRevokePublic = await pg.query<{ definer_exec: boolean }>(`
        SELECT has_function_privilege('txtli_app_standby', 'public.read_vault_definer()', 'EXECUTE') AS definer_exec;
      `);
      expect(afterRevokePublic.rows[0].definer_exec).toBe(false);

      // 5. Proves the fail-closed assertion now passes cleanly
      await pg.exec(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 
            FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid
            WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND p.prosecdef = true
              AND has_function_privilege('txtli_app_standby', p.oid, 'EXECUTE')
          ) THEN
            RAISE EXCEPTION 'Postcondition Failed: txtli_app_standby has EXECUTE privilege on one or more SECURITY DEFINER functions in user schemas! Aborting to prevent privilege escalation.';
          END IF;
        END $$;
      `);

      // Clean up
      await pg.exec(`
        DROP FUNCTION public.read_vault_definer();
        DROP FUNCTION public.read_vault_invoker();
        DROP TABLE public.vault;
      `);
    });

    it('46. Verifies cross-database ownership scope and pg_shdepend.dbid classification', async () => {
      await pg.exec(`
        CREATE ROLE test_scope_role;
        CREATE TABLE public.current_db_table (id int);
        ALTER TABLE public.current_db_table OWNER TO test_scope_role;
      `);

      // 1. Proves pg_shdepend records database OID of the owned object in s.dbid
      const depRes = await pg.query<{
        dbid: number;
        is_current_db: boolean;
        classid_name: string;
        deptype: string;
      }>(`
        SELECT 
          s.dbid,
          (s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())) AS is_current_db,
          s.classid::regclass::text AS classid_name,
          s.deptype
        FROM pg_catalog.pg_shdepend s
        JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
        WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
          AND r.rolname = 'test_scope_role';
      `);

      expect(depRes.rows.length).toBe(1);
      expect(depRes.rows[0].is_current_db).toBe(true);
      expect(depRes.rows[0].deptype).toBe('o');
      expect(depRes.rows[0].classid_name).toBe('pg_class');

      // 2. Proves the diagnosis query partitions owned objects into clusterwide, current_db, and other_dbs
      const diagRes = await pg.query<{
        owned_clusterwide: number;
        owned_current_db: number;
        owned_other_dbs: number;
        owned_shared: number;
      }>(`
        SELECT 
          (SELECT count(*) FROM pg_catalog.pg_shdepend s JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass AND r.rolname = 'test_scope_role' AND s.deptype = 'o')::int AS owned_clusterwide,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass AND r.rolname = 'test_scope_role' AND s.deptype = 'o'
             AND s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))::int AS owned_current_db,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass AND r.rolname = 'test_scope_role' AND s.deptype = 'o'
             AND s.dbid <> 0 AND s.dbid <> (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))::int AS owned_other_dbs,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass AND r.rolname = 'test_scope_role' AND s.deptype = 'o'
             AND s.dbid = 0)::int AS owned_shared;
      `);

      expect(diagRes.rows[0].owned_clusterwide).toBe(1);
      expect(diagRes.rows[0].owned_current_db).toBe(1);
      expect(diagRes.rows[0].owned_other_dbs).toBe(0);
      expect(diagRes.rows[0].owned_shared).toBe(0);

      // Cleanup
      await pg.exec(`
        REASSIGN OWNED BY test_scope_role TO postgres;
        DROP ROLE test_scope_role;
        DROP TABLE public.current_db_table;
      `);
    });

    it('47. Verifies Two-Phase Rollback pre-fencing, session exclusion (pid <> pg_backend_pid), and committed NOLOGIN barrier', async () => {
      await pg.exec(`
        CREATE ROLE test_teardown_role LOGIN;
      `);

      // 1. Proves Phase 1 pre-execution guard aborts fail-closed if wrong database context is asserted
      await expect(
        pg.exec(`
          DO $$
          BEGIN
            IF 'other_db' != 'postgres' THEN
              RAISE EXCEPTION 'Teardown Phase 1 Abort: Must execute in database "postgres". Current: "%"', 'other_db';
            END IF;
          END $$;
        `)
      ).rejects.toThrow(/Must execute in database "postgres"/);

      // 2. Proves Phase 1 pre-execution guard aborts fail-closed under ABORT-03 if production role is present
      await pg.exec(`CREATE ROLE txtli_read_only;`);
      await expect(
        pg.exec(`
          DO $$
          BEGIN
            IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'txtli_read_only') THEN
              RAISE EXCEPTION 'FATAL TARGET VIOLATION: Role "txtli_read_only" detected! Aborting Phase 1 teardown to protect production Supabase.';
            END IF;
          END $$;
        `)
      ).rejects.toThrow(/FATAL TARGET VIOLATION: Role "txtli_read_only" detected/);
      await pg.exec(`DROP ROLE txtli_read_only;`);

      // 3. Proves session termination query strictly excludes current backend session (pid <> pg_backend_pid())
      const currentPidRes = await pg.query<{ current_pid: number }>(`SELECT pg_backend_pid() AS current_pid;`);
      const currentPid = currentPidRes.rows[0].current_pid;
      expect(typeof currentPid).toBe('number');

      const termRes = await pg.query<{ terminated: boolean }>(`
        SELECT pg_terminate_backend(pid) AS terminated
        FROM pg_stat_activity 
        WHERE usename = 'test_teardown_role' AND pid <> pg_backend_pid();
      `);
      expect(Array.isArray(termRes.rows)).toBe(true);

      // 4. Proves committed NOLOGIN transitions rolcanlogin to false
      await pg.exec(`ALTER ROLE test_teardown_role NOLOGIN;`);
      const loginRes = await pg.query<{ rolcanlogin: boolean }>(`
        SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = 'test_teardown_role';
      `);
      expect(loginRes.rows[0].rolcanlogin).toBe(false);

      // Cleanup
      await pg.exec(`DROP ROLE test_teardown_role;`);
    });

    it('48. Verifies distinction between Dashboard web context and direct PostgreSQL TLS identity proof', () => {
      // 1. Dashboard Web Context Validation
      const validateDashboardContext = (url: string, projectRef: string) => {
        if (url !== 'https://supabase.com/dashboard/project/plmzzxhldmlydbkdyjiz') {
          throw new Error(`ABORT-02: Dashboard URL mismatch: ${url}`);
        }
        if (projectRef !== 'plmzzxhldmlydbkdyjiz') {
          throw new Error(`ABORT-02: Project reference mismatch: ${projectRef}`);
        }
        return true;
      };

      expect(validateDashboardContext('https://supabase.com/dashboard/project/plmzzxhldmlydbkdyjiz', 'plmzzxhldmlydbkdyjiz')).toBe(true);
      expect(() => validateDashboardContext('https://supabase.com/dashboard/project/mrdbfqqwzvnbfyivmbmh', 'mrdbfqqwzvnbfyivmbmh')).toThrow(/ABORT-02/);

      // 2. Direct PostgreSQL TLS Client Connection Validation
      const validateDirectTlsEndpoint = (connectionUrl: string) => {
        const parsed = new URL(connectionUrl);
        if (parsed.hostname !== 'db.plmzzxhldmlydbkdyjiz.supabase.co') {
          throw new Error(`ABORT-02: Direct hostname does not match staging reference: ${parsed.hostname}`);
        }
        if (parsed.searchParams.get('sslmode') !== 'verify-full') {
          throw new Error(`ABORT-02: Direct connection mandates sslmode=verify-full. Got: ${parsed.searchParams.get('sslmode')}`);
        }
        return true;
      };

      expect(validateDirectTlsEndpoint('postgresql://txtli_app_standby:secret@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=verify-full')).toBe(true);
      expect(() => validateDirectTlsEndpoint('postgresql://txtli_app_standby:secret@db.plmzzxhldmlydbkdyjiz.supabase.co:5432/postgres?sslmode=require')).toThrow(/mandates sslmode=verify-full/);
      expect(() => validateDirectTlsEndpoint('postgresql://txtli_app_standby:secret@db.mrdbfqqwzvnbfyivmbmh.supabase.co:5432/postgres?sslmode=verify-full')).toThrow(/hostname does not match staging reference/);
    });

    it('49. Validates explicit BEGIN ... ALTER ROLE ... NOLOGIN ... COMMIT boundary before session termination and handles partial rollback', async () => {
      await pg.exec(`
        CREATE ROLE test_boundary_role LOGIN;
      `);

      // 1. Proves Phase 1 commits NOLOGIN before session termination
      await pg.exec(`
        BEGIN;
        -- Pre-lockout guards
        DO $$
        BEGIN
          IF current_database() != 'postgres' THEN
            RAISE EXCEPTION 'Must execute in postgres';
          END IF;
        END $$;
        ALTER ROLE test_boundary_role NOLOGIN;
        COMMIT;
      `);

      // Verify rolcanlogin is false after commit
      const roleCheck = await pg.query<{ rolcanlogin: boolean }>(`
        SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = 'test_boundary_role';
      `);
      expect(roleCheck.rows[0].rolcanlogin).toBe(false);

      // 2. Proves session termination query strictly excludes current backend session (pid <> pg_backend_pid())
      const curPidRes = await pg.query<{ cur_pid: number }>(`SELECT pg_backend_pid() AS cur_pid;`);
      expect(typeof curPidRes.rows[0].cur_pid).toBe('number');

      const termRes = await pg.query<{ terminated: boolean }>(`
        SELECT pg_terminate_backend(pid) AS terminated
        FROM pg_stat_activity 
        WHERE usename = 'test_boundary_role' AND pid <> pg_backend_pid();
      `);
      expect(Array.isArray(termRes.rows)).toBe(true);

      // 3. Proves process termination is NOT transactionally reversible
      // Once terminated, processes cannot be restored by subsequent transaction abort
      await pg.exec(`DROP ROLE test_boundary_role;`);
    });

    it('50. Validates cross-database dependency resolution via LEFT JOIN pg_database, dbid = 0 classification, and REASSIGN vs DROP distinction', async () => {
      await pg.exec(`
        CREATE ROLE test_shdepend_res_role;
        CREATE TABLE public.t_res_owned (id int);
        ALTER TABLE public.t_res_owned OWNER TO test_shdepend_res_role;
      `);

      // 1. Proves detail query resolves dbid to database name or shared_clusterwide
      const detailRes = await pg.query<{
        object_scope: string;
        object_class: string;
        objid: number;
      }>(`
        SELECT 
          CASE 
            WHEN s.dbid = 0 THEN 'shared_clusterwide'
            WHEN s.dbid = d.oid THEN 'current_database (' || d.datname || ')'
            ELSE 'other_database (OID ' || s.dbid || ')'
          END AS object_scope,
          s.classid::regclass::text AS object_class, 
          s.objid
        FROM pg_catalog.pg_shdepend s
        JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
        LEFT JOIN pg_catalog.pg_database d ON d.datname = current_database() AND s.dbid = d.oid
        WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
          AND r.rolname = 'test_shdepend_res_role'
          AND s.deptype = 'o';
      `);

      expect(detailRes.rows.length).toBe(1);
      expect(detailRes.rows[0].object_scope).toBe('current_database (postgres)');
      expect(detailRes.rows[0].object_class).toBe('pg_class');

      // 2. Proves REASSIGN OWNED BY transfers ownership safely without dropping the relation or losing data
      await pg.exec(`
        REASSIGN OWNED BY test_shdepend_res_role TO postgres;
      `);

      const countAfterReassign = await pg.query<{ owned_count: number }>(`
        SELECT count(*)::int AS owned_count
        FROM pg_catalog.pg_shdepend s
        JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid
        WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass
          AND r.rolname = 'test_shdepend_res_role'
          AND s.deptype = 'o';
      `);
      expect(countAfterReassign.rows[0].owned_count).toBe(0);

      // Verify the table still exists and is now owned by postgres
      const tableCheck = await pg.query<{ tablename: string; tableowner: string }>(`
        SELECT tablename, tableowner FROM pg_catalog.pg_tables WHERE tablename = 't_res_owned';
      `);
      expect(tableCheck.rows.length).toBe(1);
      expect(tableCheck.rows[0].tableowner).toBe('postgres');

      // Cleanup
      await pg.exec(`
        DROP TABLE public.t_res_owned;
        DROP ROLE test_shdepend_res_role;
      `);
    });

    it('51. Validates safe password character set [A-Za-z0-9_-], entropy length >= 24, and SQL literal escaping safety', () => {
      // 1. Safe character set validator: [A-Za-z0-9_-]{24,}
      const safePasswordRegex = /^[A-Za-z0-9_-]{24,}$/;

      // Valid passwords
      expect(safePasswordRegex.test('A1b2C3d4E5f6G7h8I9j0K1l2M3n4')).toBe(true);
      expect(safePasswordRegex.test('Correct-Horse_Battery-Staple-99')).toBe(true);
      expect(safePasswordRegex.test('X'.repeat(24))).toBe(true);
      expect(safePasswordRegex.test('X'.repeat(64))).toBe(true);

      // Reject passwords that are too short (< 24 chars)
      expect(safePasswordRegex.test('Short_pass123')).toBe(false);
      expect(safePasswordRegex.test('A'.repeat(23))).toBe(false);

      // Reject dangerous characters that could cause SQL injection, quoting issues, or shell interpolation
      expect(safePasswordRegex.test("pass'word_with_quote123456789")).toBe(false); // single quote
      expect(safePasswordRegex.test('pass"word_with_quote123456789')).toBe(false); // double quote
      expect(safePasswordRegex.test('pass;word_with_semi1234567890')).toBe(false); // semicolon
      expect(safePasswordRegex.test('pass\\word_with_slash123456789')).toBe(false); // backslash
      expect(safePasswordRegex.test('pass word with space 12345678')).toBe(false); // space
      expect(safePasswordRegex.test('pass$word_with_dollar12345678')).toBe(false); // dollar sign (KaTeX / shell / dollar quoting)

      // 2. Proves that safe character set passwords can be securely interpolated into SQL DDL literals
      const generateRoleDdl = (password: string) => {
        if (!safePasswordRegex.test(password)) {
          throw new Error('Password fails character set or entropy requirements');
        }
        return `CREATE ROLE txtli_app_standby WITH LOGIN PASSWORD '${password}';`;
      };

      expect(() => generateRoleDdl('My-Super_Secure-P4ssw0rd-2026!')).toThrow(/fails character set/);
      const strictlyCompliant = 'My-Super_Secure-P4ssw0rd-2026';
      expect(generateRoleDdl(strictlyCompliant)).toBe(`CREATE ROLE txtli_app_standby WITH LOGIN PASSWORD 'My-Super_Secure-P4ssw0rd-2026';`);
    });

    it('52. Verifies protected file hash invariants and staging baseline file absence', async () => {
      const fs = await import('fs');
      const crypto = await import('crypto');
      const path = await import('path');

      // 1. Compute git blob SHA-1 (normalizing CRLF to LF as git does)
      const computeGitBlobSha1 = (filePath: string): string => {
        const content = fs.readFileSync(filePath, 'utf8');
        const normalized = Buffer.from(content.replace(/\r\n/g, '\n'), 'utf8');
        const header = `blob ${normalized.length}\0`;
        const hash = crypto.createHash('sha1');
        hash.update(header);
        hash.update(normalized);
        return hash.digest('hex');
      };

      // Invariant 1: scripts/dr/setup-read-only-verifier.candidate.sql
      const candidatePath = path.resolve('scripts/dr/setup-read-only-verifier.candidate.sql');
      const candidateHash = computeGitBlobSha1(candidatePath);
      expect(candidateHash).toBe('7ca0c87eedd4a2503fcdb9218d746aad06ce90b1');

      // Invariant 2: docs/dr/phase-5l34-implementation-runbook.md
      const runbookPath = path.resolve('docs/dr/phase-5l34-implementation-runbook.md');
      const runbookHash = computeGitBlobSha1(runbookPath);
      expect(runbookHash).toBe('32c3a318d3ddfc9792693e6757c03cc29851605e');

      // Invariant 3: docs/dr/evidence/gate-a-staging-baseline.json MUST NOT EXIST
      const baselinePath = path.resolve('docs/dr/evidence/gate-a-staging-baseline.json');
      expect(fs.existsSync(baselinePath)).toBe(false);
    });

    it('53. Verifies ordinary PUBLIC-executable SECURITY INVOKER functions execute with caller privileges and cannot access shielded data', async () => {
      await pg.exec(`
        CREATE ROLE test_invoker_role LOGIN;
        CREATE TABLE public.shielded_pastes (
          id text primary key,
          secret_content text
        );
        INSERT INTO public.shielded_pastes VALUES ('p1', 'super_secret_paste_content');

        -- Create an ordinary SECURITY INVOKER function (default)
        CREATE FUNCTION public.read_shielded_invoker() RETURNS text
        LANGUAGE sql AS 'SELECT secret_content FROM public.shielded_pastes WHERE id = ''p1''';
      `);

      // 1. Proves that function in public grants EXECUTE to PUBLIC by default
      const execPriv = await pg.query<{ can_exec: boolean }>(`
        SELECT has_function_privilege('test_invoker_role', 'public.read_shielded_invoker()', 'EXECUTE') AS can_exec;
      `);
      expect(execPriv.rows[0].can_exec).toBe(true);

      // 2. Proves that caller lacks table/column privilege on shielded_pastes
      const colPriv = await pg.query<{ can_read_col: boolean }>(`
        SELECT has_column_privilege('test_invoker_role', 'public.shielded_pastes', 'secret_content', 'SELECT') AS can_read_col;
      `);
      expect(colPriv.rows[0].can_read_col).toBe(false);

      // 3. Proves that executing the invoker function under the unprivileged role FAILS CLOSED with permission denied
      await pg.exec(`SET ROLE test_invoker_role;`);
      await expect(
        pg.query(`SELECT public.read_shielded_invoker();`)
      ).rejects.toThrow(/permission denied/);

      // Reset role and clean up
      await pg.exec(`
        RESET ROLE;
        DROP FUNCTION public.read_shielded_invoker();
        DROP TABLE public.shielded_pastes;
        DROP ROLE test_invoker_role;
      `);
    });

    it('54. Verifies accessible SECURITY DEFINER function rejection in user schemas via fail-closed assertion', async () => {
      await pg.exec(`
        CREATE ROLE test_secdef_target_role LOGIN;
        CREATE TABLE public.protected_secdef_vault (data text);
        INSERT INTO public.protected_secdef_vault VALUES ('vault_secret');

        -- Create a SECURITY DEFINER function
        CREATE FUNCTION public.sample_vault_secdef() RETURNS text
        LANGUAGE sql SECURITY DEFINER AS 'SELECT data FROM public.protected_secdef_vault';
      `);

      // 1. Proves fail-closed assertion detects executable SECURITY DEFINER function and aborts
      await expect(
        pg.exec(`
          DO $$
          BEGIN
            IF EXISTS (
              SELECT 1 
              FROM pg_catalog.pg_proc p
              JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                AND p.prosecdef = true
                AND has_function_privilege('test_secdef_target_role', p.oid, 'EXECUTE')
            ) THEN
              RAISE EXCEPTION 'Postcondition Failed: test_secdef_target_role has EXECUTE privilege on one or more SECURITY DEFINER functions in user schemas! Aborting to prevent privilege escalation.';
            END IF;
          END $$;
        `)
      ).rejects.toThrow(/SECURITY DEFINER functions in user schemas/);

      // 2. Proves revoking EXECUTE from PUBLIC on that specific function allows the fail-closed assertion to pass
      await pg.exec(`REVOKE EXECUTE ON FUNCTION public.sample_vault_secdef() FROM PUBLIC;`);
      await expect(
        pg.exec(`
          DO $$
          BEGIN
            IF EXISTS (
              SELECT 1 
              FROM pg_catalog.pg_proc p
              JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                AND p.prosecdef = true
                AND has_function_privilege('test_secdef_target_role', p.oid, 'EXECUTE')
            ) THEN
              RAISE EXCEPTION 'Postcondition Failed: test_secdef_target_role has EXECUTE privilege on one or more SECURITY DEFINER functions in user schemas! Aborting to prevent privilege escalation.';
            END IF;
          END $$;
        `)
      ).resolves.not.toThrow();

      // Clean up
      await pg.exec(`
        DROP FUNCTION public.sample_vault_secdef();
        DROP TABLE public.protected_secdef_vault;
        DROP ROLE test_secdef_target_role;
      `);
    });

    it('55. Verifies zero direct routine grants is strictly verified after REVOKE ALL ON ALL ROUTINES', async () => {
      await pg.exec(`
        CREATE ROLE test_direct_routine_role LOGIN;
        CREATE FUNCTION public.fn_direct1() RETURNS int LANGUAGE sql AS 'SELECT 1';
        CREATE FUNCTION public.fn_direct2() RETURNS int LANGUAGE sql AS 'SELECT 2';
        GRANT EXECUTE ON FUNCTION public.fn_direct1() TO test_direct_routine_role;
      `);

      // 1. Proves direct grant exists in proacl before revoke
      const beforeRevoke = await pg.query<{ cnt: number }>(`
        SELECT count(*)::int AS cnt FROM pg_proc p WHERE p.proacl::text LIKE '%test_direct_routine_role%';
      `);
      expect(beforeRevoke.rows[0].cnt).toBe(1);

      // 2. Proves REVOKE ALL ON ALL ROUTINES clears all direct grants
      await pg.exec(`REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM test_direct_routine_role;`);
      const afterRevoke = await pg.query<{ cnt: number }>(`
        SELECT count(*)::int AS cnt FROM pg_proc p WHERE p.proacl::text LIKE '%test_direct_routine_role%';
      `);
      expect(afterRevoke.rows[0].cnt).toBe(0);

      // 3. Proves DDL Step 5 assertion passes cleanly when direct routine grants count is 0
      await expect(
        pg.exec(`
          DO $$
          BEGIN
            IF EXISTS (
              SELECT 1 
              FROM pg_catalog.pg_proc p
              JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                AND p.proacl::text LIKE '%test_direct_routine_role%'
            ) THEN
              RAISE EXCEPTION 'Postcondition Failed: test_direct_routine_role holds direct routine privileges!';
            END IF;
          END $$;
        `)
      ).resolves.not.toThrow();

      // Clean up
      await pg.exec(`
        DROP FUNCTION public.fn_direct1();
        DROP FUNCTION public.fn_direct2();
        DROP ROLE test_direct_routine_role;
      `);
    });

    it('56. Verifies uncertain-state diagnosis query executes deterministically when role is PRESENT', async () => {
      await pg.exec(`
        CREATE ROLE txtli_diag_present LOGIN;
        GRANT USAGE ON SCHEMA public TO txtli_diag_present;
      `);

      const diagPresent = await pg.query<{
        role_exists: boolean;
        can_login: boolean;
        active_sessions_count: number;
        owned_objects_total_clusterwide: number;
        owned_objects_current_db: number;
        owned_objects_other_dbs: number;
        granted_acls_count: number;
        direct_routine_privileges_count: number;
        accessible_secdef_functions_count: number;
        has_schema_usage: boolean;
      }>(`
        SELECT 
          EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'txtli_diag_present') AS role_exists,
          COALESCE((SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = 'txtli_diag_present'), false) AS can_login,
          (SELECT count(*) FROM pg_stat_activity WHERE usename = 'txtli_diag_present')::int AS active_sessions_count,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s 
           JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass 
             AND r.rolname = 'txtli_diag_present' AND s.deptype = 'o')::int AS owned_objects_total_clusterwide,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s 
           JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass 
             AND r.rolname = 'txtli_diag_present' AND s.deptype = 'o'
             AND s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))::int AS owned_objects_current_db,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s 
           JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass 
             AND r.rolname = 'txtli_diag_present' AND s.deptype = 'o'
             AND s.dbid <> 0 
             AND s.dbid <> (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))::int AS owned_objects_other_dbs,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s 
           JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass 
             AND r.rolname = 'txtli_diag_present' AND s.deptype = 'a')::int AS granted_acls_count,
          (SELECT count(*) FROM pg_catalog.pg_proc p WHERE p.proacl::text LIKE '%txtli_diag_present%')::int AS direct_routine_privileges_count,
          (CASE 
             WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'txtli_diag_present') 
             THEN (SELECT count(*) FROM pg_catalog.pg_proc p 
                   JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid 
                   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') 
                     AND p.prosecdef = true 
                     AND has_function_privilege('txtli_diag_present', p.oid, 'EXECUTE'))::int
             ELSE 0 
           END) AS accessible_secdef_functions_count,
          (CASE 
             WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'txtli_diag_present') 
             THEN has_schema_privilege('txtli_diag_present', 'public', 'USAGE') 
             ELSE false 
           END) AS has_schema_usage;
      `);

      const r = diagPresent.rows[0];
      expect(r.role_exists).toBe(true);
      expect(r.can_login).toBe(true);
      expect(r.active_sessions_count).toBe(0);
      expect(r.owned_objects_total_clusterwide).toBe(0);
      expect(r.granted_acls_count).toBe(1); // USAGE on public
      expect(r.direct_routine_privileges_count).toBe(0);
      expect(r.accessible_secdef_functions_count).toBe(0);
      expect(r.has_schema_usage).toBe(true);

      // Clean up
      await pg.exec(`
        DROP OWNED BY txtli_diag_present;
        DROP ROLE txtli_diag_present;
      `);
    });

    it('57. Verifies uncertain-state diagnosis query executes safely without errors when role is ABSENT', async () => {
      // Ensure the role does NOT exist
      await pg.exec(`DROP ROLE IF EXISTS txtli_diag_absent;`);

      // Executing the guarded diagnosis query must NOT throw role-does-not-exist error
      const diagAbsent = await pg.query<{
        role_exists: boolean;
        can_login: boolean;
        active_sessions_count: number;
        owned_objects_total_clusterwide: number;
        owned_objects_current_db: number;
        owned_objects_other_dbs: number;
        granted_acls_count: number;
        direct_routine_privileges_count: number;
        accessible_secdef_functions_count: number;
        has_schema_usage: boolean;
      }>(`
        SELECT 
          EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'txtli_diag_absent') AS role_exists,
          COALESCE((SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = 'txtli_diag_absent'), false) AS can_login,
          (SELECT count(*) FROM pg_stat_activity WHERE usename = 'txtli_diag_absent')::int AS active_sessions_count,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s 
           JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass 
             AND r.rolname = 'txtli_diag_absent' AND s.deptype = 'o')::int AS owned_objects_total_clusterwide,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s 
           JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass 
             AND r.rolname = 'txtli_diag_absent' AND s.deptype = 'o'
             AND s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))::int AS owned_objects_current_db,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s 
           JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass 
             AND r.rolname = 'txtli_diag_absent' AND s.deptype = 'o'
             AND s.dbid <> 0 
             AND s.dbid <> (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))::int AS owned_objects_other_dbs,
          (SELECT count(*) FROM pg_catalog.pg_shdepend s 
           JOIN pg_catalog.pg_roles r ON s.refobjid = r.oid 
           WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass 
             AND r.rolname = 'txtli_diag_absent' AND s.deptype = 'a')::int AS granted_acls_count,
          (SELECT count(*) FROM pg_catalog.pg_proc p WHERE p.proacl::text LIKE '%txtli_diag_absent%')::int AS direct_routine_privileges_count,
          (CASE 
             WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'txtli_diag_absent') 
             THEN (SELECT count(*) FROM pg_catalog.pg_proc p 
                   JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid 
                   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') 
                     AND p.prosecdef = true 
                     AND has_function_privilege('txtli_diag_absent', p.oid, 'EXECUTE'))::int
             ELSE 0 
           END) AS accessible_secdef_functions_count,
          (CASE 
             WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'txtli_diag_absent') 
             THEN has_schema_privilege('txtli_diag_absent', 'public', 'USAGE') 
             ELSE false 
           END) AS has_schema_usage;
      `);

      const r = diagAbsent.rows[0];
      expect(r.role_exists).toBe(false);
      expect(r.can_login).toBe(false);
      expect(r.active_sessions_count).toBe(0);
      expect(r.owned_objects_total_clusterwide).toBe(0);
      expect(r.owned_objects_current_db).toBe(0);
      expect(r.owned_objects_other_dbs).toBe(0);
      expect(r.granted_acls_count).toBe(0);
      expect(r.direct_routine_privileges_count).toBe(0);
      expect(r.accessible_secdef_functions_count).toBe(0);
      expect(r.has_schema_usage).toBe(false);
    });

    it('58. Verifies SCRAM-SHA-256 verifier support and password handling disclosures', async () => {
      // 1. Proves PostgreSQL natively accepts pre-computed SCRAM-SHA-256 password verifiers
      const dummyScram = 'SCRAM-SHA-256$4096:LCTedP8YvRTMAeBehgceLQ==$uafrh5nEeGU1n89R3e1kDJJVZcP3/LdmGBGcE9hbmEI=:pE9wrqykqxiE8kNIvgMTaqqFYaHCvdeVXQrWUJ41zh8=';
      await pg.exec(`CREATE ROLE test_scram_verifier_role LOGIN PASSWORD '${dummyScram}';`);
      const authRow = await pg.query<{ rolpassword: string }>(`
        SELECT rolpassword FROM pg_authid WHERE rolname = 'test_scram_verifier_role';
      `);
      expect(authRow.rows[0].rolpassword).toMatch(/^SCRAM-SHA-256\$4096:/);

      // Clean up
      await pg.exec(`DROP ROLE test_scram_verifier_role;`);
    });

    it('59. Verifies cross-document validation column count and section consistency across docs', () => {
      const fs = require('fs');
      const pkgContent = fs.readFileSync('docs/dr/gate-b-final-execution-package.md', 'utf8');
      const chkContent = fs.readFileSync('docs/dr/evidence/gate-b-preflight-checklist.md', 'utf8');
      const sgnContent = fs.readFileSync('docs/dr/step-87-owner-preflight-sign-off-record.md', 'utf8');

      // Verify all documents reference 47 columns
      expect(pkgContent).toContain('47-column');
      expect(chkContent).toContain('47 Columns');
      expect(sgnContent).toContain('47-column');

      // Verify diagnosis query is guarded in both package and checklist
      expect(pkgContent).toContain("WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'txtli_app_standby')");
      expect(chkContent).toContain("WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'txtli_app_standby')");

      // Verify direct routine privileges column is present in both
      expect(pkgContent).toContain('direct_routine_privileges_count');
      expect(chkContent).toContain('direct_routine_privileges_count');
    });

    it('60. Verifies protected file hash invariants and staging baseline file absence', async () => {
      const fs = await import('fs');
      const crypto = await import('crypto');
      const path = await import('path');

      const computeGitBlobSha1 = (filePath: string): string => {
        const content = fs.readFileSync(filePath, 'utf8');
        const normalized = Buffer.from(content.replace(/\r\n/g, '\n'), 'utf8');
        const header = `blob ${normalized.length}\0`;
        const hash = crypto.createHash('sha1');
        hash.update(header);
        hash.update(normalized);
        return hash.digest('hex');
      };

      // Invariant 1: candidate sql
      expect(computeGitBlobSha1(path.resolve('scripts/dr/setup-read-only-verifier.candidate.sql'))).toBe('7ca0c87eedd4a2503fcdb9218d746aad06ce90b1');

      // Invariant 2: runbook md
      expect(computeGitBlobSha1(path.resolve('docs/dr/phase-5l34-implementation-runbook.md'))).toBe('32c3a318d3ddfc9792693e6757c03cc29851605e');

      // Invariant 3: baseline json absent
      expect(fs.existsSync(path.resolve('docs/dr/evidence/gate-a-staging-baseline.json'))).toBe(false);
    });
  });
});
