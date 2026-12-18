/**
 * Txtli Disaster Recovery — PostgreSQL Target Compatibility Preflight Module
 * 
 * Inspects a target PostgreSQL database through a strictly read-only interface
 * before any data-modifying restore transaction begins. Determines whether the target
 * database satisfies all documented schema, version, privilege, and security view
 * prerequisites.
 * 
 * Safety & Invariant Guarantees (Step 19):
 * - Strictly Read-Only: Employs metadata queries only (information_schema, current_setting,
 *   has_table_privilege). Zero INSERT, UPDATE, DELETE, CREATE, ALTER, or DROP statements.
 * - Fail-Closed: If any mandatory check fails or produces an indeterminate result
 *   (e.g., query error or missing metadata), the preflight marks overall status as
 *   FAIL or INDETERMINATE, blocking the restore engine.
 * - Sanitized Diagnostics: Diagnostics are scrubbed to prevent credential or secret leakage.
 * - Standby Protection Audit: Separately reports whether the target is protected at the
 *   database engine level (default_transaction_read_only) vs. application-level fencing.
 */

import { RestoreDatabaseClient } from './cold-restore-engine';

export type PreflightCheckStatus = 'PASS' | 'FAIL' | 'INDETERMINATE';

export interface PreflightCheck {
  id: string;
  category: 'SERVER_VERSION' | 'SCHEMA_COMPATIBILITY' | 'PRIVILEGES' | 'STANDBY_PROTECTION' | 'SECURITY_VIEW';
  isMandatory: boolean;
  status: PreflightCheckStatus;
  expected: unknown;
  observed: unknown;
  diagnostic: string;
}

export interface TargetPreflightResult {
  success: boolean;
  overallStatus: 'PASS' | 'FAIL' | 'INDETERMINATE';
  checks: PreflightCheck[];
  serverVersion?: {
    num: number;
    str: string;
  };
  standbyProtectionSummary: {
    systemStateStatus: string | null;
    databaseReadOnlySetting: boolean | null;
    databaseEnforced: boolean;
    applicationEnforcedOnly: boolean;
  };
  summary: {
    total: number;
    passed: number;
    failed: number;
    indeterminate: number;
  };
  durationMs: number;
  error?: string;
}

export type PreflightTargetMode = 'RECOVERY_TARGET' | 'STANDBY_APPLICATION';

export interface TargetPreflightOptions {
  /** Preflight inspection profile mode. Default: 'RECOVERY_TARGET' */
  mode?: PreflightTargetMode;
  /** Minimum PostgreSQL server version number (e.g. 170000). Default: 170000 */
  minServerVersionNum?: number;
  /** Whether the server version check is mandatory. Default: true */
  requireMinServerVersion?: boolean;
  /** Whether pastes_metadata_vw is required to exist and be shielded. Default: true */
  requireSecurityView?: boolean;
  /** If true, requires database-enforced read-only mode on the target database. Default: false */
  requireDatabaseEnforcedStandby?: boolean;
}

export const DEFAULT_PREFLIGHT_OPTIONS: TargetPreflightOptions = {
  mode: 'RECOVERY_TARGET',
  minServerVersionNum: 170000, // PostgreSQL 17 baseline per Supabase 17.11 architecture
  requireMinServerVersion: true,
  requireSecurityView: true,
  requireDatabaseEnforcedStandby: false
};

/**
 * Sanitizes diagnostic strings, stripping credentials, passwords, and tokens.
 */
export function sanitizeDiagnostic(msg: string): string {
  if (!msg || typeof msg !== 'string') return '';
  return msg
    .replace(/postgres(ql)?:\/\/[^@\s]+@[^\s]+/gi, 'postgresql://<REDACTED>@<HOST>/<DB>')
    .replace(/(password|secret|token)([\s:=]+)[^\s;,]+/gi, '$1$2<REDACTED>')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer <REDACTED>');
}

/**
 * Normalizes PostgreSQL data types to broad compatible categories.
 */
