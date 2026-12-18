import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  runTargetCompatibilityPreflight,
  sanitizeDiagnostic,
  TargetPreflightResult
} from '../../scripts/dr/cold-restore-preflight';
import {
  executeLocalRestore,
  RestoreExecutionError
} from '../../scripts/dr/cold-restore-engine';
import type { RestoreDatabaseClient } from '../../scripts/dr/cold-restore-engine';
import {
  initializePostgresTargetSchema
} from '../../scripts/dr/cold-restore-workflow';
import {
  createRealisticSyntheticSnapshot
} from '../../scripts/dr/cold-restore-workflow';
import {
  convertPasteDataset,
  convertTombstoneDataset,
  convertSystemStateRow
} from '../../scripts/dr/cold-restore-etl';

describe('Txtli Disaster Recovery — PostgreSQL Target Compatibility Preflight (Step 19)', () => {
  let targetPg: PGlite;

  beforeEach(async () => {
    targetPg = new PGlite();
  });

  afterEach(async () => {
    if (targetPg) {
      await targetPg.close();
    }
  });

  function getCleanRestoreDataset() {
    const snap = createRealisticSyntheticSnapshot();
    return {
      pastes: convertPasteDataset(snap.pastes),
      tombstones: convertTombstoneDataset(snap.sync_tombstones),
      systemState: snap.system_state.length > 0 ? convertSystemStateRow(snap.system_state[0]) : undefined
    };
  }

  describe('1. Baseline Compatibility & Read-Only Nature', () => {
    it('1. A fully compatible target schema passes all preflight checks', async () => {
      await initializePostgresTargetSchema(targetPg);

      const result = await runTargetCompatibilityPreflight(targetPg);

      expect(result.success).toBe(true);
      expect(result.overallStatus).toBe('PASS');
      expect(result.summary.failed).toBe(0);
      expect(result.summary.indeterminate).toBe(0);
      expect(result.checks.length).toBeGreaterThanOrEqual(6);

      // Verify server version is >= 170000 (PGlite runs PostgreSQL 18.3)
      expect(result.serverVersion?.num).toBeGreaterThanOrEqual(170000);

      // Verify specific check passes
      const tablesCheck = result.checks.find(c => c.id === 'SCHEMA_TABLES_EXIST');
      expect(tablesCheck?.status).toBe('PASS');

      const colsCheck = result.checks.find(c => c.id === 'SCHEMA_COLUMNS_COMPATIBLE');
      expect(colsCheck?.status).toBe('PASS');

      const viewCheck = result.checks.find(c => c.id === 'SECURITY_VIEW_SHIELDING');
      expect(viewCheck?.status).toBe('PASS');

      const privCheck = result.checks.find(c => c.id === 'RESTORE_ROLE_PRIVILEGES');
      expect(privCheck?.status).toBe('PASS');
    });

    it('2. Preflight performs zero mutations on target data or schema', async () => {
      await initializePostgresTargetSchema(targetPg);

      // Seed 1 row in pastes
      await targetPg.query(`
        INSERT INTO pastes (id, content, created_at, version)
        VALUES ('pre-existing-paste-1', 'content', 1000, 1);
      `);

      // Run preflight multiple times
      await runTargetCompatibilityPreflight(targetPg);
      await runTargetCompatibilityPreflight(targetPg);

      // Verify data remains untouched
      const countRes = await targetPg.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM pastes'
      );
      expect(Number(countRes.rows[0].count)).toBe(1);
    });
  });

  describe('2. Schema & Column Incompatibilities', () => {
    it('3. Fails closed when a required table (e.g. sync_tombstones) is missing', async () => {
      // Create schema with pastes and system_state, but omit sync_tombstones
      await targetPg.exec(`
        CREATE TABLE pastes (
          id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          password_hash TEXT,
          password_salt TEXT,
          max_views INTEGER,
          views_remaining INTEGER,
          version INTEGER DEFAULT 1
        );
        CREATE TABLE system_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          epoch INTEGER NOT NULL,
          primary_db TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE OR REPLACE VIEW pastes_metadata_vw AS
        SELECT id, version, views_remaining, expires_at, (password_hash IS NOT NULL) AS has_password
        FROM pastes;
      `);

      const result = await runTargetCompatibilityPreflight(targetPg);

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');

      const tableCheck = result.checks.find(c => c.id === 'SCHEMA_TABLES_EXIST');
      expect(tableCheck?.status).toBe('FAIL');
      expect(tableCheck?.diagnostic).toContain('sync_tombstones');
    });

    it('4. Fails closed when a required column (e.g. pastes.content) is missing', async () => {
      // Create schema with pastes missing 'content'
      await targetPg.exec(`
        CREATE TABLE pastes (
          id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          version INTEGER DEFAULT 1
        );
        CREATE TABLE sync_tombstones (
          id TEXT PRIMARY KEY,
          deleted_at INTEGER NOT NULL,
          epoch INTEGER,
          version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE system_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          epoch INTEGER NOT NULL,
          primary_db TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE OR REPLACE VIEW pastes_metadata_vw AS
        SELECT id, version, NULL::integer AS views_remaining, NULL::integer AS expires_at, false AS has_password
        FROM pastes;
      `);

      const result = await runTargetCompatibilityPreflight(targetPg);

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');

      const colsCheck = result.checks.find(c => c.id === 'SCHEMA_COLUMNS_COMPATIBLE');
      expect(colsCheck?.status).toBe('FAIL');
      expect(colsCheck?.diagnostic).toContain('content');
    });

    it('5. Fails closed when a column type is incompatible (e.g. created_at as TEXT)', async () => {
      await targetPg.exec(`
        CREATE TABLE pastes (
          id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL, -- Wrong type: TEXT instead of integer
          expires_at INTEGER,
          password_hash TEXT,
          password_salt TEXT,
          max_views INTEGER,
          views_remaining INTEGER,
          version INTEGER DEFAULT 1
        );
        CREATE TABLE sync_tombstones (
          id TEXT PRIMARY KEY,
          deleted_at INTEGER NOT NULL,
          epoch INTEGER,
          version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE system_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          epoch INTEGER NOT NULL,
          primary_db TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE OR REPLACE VIEW pastes_metadata_vw AS
        SELECT id, version, views_remaining, expires_at, (password_hash IS NOT NULL) AS has_password
        FROM pastes;
      `);

      const result = await runTargetCompatibilityPreflight(targetPg);

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');

      const colsCheck = result.checks.find(c => c.id === 'SCHEMA_COLUMNS_COMPATIBLE');
      expect(colsCheck?.status).toBe('FAIL');
      expect(colsCheck?.diagnostic).toContain('incompatible type');
    });

    it('6. Fails closed when primary key constraint is missing on a restorable table', async () => {
      await targetPg.exec(`
        CREATE TABLE pastes (
          id TEXT, -- NO PRIMARY KEY!
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          password_hash TEXT,
          password_salt TEXT,
          max_views INTEGER,
          views_remaining INTEGER,
          version INTEGER DEFAULT 1
        );
        CREATE TABLE sync_tombstones (
          id TEXT PRIMARY KEY,
          deleted_at INTEGER NOT NULL,
          epoch INTEGER,
          version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE system_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          epoch INTEGER NOT NULL,
          primary_db TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE OR REPLACE VIEW pastes_metadata_vw AS
        SELECT id, version, views_remaining, expires_at, (password_hash IS NOT NULL) AS has_password
        FROM pastes;
      `);

      const result = await runTargetCompatibilityPreflight(targetPg);

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');

      const pkCheck = result.checks.find(c => c.id === 'SCHEMA_PRIMARY_KEYS');
      expect(pkCheck?.status).toBe('FAIL');
      expect(pkCheck?.diagnostic).toContain('pastes');
    });
  });

  describe('3. PostgreSQL Server Version Policy', () => {
    it('7. Fails closed when server version is below documented minimum (e.g. testing min 190000)', async () => {
      await initializePostgresTargetSchema(targetPg);

      // Test with strict requirement exceeding current PGlite version (180003)
      const result = await runTargetCompatibilityPreflight(targetPg, {
        minServerVersionNum: 190000 // Future version requirement
      });

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');

      const verCheck = result.checks.find(c => c.id === 'PG_SERVER_VERSION');
      expect(verCheck?.status).toBe('FAIL');
      expect(verCheck?.diagnostic).toContain('below required minimum 190000');
    });

    it('8. Returns INDETERMINATE when server_version_num cannot be retrieved', async () => {
      await initializePostgresTargetSchema(targetPg);

      // Mock database where current_setting query fails
      const mockDb: RestoreDatabaseClient = {
        query: async <T>(sql: string, params?: unknown[]) => {
          if (sql.includes('server_version_num')) {
            throw new Error('Permission denied to read configuration setting');
          }
          return targetPg.query<T>(sql, params);
        }
      };

      const result = await runTargetCompatibilityPreflight(mockDb);

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('INDETERMINATE');

      const verCheck = result.checks.find(c => c.id === 'PG_SERVER_VERSION');
      expect(verCheck?.status).toBe('INDETERMINATE');
      expect(verCheck?.diagnostic).toContain('Failed to query PostgreSQL server version');
    });
  });

  describe('4. Security View Shielding & Audit', () => {
    it('9. Fails closed when pastes_metadata_vw is missing entirely', async () => {
      // Create tables without the view
      await targetPg.exec(`
        CREATE TABLE pastes (
          id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          password_hash TEXT,
          password_salt TEXT,
          max_views INTEGER,
          views_remaining INTEGER,
          version INTEGER DEFAULT 1
        );
        CREATE TABLE sync_tombstones (
          id TEXT PRIMARY KEY,
          deleted_at INTEGER NOT NULL,
          epoch INTEGER,
          version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE system_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          epoch INTEGER NOT NULL,
          primary_db TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);

      const result = await runTargetCompatibilityPreflight(targetPg, {
        requireSecurityView: true
      });

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');

      const viewCheck = result.checks.find(c => c.id === 'SECURITY_VIEW_SHIELDING');
      expect(viewCheck?.status).toBe('FAIL');
      expect(viewCheck?.diagnostic).toContain('pastes_metadata_vw');
    });

    it('10. Fails closed when pastes_metadata_vw exposes forbidden sensitive column (content)', async () => {
      // Create insecure view exposing content
      await targetPg.exec(`
        CREATE TABLE pastes (
          id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          password_hash TEXT,
          password_salt TEXT,
          max_views INTEGER,
          views_remaining INTEGER,
          version INTEGER DEFAULT 1
        );
        CREATE TABLE sync_tombstones (
          id TEXT PRIMARY KEY,
          deleted_at INTEGER NOT NULL,
          epoch INTEGER,
          version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE system_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          epoch INTEGER NOT NULL,
          primary_db TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE OR REPLACE VIEW pastes_metadata_vw AS
        SELECT id, version, views_remaining, expires_at, (password_hash IS NOT NULL) AS has_password, content
        FROM pastes;
      `);

      const result = await runTargetCompatibilityPreflight(targetPg);

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');

      const viewCheck = result.checks.find(c => c.id === 'SECURITY_VIEW_SHIELDING');
      expect(viewCheck?.status).toBe('FAIL');
      expect(viewCheck?.diagnostic).toContain('SECURITY BREACH');
      expect(viewCheck?.diagnostic).toContain('content');
    });
  });

  describe('5. Role Privileges & Standby Protection Distinction', () => {
    it('11. Fails closed when connected role lacks required INSERT privileges', async () => {
      await initializePostgresTargetSchema(targetPg);

      // Mock database where has_table_privilege returns false for INSERT
      const mockDb: RestoreDatabaseClient = {
        query: async <T>(sql: string, params?: unknown[]) => {
          if (sql.includes('has_table_privilege')) {
            return targetPg.query<T>(
              "SELECT true AS can_select_pastes, false AS can_insert_pastes, " +
              "true AS can_select_tombstones, true AS can_insert_tombstones, " +
              "true AS can_select_system_state, true AS can_insert_system_state, " +
              "'test_verifier_user' AS user_name"
            );
          }
          return targetPg.query<T>(sql, params);
        }
      };

      const result = await runTargetCompatibilityPreflight(mockDb);

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');

      const privCheck = result.checks.find(c => c.id === 'RESTORE_ROLE_PRIVILEGES');
      expect(privCheck?.status).toBe('FAIL');
      expect(privCheck?.diagnostic).toContain('lacks required privileges: INSERT on public.pastes');
    });

    it('12. Separately reports application fencing vs database-enforced standby write protection', async () => {
      await initializePostgresTargetSchema(targetPg);

      // Set system_state to STANDBY
      await targetPg.query(`
        INSERT INTO system_state (id, epoch, primary_db, status, updated_at)
        VALUES (1, 1, 'D1', 'STANDBY', 1000)
        ON CONFLICT (id) DO UPDATE SET status = 'STANDBY';
      `);

      const result = await runTargetCompatibilityPreflight(targetPg);

      expect(result.standbyProtectionSummary.systemStateStatus).toBe('STANDBY');
      expect(result.standbyProtectionSummary.applicationEnforcedOnly).toBe(true);
      expect(result.standbyProtectionSummary.databaseEnforced).toBe(false);

      const standbyCheck = result.checks.find(c => c.id === 'STANDBY_PROTECTION_STATUS');
      expect(standbyCheck?.status).toBe('PASS'); // Advisory by default
      expect(standbyCheck?.diagnostic).toContain('APPLICATION-ENFORCED ONLY');
    });

    it('13. Fails when database-enforced standby is explicitly required but engine is read-write', async () => {
      await initializePostgresTargetSchema(targetPg);

      const result = await runTargetCompatibilityPreflight(targetPg, {
        requireDatabaseEnforcedStandby: true
      });

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');

      const standbyCheck = result.checks.find(c => c.id === 'STANDBY_PROTECTION_STATUS');
      expect(standbyCheck?.status).toBe('FAIL');
    });
  });

  describe('6. Restore Engine Integration & Transaction Blocking', () => {
    it('14. executeLocalRestore automatically blocks and aborts before BEGIN when preflight fails', async () => {
      // Create empty database (missing all tables)
      const emptyPg = new PGlite();

      try {
        const dataset = getCleanRestoreDataset();

        await expect(
          executeLocalRestore(emptyPg, dataset)
        ).rejects.toThrow(RestoreExecutionError);

        // Verify preflight error message explicitly identifies failure
        try {
          await executeLocalRestore(emptyPg, dataset);
        } catch (err: any) {
          expect(err.message).toContain('Target compatibility preflight failed');
          expect(err.message).toContain('SCHEMA_TABLES_EXIST');
        }
      } finally {
        await emptyPg.close();
      }
    });

    it('15. executeLocalRestore succeeds cleanly when target passes preflight', async () => {
      await initializePostgresTargetSchema(targetPg);

      const dataset = getCleanRestoreDataset();
      const result = await executeLocalRestore(targetPg, dataset);

      expect(result.success).toBe(true);
      expect(result.preflightResult?.success).toBe(true);
      expect(result.restoredCounts.pastes).toBe(dataset.pastes.length);
    });
  });

  describe('7. Diagnostics Sanitization', () => {
    it('16. sanitizeDiagnostic scrubs credentials, connection strings, and tokens', () => {
      const rawMsg = 'Connection error: postgresql://postgres:MySecretPassword123@db.supabase.co:5432/postgres?token=abc123secret with password=SuperSecret';
      const clean = sanitizeDiagnostic(rawMsg);

      expect(clean).not.toContain('MySecretPassword123');
      expect(clean).not.toContain('SuperSecret');
      expect(clean).not.toContain('abc123secret');
      expect(clean).toContain('<REDACTED>');
    });
  });

  describe('8. Standby Application Role Preflight Profile (Step 20)', () => {
    it('17. Fails closed when standby application profile detects write privileges on public tables', async () => {
      await initializePostgresTargetSchema(targetPg);

      // By default in PGlite, current_user is postgres with full write access
      const result = await runTargetCompatibilityPreflight(targetPg, {
        mode: 'STANDBY_APPLICATION'
      });

      expect(result.success).toBe(false);
      expect(result.overallStatus).toBe('FAIL');
      const privCheck = result.checks.find(c => c.id === 'STANDBY_ROLE_PRIVILEGES');
      expect(privCheck?.status).toBe('FAIL');
      expect(privCheck?.diagnostic).toContain('SECURITY FLAW');
      expect(privCheck?.diagnostic).toContain('holds write privileges');
    });

    it('18. Passes standby preflight when role is strictly read-only and denied write grants', async () => {
      await initializePostgresTargetSchema(targetPg);

      // Create isolated read-only standby role
      await targetPg.exec(`
        CREATE ROLE txtli_app_standby WITH LOGIN NOINHERIT;
        GRANT USAGE ON SCHEMA public TO txtli_app_standby;
        GRANT SELECT ON public.system_state TO txtli_app_standby;
        GRANT SELECT ON public.pastes_metadata_vw TO txtli_app_standby;
        SET ROLE txtli_app_standby;
      `);

      try {
        const result = await runTargetCompatibilityPreflight(targetPg, {
          mode: 'STANDBY_APPLICATION'
        });

        expect(result.success).toBe(true);
        expect(result.overallStatus).toBe('PASS');
        const privCheck = result.checks.find(c => c.id === 'STANDBY_ROLE_PRIVILEGES');
        expect(privCheck?.status).toBe('PASS');
        expect(privCheck?.diagnostic).toContain('strictly read-only');
      } finally {
        await targetPg.exec('RESET ROLE;');
      }
    });

    it('19. Fails closed when standby role lacks SELECT on public.system_state', async () => {
      await initializePostgresTargetSchema(targetPg);

      await targetPg.exec(`
        CREATE ROLE txtli_blind_standby WITH LOGIN NOINHERIT;
        GRANT USAGE ON SCHEMA public TO txtli_blind_standby;
        SET ROLE txtli_blind_standby;
      `);

      try {
        const result = await runTargetCompatibilityPreflight(targetPg, {
          mode: 'STANDBY_APPLICATION'
        });

        expect(result.success).toBe(false);
        const privCheck = result.checks.find(c => c.id === 'STANDBY_ROLE_PRIVILEGES');
        expect(privCheck?.status).toBe('FAIL');
        expect(privCheck?.diagnostic).toContain('lacks required SELECT on public.system_state');
      } finally {
        await targetPg.exec('RESET ROLE;');
      }
    });
  });
});
