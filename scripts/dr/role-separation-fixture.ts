/**
 * Txtli Disaster Recovery — Role Separation Local Fixture
 * 
 * Provides an isolated, disposable PostgreSQL environment (PGlite) configured with
 * least-privilege role separation:
 * 1. txtli_app_standby: Normal application standby role (strictly read-only).
 * 2. txtli_recovery: Authorized recovery role (SELECT and INSERT on restorable tables).
 * 3. postgres (admin): Database and schema owner with full administrative authority.
 * 
 * Safety & Isolation Guarantees:
 * - Local in-memory execution only (zero remote connections, zero production credentials).
 * - Enforces object-level privilege revocation at the PostgreSQL catalog level.
 * - Used exclusively for local prototype verification (Step 21).
 */

import { PGlite } from '@electric-sql/pglite';
import { RestoreDatabaseClient } from './cold-restore-engine';

export interface RoleSeparatedDatabase {
  pg: PGlite;
  adminClient: RestoreDatabaseClient;
  standbyClient: RestoreDatabaseClient;
  recoveryClient: RestoreDatabaseClient;
  withRole: <T>(role: 'txtli_app_standby' | 'txtli_recovery' | 'postgres', fn: (client: RestoreDatabaseClient) => Promise<T>) => Promise<T>;
}

/**
 * Creates a Scoped RestoreDatabaseClient that executes all queries under a specified role.
 */
export function createScopedRoleClient(
  pg: PGlite,
  role: 'txtli_app_standby' | 'txtli_recovery' | 'postgres'
): RestoreDatabaseClient {
  return {
    query: async <T>(sql: string, params?: unknown[]) => {
      const isRollback = sql.trim().toUpperCase() === 'ROLLBACK';
      if (isRollback) {
        try {
          return await pg.query<T>(sql, (params ?? []) as any[]);
        } finally {
          try {
            await pg.exec('RESET ROLE;');
          } catch {
            // Ignore reset failure if connection state prevents it
          }
        }
      }

      await pg.exec(`SET ROLE ${role};`);
      try {
        return await pg.query<T>(sql, (params ?? []) as any[]);
      } finally {
        try {
          await pg.exec('RESET ROLE;');
        } catch {
          // If transaction entered aborted state, RESET ROLE will fail until ROLLBACK; ignore here
        }
      }
    }
  };
}

/**
 * Executes a scoped block under an explicitly activated PostgreSQL role.
 * Guarantees RESET ROLE in a finally block even if an exception occurs.
 */
export async function withRole<T>(
  pg: PGlite,
  role: 'txtli_app_standby' | 'txtli_recovery' | 'postgres',
  fn: (client: RestoreDatabaseClient) => Promise<T>
): Promise<T> {
  await pg.exec(`SET ROLE ${role};`);
  try {
    return await fn(pg);
  } finally {
    await pg.exec('RESET ROLE;');
  }
}

/**
 * Provisions a complete role-separated database matching the Step 20 specification.
 */
export async function provisionRoleSeparatedDatabase(pg: PGlite): Promise<RoleSeparatedDatabase> {
  // 1. Create baseline schema as admin/postgres
  await pg.exec(`
    -- Base tables
    CREATE TABLE public.pastes (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      expires_at BIGINT,
      password_hash TEXT,
      password_salt TEXT,
      max_views INT,
      views_remaining INT,
      version INT NOT NULL DEFAULT 1
    );

    CREATE TABLE public.sync_tombstones (
      id TEXT PRIMARY KEY,
      deleted_at BIGINT NOT NULL,
      epoch INT,
      version INT NOT NULL DEFAULT 1
    );

    CREATE TABLE public.system_state (
      id INT PRIMARY KEY CHECK (id = 1),
      epoch INT NOT NULL,
      primary_db TEXT NOT NULL CHECK (primary_db IN ('POSTGRES', 'D1')),
      status TEXT NOT NULL CHECK (status IN ('PRIMARY', 'STANDBY', 'READONLY')),
      updated_at BIGINT NOT NULL
    );

    -- Seed initial Standby, Epoch 1 system state
    INSERT INTO public.system_state (id, epoch, primary_db, status, updated_at)
    VALUES (1, 1, 'D1', 'STANDBY', 1700000000);

    -- Public metadata view (shields content, password_hash, password_salt)
    CREATE VIEW public.pastes_metadata_vw AS
    SELECT 
      id, 
      version, 
      views_remaining, 
      expires_at, 
      (password_hash IS NOT NULL) AS has_password
    FROM public.pastes;

    -- Revoke schema creation from PUBLIC to prevent unauthorized DDL
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;

    -- =========================================================================
    -- Role 1: Standby Application Role (txtli_app_standby)
    -- =========================================================================
    CREATE ROLE txtli_app_standby WITH LOGIN NOINHERIT;
    ALTER ROLE txtli_app_standby SET default_transaction_read_only = on;
    GRANT USAGE ON SCHEMA public TO txtli_app_standby;

    -- Revoke any ambient table write access
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM txtli_app_standby;

    -- Grant read-only access to system_state and metadata view
    GRANT SELECT ON public.system_state TO txtli_app_standby;
    GRANT SELECT ON public.pastes_metadata_vw TO txtli_app_standby;
    GRANT SELECT ON public.sync_tombstones TO txtli_app_standby;

    -- Column-level SELECT on pastes excluding secret columns (password_hash, password_salt)
    GRANT SELECT (id, content, created_at, expires_at, max_views, views_remaining, version) 
      ON public.pastes TO txtli_app_standby;

    -- =========================================================================
    -- Role 2: Recovery Role (txtli_recovery)
    -- =========================================================================
    CREATE ROLE txtli_recovery WITH LOGIN NOINHERIT;
    GRANT USAGE ON SCHEMA public TO txtli_recovery;

    -- Revoke ambient access
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM txtli_recovery;

    -- Restore operations require SELECT and INSERT on restorable tables
    GRANT SELECT, INSERT ON public.pastes TO txtli_recovery;
    GRANT SELECT, INSERT ON public.sync_tombstones TO txtli_recovery;
    GRANT SELECT, INSERT, UPDATE ON public.system_state TO txtli_recovery;
    GRANT SELECT ON public.pastes_metadata_vw TO txtli_recovery;
  `);

  return {
    pg,
    adminClient: pg,
    standbyClient: createScopedRoleClient(pg, 'txtli_app_standby'),
    recoveryClient: createScopedRoleClient(pg, 'txtli_recovery'),
    withRole: (role, fn) => withRole(pg, role, fn)
  };
}