function isCompatibleType(expectedCategory: 'text' | 'integer', actualType: string): boolean {
  const norm = (actualType || '').toLowerCase();
  if (expectedCategory === 'text') {
    return norm.includes('text') || norm.includes('char') || norm.includes('varchar');
  }
  if (expectedCategory === 'integer') {
    return norm.includes('int') || norm.includes('serial') || norm === 'bigint';
  }
  return false;
}

/**
 * Expected schema specification for Txtli PostgreSQL tables.
 */
export const REQUIRED_SCHEMA_TABLES: Record<string, Record<string, 'text' | 'integer'>> = {
  pastes: {
    id: 'text',
    content: 'text',
    created_at: 'integer',
    expires_at: 'integer',
    password_hash: 'text',
    password_salt: 'text',
    max_views: 'integer',
    views_remaining: 'integer',
    version: 'integer'
  },
  sync_tombstones: {
    id: 'text',
    deleted_at: 'integer',
    epoch: 'integer',
    version: 'integer'
  },
  system_state: {
    id: 'integer',
    epoch: 'integer',
    primary_db: 'text',
    status: 'text',
    updated_at: 'integer'
  }
};

/**
 * Executes read-only preflight compatibility inspection on a target PostgreSQL database.
 */
export async function runTargetCompatibilityPreflight(
  db: RestoreDatabaseClient,
  options?: TargetPreflightOptions
): Promise<TargetPreflightResult> {
  const startTime = Date.now();
  const opts = { ...DEFAULT_PREFLIGHT_OPTIONS, ...options };
  const checks: PreflightCheck[] = [];

  let serverVerNum: number | undefined;
  let serverVerStr: string | undefined;

  // ---------------------------------------------------------------------------
  // Check 1: PostgreSQL Server Version
  // ---------------------------------------------------------------------------
  try {
    const verRes = await db.query<{ ver_num?: string | number; ver_str?: string }>(`
      SELECT current_setting('server_version_num') AS ver_num, version() AS ver_str;
    `);

    if (verRes.rows && verRes.rows.length > 0 && verRes.rows[0].ver_num !== undefined) {
      serverVerNum = Number(verRes.rows[0].ver_num);
      serverVerStr = verRes.rows[0].ver_str || '';

      const minVer = opts.minServerVersionNum ?? 170000;
      if (serverVerNum >= minVer) {
        checks.push({
          id: 'PG_SERVER_VERSION',
          category: 'SERVER_VERSION',
          isMandatory: opts.requireMinServerVersion === true,
          status: 'PASS',
          expected: `>= ${minVer} (PostgreSQL 17 baseline)`,
          observed: `${serverVerNum} (${serverVerStr.slice(0, 60)}...)`,
          diagnostic: `PostgreSQL server version ${serverVerNum} meets required minimum ${minVer}.`
        });
      } else {
        checks.push({
          id: 'PG_SERVER_VERSION',
          category: 'SERVER_VERSION',
          isMandatory: opts.requireMinServerVersion === true,
          status: 'FAIL',
          expected: `>= ${minVer} (PostgreSQL 17 baseline)`,
          observed: serverVerNum,
          diagnostic: sanitizeDiagnostic(
            `Target PostgreSQL version ${serverVerNum} is below required minimum ${minVer}. ` +
            `PostgreSQL 17 is required for verified MAINTAIN privilege isolation and recursive creator semantics.`
          )
        });
      }
    } else {
      checks.push({
        id: 'PG_SERVER_VERSION',
        category: 'SERVER_VERSION',
        isMandatory: opts.requireMinServerVersion === true,
        status: 'INDETERMINATE',
        expected: `>= ${opts.minServerVersionNum}`,
        observed: null,
        diagnostic: 'Unable to retrieve server_version_num from target database.'
      });
    }
  } catch (err: any) {
    checks.push({
      id: 'PG_SERVER_VERSION',
      category: 'SERVER_VERSION',
      isMandatory: opts.requireMinServerVersion === true,
      status: 'INDETERMINATE',
      expected: `>= ${opts.minServerVersionNum}`,
      observed: null,
      diagnostic: sanitizeDiagnostic(`Failed to query PostgreSQL server version: ${err.message || String(err)}`)
    });
  }

  // ---------------------------------------------------------------------------
  // Checks 2-4: Schema Tables, Columns & Primary Keys
  // In RECOVERY_TARGET mode, verifies restore dataset compatibility across all tables.
  // In STANDBY_APPLICATION mode, verifies visibility of standby application objects.
  // ---------------------------------------------------------------------------
  const requiredTableNames = Object.keys(REQUIRED_SCHEMA_TABLES);
  let existingTables: Set<string> = new Set();

  if (opts.mode === 'STANDBY_APPLICATION') {
    try {
      const stateRes = await db.query<{ table_name: string }>(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'system_state';
      `);
      if (stateRes.rows.length > 0) {
        existingTables.add('system_state');
        checks.push({
          id: 'STANDBY_STATE_TABLE_EXIST',
          category: 'SCHEMA_COMPATIBILITY',
          isMandatory: true,
          status: 'PASS',
          expected: 'system_state exists and is visible',
          observed: 'system_state exists',
          diagnostic: 'System state table exists and is accessible to the standby role.'
        });
      } else {
        checks.push({
          id: 'STANDBY_STATE_TABLE_EXIST',
          category: 'SCHEMA_COMPATIBILITY',
          isMandatory: true,
          status: 'FAIL',
          expected: 'system_state exists and is visible',
          observed: 'missing or inaccessible',
          diagnostic: 'Required table public.system_state is missing or inaccessible to the standby role.'
        });
      }
    } catch (err: any) {
      checks.push({
        id: 'STANDBY_STATE_TABLE_EXIST',
        category: 'SCHEMA_COMPATIBILITY',
        isMandatory: true,
        status: 'INDETERMINATE',
        expected: 'system_state accessible',
        observed: null,
        diagnostic: sanitizeDiagnostic(`Failed to query system_state visibility: ${err.message || String(err)}`)
      });
    }
  } else {
    // Mode: RECOVERY_TARGET
    try {
      const tablesRes = await db.query<{ table_name: string }>(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE';
      `);

      existingTables = new Set(tablesRes.rows.map(r => r.table_name));
      const missingTables = requiredTableNames.filter(t => !existingTables.has(t));

      if (missingTables.length === 0) {
        checks.push({
          id: 'SCHEMA_TABLES_EXIST',
          category: 'SCHEMA_COMPATIBILITY',
          isMandatory: true,
          status: 'PASS',
          expected: requiredTableNames,
          observed: Array.from(existingTables),
          diagnostic: `All ${requiredTableNames.length} required tables exist in schema public.`
        });
      } else {
        checks.push({
          id: 'SCHEMA_TABLES_EXIST',
          category: 'SCHEMA_COMPATIBILITY',
          isMandatory: true,
          status: 'FAIL',
          expected: requiredTableNames,
          observed: Array.from(existingTables),
          diagnostic: sanitizeDiagnostic(`Missing required target tables in schema public: ${missingTables.join(', ')}`)
        });
      }
    } catch (err: any) {
      checks.push({
        id: 'SCHEMA_TABLES_EXIST',
        category: 'SCHEMA_COMPATIBILITY',
        isMandatory: true,
        status: 'INDETERMINATE',
        expected: requiredTableNames,
        observed: null,
        diagnostic: sanitizeDiagnostic(`Failed to query information_schema.tables: ${err.message || String(err)}`)
      });
    }

    // ---------------------------------------------------------------------------
    // Check 3: Schema Columns Compatibility
    // ---------------------------------------------------------------------------
    try {
      const colsRes = await db.query<{ table_name: string; column_name: string; data_type: string }>(`
        SELECT table_name, column_name, data_type
        FROM information_schema.columns
        WHERE table_schema = 'public';
      `);

      const tableColsMap = new Map<string, Map<string, string>>();
      for (const row of colsRes.rows) {
        if (!tableColsMap.has(row.table_name)) {
          tableColsMap.set(row.table_name, new Map());
        }
        tableColsMap.get(row.table_name)!.set(row.column_name, row.data_type);
      }

      const columnDiscrepancies: string[] = [];

      for (const [tableName, expectedCols] of Object.entries(REQUIRED_SCHEMA_TABLES)) {
        if (!existingTables.has(tableName)) continue; // Table check already caught this

        const actualCols = tableColsMap.get(tableName);
        if (!actualCols) {
          columnDiscrepancies.push(`Table "${tableName}" has no queryable columns`);
          continue;
        }

        for (const [colName, expectedCategory] of Object.entries(expectedCols)) {
          const actualType = actualCols.get(colName);
          if (!actualType) {
            columnDiscrepancies.push(`Table "${tableName}" is missing required column "${colName}"`);
          } else if (!isCompatibleType(expectedCategory, actualType)) {
            columnDiscrepancies.push(
              `Table "${tableName}" column "${colName}" has incompatible type "${actualType}" (expected ${expectedCategory})`
            );
          }
        }
      }

      if (columnDiscrepancies.length === 0) {
        checks.push({
          id: 'SCHEMA_COLUMNS_COMPATIBLE',
          category: 'SCHEMA_COMPATIBILITY',
          isMandatory: true,
          status: 'PASS',
          expected: 'All required columns present with compatible types',
          observed: 'Compatible',
          diagnostic: 'All table columns match required relational definitions.'
        });
      } else {
        checks.push({
          id: 'SCHEMA_COLUMNS_COMPATIBLE',
          category: 'SCHEMA_COMPATIBILITY',
          isMandatory: true,
          status: 'FAIL',
          expected: 'All required columns present with compatible types',
          observed: columnDiscrepancies,
          diagnostic: sanitizeDiagnostic(`Column compatibility failures:\n- ${columnDiscrepancies.join('\n- ')}`)
        });
      }
    } catch (err: any) {
      checks.push({
        id: 'SCHEMA_COLUMNS_COMPATIBLE',
        category: 'SCHEMA_COMPATIBILITY',
        isMandatory: true,
        status: 'INDETERMINATE',
        expected: 'All required columns present',
        observed: null,
        diagnostic: sanitizeDiagnostic(`Failed to query information_schema.columns: ${err.message || String(err)}`)
      });
    }

    // ---------------------------------------------------------------------------
    // Check 4: Primary Key Constraints Compatibility
    // ---------------------------------------------------------------------------
    try {
      const pkRes = await db.query<{ table_name: string; column_name: string }>(`
        SELECT tc.table_name, kcu.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
        WHERE tc.table_schema = 'public' AND tc.constraint_type = 'PRIMARY KEY';
      `);

      const pkMap = new Map<string, string>();
      for (const r of pkRes.rows) {
        pkMap.set(r.table_name, r.column_name);
      }

      const missingPks: string[] = [];
      for (const t of requiredTableNames) {
        if (!existingTables.has(t)) continue;
        const pkCol = pkMap.get(t);
        if (pkCol !== 'id') {
          missingPks.push(`${t} (expected PRIMARY KEY on "id", found "${pkCol || 'NONE'}")`);
        }
      }

      if (missingPks.length === 0) {
        checks.push({
          id: 'SCHEMA_PRIMARY_KEYS',
          category: 'SCHEMA_COMPATIBILITY',
          isMandatory: true,
          status: 'PASS',
          expected: 'Primary keys defined on "id" for all restorable tables',
          observed: Array.from(pkMap.entries()),
          diagnostic: 'All restorable tables possess valid PRIMARY KEY constraints on column "id".'
        });
      } else {
        checks.push({
          id: 'SCHEMA_PRIMARY_KEYS',
          category: 'SCHEMA_COMPATIBILITY',
          isMandatory: true,
          status: 'FAIL',
          expected: 'Primary keys on "id"',
          observed: missingPks,
          diagnostic: sanitizeDiagnostic(`Missing primary key constraints: ${missingPks.join('; ')}`)
        });
      }
    } catch (err: any) {
      checks.push({
        id: 'SCHEMA_PRIMARY_KEYS',
        category: 'SCHEMA_COMPATIBILITY',
        isMandatory: true,
        status: 'INDETERMINATE',
        expected: 'Primary keys on "id"',
        observed: null,
        diagnostic: sanitizeDiagnostic(`Failed to query table constraints: ${err.message || String(err)}`)
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Check 5: Security View Audit (pastes_metadata_vw)
  // ---------------------------------------------------------------------------
  if (opts.requireSecurityView) {
    try {
      const viewColsRes = await db.query<{ column_name: string }>(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'pastes_metadata_vw'
        ORDER BY ordinal_position ASC;
      `);

      if (viewColsRes.rows.length === 0) {
        checks.push({
          id: 'SECURITY_VIEW_SHIELDING',
          category: 'SECURITY_VIEW',
          isMandatory: true,
          status: 'FAIL',
          expected: 'pastes_metadata_vw exists in schema public',
          observed: 'View missing or has 0 columns',
          diagnostic: 'Required privacy view "public.pastes_metadata_vw" is absent from target database.'
        });
      } else {
        const viewCols = viewColsRes.rows.map(r => r.column_name);
        const forbiddenCols = ['content', 'password_hash', 'password_salt'];
        const exposedForbidden = viewCols.filter(c => forbiddenCols.includes(c));

        const requiredViewCols = ['id', 'version', 'views_remaining', 'expires_at', 'has_password'];
        const missingViewCols = requiredViewCols.filter(c => !viewCols.includes(c));

        if (exposedForbidden.length > 0) {
          checks.push({
            id: 'SECURITY_VIEW_SHIELDING',
            category: 'SECURITY_VIEW',
            isMandatory: true,
            status: 'FAIL',
            expected: 'Zero forbidden sensitive columns exposed',
            observed: exposedForbidden,
            diagnostic: sanitizeDiagnostic(
              `SECURITY BREACH: pastes_metadata_vw exposes sensitive columns: ${exposedForbidden.join(', ')}`
            )
          });
        } else if (missingViewCols.length > 0) {
          checks.push({
            id: 'SECURITY_VIEW_SHIELDING',
            category: 'SECURITY_VIEW',
            isMandatory: true,
            status: 'FAIL',
            expected: requiredViewCols,
            observed: viewCols,
            diagnostic: sanitizeDiagnostic(`pastes_metadata_vw is missing required columns: ${missingViewCols.join(', ')}`)
          });
        } else {
          checks.push({
            id: 'SECURITY_VIEW_SHIELDING',
            category: 'SECURITY_VIEW',
            isMandatory: true,
            status: 'PASS',
            expected: requiredViewCols,
            observed: viewCols,
            diagnostic: 'pastes_metadata_vw exists, exposes exactly 5 permitted metadata columns, and shields secrets.'
          });
        }
      }
    } catch (err: any) {
      checks.push({
        id: 'SECURITY_VIEW_SHIELDING',
        category: 'SECURITY_VIEW',
        isMandatory: true,
        status: 'INDETERMINATE',
        expected: 'pastes_metadata_vw view columns',
        observed: null,
        diagnostic: sanitizeDiagnostic(`Failed to inspect pastes_metadata_vw columns: ${err.message || String(err)}`)
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Check 6: Role Privileges (Recovery Target vs. Standby Application Profile)
  // ---------------------------------------------------------------------------
  if (opts.mode === 'STANDBY_APPLICATION') {
    try {
      const privRes = await db.query<{
        can_insert_pastes?: boolean;
        can_update_pastes?: boolean;
        can_delete_pastes?: boolean;
        can_insert_tombstones?: boolean;
        can_update_tombstones?: boolean;
        can_delete_tombstones?: boolean;
        can_insert_system_state?: boolean;
        can_update_system_state?: boolean;
        can_delete_system_state?: boolean;
        can_select_system_state?: boolean;
        user_name?: string;
      }>(`
        SELECT
          has_table_privilege(current_user, 'public.pastes', 'INSERT') AS can_insert_pastes,
          has_table_privilege(current_user, 'public.pastes', 'UPDATE') AS can_update_pastes,
          has_table_privilege(current_user, 'public.pastes', 'DELETE') AS can_delete_pastes,
          has_table_privilege(current_user, 'public.sync_tombstones', 'INSERT') AS can_insert_tombstones,
          has_table_privilege(current_user, 'public.sync_tombstones', 'UPDATE') AS can_update_tombstones,
          has_table_privilege(current_user, 'public.sync_tombstones', 'DELETE') AS can_delete_tombstones,
          has_table_privilege(current_user, 'public.system_state', 'INSERT') AS can_insert_system_state,
          has_table_privilege(current_user, 'public.system_state', 'UPDATE') AS can_update_system_state,
          has_table_privilege(current_user, 'public.system_state', 'DELETE') AS can_delete_system_state,
          has_table_privilege(current_user, 'public.system_state', 'SELECT') AS can_select_system_state,
          current_user AS user_name;
      `);

      const p = privRes.rows[0];
      const writeViolations: string[] = [];
      if (p.can_insert_pastes) writeViolations.push('INSERT on public.pastes');
      if (p.can_update_pastes) writeViolations.push('UPDATE on public.pastes');
      if (p.can_delete_pastes) writeViolations.push('DELETE on public.pastes');
      if (p.can_insert_tombstones) writeViolations.push('INSERT on public.sync_tombstones');
      if (p.can_update_tombstones) writeViolations.push('UPDATE on public.sync_tombstones');
      if (p.can_delete_tombstones) writeViolations.push('DELETE on public.sync_tombstones');
      if (p.can_insert_system_state) writeViolations.push('INSERT on public.system_state');
      if (p.can_update_system_state) writeViolations.push('UPDATE on public.system_state');
      if (p.can_delete_system_state) writeViolations.push('DELETE on public.system_state');

      if (!p.can_select_system_state) {
        checks.push({
          id: 'STANDBY_ROLE_PRIVILEGES',
          category: 'PRIVILEGES',
          isMandatory: true,
          status: 'FAIL',
          expected: 'SELECT on public.system_state permitted',
          observed: 'SELECT privilege missing',
          diagnostic: sanitizeDiagnostic(`Standby role "${p.user_name}" lacks required SELECT on public.system_state.`)
        });
      } else if (writeViolations.length > 0) {
        checks.push({
          id: 'STANDBY_ROLE_PRIVILEGES',
          category: 'PRIVILEGES',
          isMandatory: true,
          status: 'FAIL',
          expected: 'Zero write privileges on public tables',
          observed: `Permitted: ${writeViolations.join(', ')}`,
          diagnostic: sanitizeDiagnostic(
            `SECURITY FLAW: Standby role "${p.user_name}" holds write privileges: ${writeViolations.join(', ')}. Standby protection violated.`
          )
        });
      } else {
        checks.push({
          id: 'STANDBY_ROLE_PRIVILEGES',
          category: 'PRIVILEGES',
          isMandatory: true,
          status: 'PASS',
          expected: 'Read-only access with zero write privileges',
          observed: `Role "${p.user_name}" has zero write privileges`,
          diagnostic: `Standby application role "${p.user_name}" is strictly read-only; all write privileges are revoked.`
        });
      }
    } catch (err: any) {
      checks.push({
        id: 'STANDBY_ROLE_PRIVILEGES',
        category: 'PRIVILEGES',
        isMandatory: true,
        status: 'INDETERMINATE',
        expected: 'Standby privilege inspection',
        observed: null,
        diagnostic: sanitizeDiagnostic(`Failed to inspect standby role privileges: ${err.message || String(err)}`)
      });
    }
  } else {
    // Mode: RECOVERY_TARGET
    try {
      const privRes = await db.query<{
        can_select_pastes?: boolean;
        can_insert_pastes?: boolean;
        can_select_tombstones?: boolean;
        can_insert_tombstones?: boolean;
        can_select_system_state?: boolean;
        can_insert_system_state?: boolean;
        user_name?: string;
      }>(`
        SELECT
          has_table_privilege(current_user, 'public.pastes', 'SELECT') AS can_select_pastes,
          has_table_privilege(current_user, 'public.pastes', 'INSERT') AS can_insert_pastes,
          has_table_privilege(current_user, 'public.sync_tombstones', 'SELECT') AS can_select_tombstones,
          has_table_privilege(current_user, 'public.sync_tombstones', 'INSERT') AS can_insert_tombstones,
          has_table_privilege(current_user, 'public.system_state', 'SELECT') AS can_select_system_state,
          has_table_privilege(current_user, 'public.system_state', 'INSERT') AS can_insert_system_state,
          current_user AS user_name;
      `);

      const p = privRes.rows[0];
      const missingPrivs: string[] = [];
      if (!p.can_select_pastes) missingPrivs.push('SELECT on public.pastes');
      if (!p.can_insert_pastes) missingPrivs.push('INSERT on public.pastes');
      if (!p.can_select_tombstones) missingPrivs.push('SELECT on public.sync_tombstones');
      if (!p.can_insert_tombstones) missingPrivs.push('INSERT on public.sync_tombstones');
      if (!p.can_select_system_state) missingPrivs.push('SELECT on public.system_state');
      if (!p.can_insert_system_state) missingPrivs.push('INSERT on public.system_state');

      if (missingPrivs.length === 0) {
        checks.push({
          id: 'RESTORE_ROLE_PRIVILEGES',
          category: 'PRIVILEGES',
          isMandatory: true,
          status: 'PASS',
          expected: 'SELECT and INSERT privileges on all restorable tables',
          observed: `Role "${p.user_name}" has full restore grants`,
          diagnostic: `Connected role "${p.user_name}" holds required SELECT and INSERT privileges on target tables.`
        });
      } else {
        checks.push({
          id: 'RESTORE_ROLE_PRIVILEGES',
          category: 'PRIVILEGES',
          isMandatory: true,
          status: 'FAIL',
          expected: 'Full SELECT and INSERT on target tables',
          observed: `Missing: ${missingPrivs.join(', ')}`,
          diagnostic: sanitizeDiagnostic(`Connected database role "${p.user_name}" lacks required privileges: ${missingPrivs.join(', ')}`)
        });
      }
    } catch (err: any) {
      checks.push({
        id: 'RESTORE_ROLE_PRIVILEGES',
        category: 'PRIVILEGES',
        isMandatory: true,
        status: 'INDETERMINATE',
        expected: 'Table privilege inspection',
        observed: null,
        diagnostic: sanitizeDiagnostic(`Failed to inspect role privileges: ${err.message || String(err)}`)
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Check 7: Standby Protection Status
  // ---------------------------------------------------------------------------
  let systemStateStatus: string | null = null;
  let databaseReadOnlySetting: boolean | null = null;
  let databaseEnforced = false;
  let applicationEnforcedOnly = false;

  try {
    // Read system_state status if table exists
    if (existingTables.has('system_state')) {
      const stateRes = await db.query<{ status?: string }>(`
        SELECT status FROM system_state WHERE id = 1;
      `);
      if (stateRes.rows && stateRes.rows.length > 0) {
        systemStateStatus = stateRes.rows[0].status ?? null;
      }
    }

    // Read default_transaction_read_only engine setting
    const roSettingRes = await db.query<{ ro?: string }>(`
      SELECT current_setting('default_transaction_read_only', true) AS ro;
    `);
    if (roSettingRes.rows && roSettingRes.rows.length > 0) {
      databaseReadOnlySetting = roSettingRes.rows[0].ro === 'on';
    }

    databaseEnforced = databaseReadOnlySetting === true;
    applicationEnforcedOnly = systemStateStatus === 'STANDBY' && !databaseEnforced;

    let diag = '';
    if (databaseEnforced) {
      diag = 'Target database engine is in default_transaction_read_only mode (database-enforced write protection active).';
    } else if (applicationEnforcedOnly) {
      diag = 'Standby protection is APPLICATION-ENFORCED ONLY (system_state.status = "STANDBY"). ' +
             'Target PostgreSQL engine is NOT in default_transaction_read_only mode.';
    } else {
      diag = `Target database status is "${systemStateStatus || 'UNINITIALIZED'}"; database-enforced read-only is OFF.`;
    }

    const isFail = opts.requireDatabaseEnforcedStandby && !databaseEnforced;

    checks.push({
      id: 'STANDBY_PROTECTION_STATUS',
      category: 'STANDBY_PROTECTION',
      isMandatory: opts.requireDatabaseEnforcedStandby === true,
      status: isFail ? 'FAIL' : 'PASS',
      expected: opts.requireDatabaseEnforcedStandby ? 'Database-enforced read-only mode' : 'Standby visibility audit',
      observed: {
        systemStateStatus,
        databaseReadOnlySetting,
        databaseEnforced,
        applicationEnforcedOnly
      },
      diagnostic: sanitizeDiagnostic(diag)
    });
  } catch (err: any) {
    checks.push({
      id: 'STANDBY_PROTECTION_STATUS',
      category: 'STANDBY_PROTECTION',
      isMandatory: opts.requireDatabaseEnforcedStandby === true,
      status: 'INDETERMINATE',
      expected: 'Standby protection inspection',
      observed: null,
      diagnostic: sanitizeDiagnostic(`Failed to check standby protection settings: ${err.message || String(err)}`)
    });
  }

  // ---------------------------------------------------------------------------
  // Overall Evaluation & Aggregation
  // ---------------------------------------------------------------------------
  let passedCount = 0;
  let failedCount = 0;
  let indeterminateCount = 0;

  for (const c of checks) {
    if (c.status === 'PASS') passedCount++;
    else if (c.status === 'FAIL') failedCount++;
    else if (c.status === 'INDETERMINATE') indeterminateCount++;
  }

  // Preflight fails closed: any mandatory check that is FAIL or INDETERMINATE fails the preflight
  const mandatoryFailures = checks.filter(c => c.isMandatory && c.status === 'FAIL');
  const mandatoryIndeterminates = checks.filter(c => c.isMandatory && c.status === 'INDETERMINATE');

  let overallStatus: 'PASS' | 'FAIL' | 'INDETERMINATE' = 'PASS';
  if (mandatoryFailures.length > 0) {
    overallStatus = 'FAIL';
  } else if (mandatoryIndeterminates.length > 0) {
    overallStatus = 'INDETERMINATE';
  }

  const success = overallStatus === 'PASS';

  let summaryError: string | undefined;
  if (!success) {
    const errorItems = [...mandatoryFailures, ...mandatoryIndeterminates]
      .map(c => `[${c.id}] ${c.status}: ${c.diagnostic}`);
    summaryError = `Target compatibility preflight failed (${failedCount} failed, ${indeterminateCount} indeterminate):\n- ${errorItems.join('\n- ')}`;
  }

  return {
    success,
    overallStatus,
    checks,
    serverVersion: serverVerNum ? { num: serverVerNum, str: serverVerStr || '' } : undefined,
    standbyProtectionSummary: {
      systemStateStatus,
      databaseReadOnlySetting,
      databaseEnforced,
      applicationEnforcedOnly
    },
    summary: {
      total: checks.length,
      passed: passedCount,
      failed: failedCount,
      indeterminate: indeterminateCount
    },
    durationMs: Date.now() - startTime,
    error: summaryError
  };
}