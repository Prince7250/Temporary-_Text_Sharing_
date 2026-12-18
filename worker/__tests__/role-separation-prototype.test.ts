import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { provisionRoleSeparatedDatabase, RoleSeparatedDatabase } from '../../scripts/dr/role-separation-fixture';
import { executeLocalRestore, RestoreDataset, RestoreExecutionError } from '../../scripts/dr/cold-restore-engine';
import { runTargetCompatibilityPreflight } from '../../scripts/dr/cold-restore-preflight';

describe('Txtli Disaster Recovery — Local Role-Separation Prototype (Step 21)', () => {
  let fixture: RoleSeparatedDatabase;
  let pg: PGlite;

  beforeEach(async () => {
    pg = new PGlite();
    fixture = await provisionRoleSeparatedDatabase(pg);
  });

  afterEach(async () => {
    if (pg) {
      await pg.close();
    }
  });

  function getCleanRestoreDataset(): RestoreDataset {
    return {
      pastes: [
        {
          id: 'restore_paste_1',
          content: 'Synthetic encrypted content',
          created_at: 1700000100,
          expires_at: 1700086500,
          password_hash: 'pbkdf2_hash_abc',
          password_salt: 'salt_xyz',
          max_views: 10,
          views_remaining: 10,
          version: 1
        },
        {
          id: 'restore_paste_2',
          content: 'Second synthetic encrypted paste',
          created_at: 1700000200,
          expires_at: null,
          password_hash: null,
          password_salt: null,
          max_views: null,
          views_remaining: null,
          version: 1
        }
      ],
      tombstones: [
        {
          id: 'restore_tomb_1',
          deleted_at: 1700000300,
          epoch: 1,
          version: 1
        }
      ],
      systemState: {
        id: 1,
        epoch: 1,
        primary_db: 'D1',
        status: 'STANDBY',
        updated_at: 1700000400
      }
    };
  }

  // ===========================================================================
  // 1. Standby Application Role (txtli_app_standby) Verification
  // ===========================================================================
  describe('1. Standby Application Role: Read Capabilities & Least-Privilege', () => {
    it('1. Allows standby role to read system_state for heartbeat and authority checks', async () => {
      const res = await fixture.standbyClient.query<{ id: number; epoch: number; primary_db: string; status: string }>(
        'SELECT id, epoch, primary_db, status FROM public.system_state WHERE id = 1;'
      );

      expect(res.rows).toHaveLength(1);
      expect(res.rows[0].status).toBe('STANDBY');
      expect(res.rows[0].epoch).toBe(1);
      expect(res.rows[0].primary_db).toBe('D1');
    });

    it('2. Allows standby role to query public metadata view without exposing secrets', async () => {
      // Seed a paste as admin
      await fixture.adminClient.query(`
        INSERT INTO public.pastes (id, content, created_at, password_hash, password_salt, views_remaining, version)
        VALUES ('seed_p1', 'super secret ciphertext', 1700000000, 'hashed_pass_123', 'salt_456', 5, 1);
      `);

      const viewRes = await fixture.standbyClient.query<{
        id: string;
        version: number;
        views_remaining: number;
        has_password: boolean;
      }>('SELECT id, version, views_remaining, has_password FROM public.pastes_metadata_vw WHERE id = $1;', ['seed_p1']);

      expect(viewRes.rows).toHaveLength(1);
      expect(viewRes.rows[0].id).toBe('seed_p1');
      expect(viewRes.rows[0].has_password).toBe(true);
      expect((viewRes.rows[0] as any).content).toBeUndefined();
      expect((viewRes.rows[0] as any).password_hash).toBeUndefined();
    });

    it('3. Allows standby role to query authorized columns of pastes and tombstones', async () => {
      await fixture.adminClient.query(
        "INSERT INTO public.pastes (id, content, created_at, views_remaining, version) VALUES ('seed_p2', 'public content', 1700000010, 3, 1);"
      );
      await fixture.adminClient.query(
        "INSERT INTO public.sync_tombstones (id, deleted_at, epoch, version) VALUES ('seed_t1', 1700000020, 1, 1);"
      );

      const pasteRes = await fixture.standbyClient.query<{ id: string; content: string }>(
        'SELECT id, content FROM public.pastes WHERE id = $1;',
        ['seed_p2']
      );
      expect(pasteRes.rows[0].content).toBe('public content');

      const tombRes = await fixture.standbyClient.query<{ id: string; deleted_at: string }>(
        'SELECT id, deleted_at FROM public.sync_tombstones WHERE id = $1;',
        ['seed_t1']
      );
      expect(tombRes.rows).toHaveLength(1);
    });

    it('4. Rejects direct query for sensitive columns (password_hash, password_salt) via column grant revocation', async () => {
      await expect(
        fixture.standbyClient.query('SELECT password_hash FROM public.pastes WHERE id = $1;', ['seed_p1'])
      ).rejects.toThrow(/permission denied for (table pastes|column password_hash)/i);

      await expect(
        fixture.standbyClient.query('SELECT password_salt FROM public.pastes WHERE id = $1;', ['seed_p1'])
      ).rejects.toThrow(/permission denied for (table pastes|column password_salt)/i);
    });
  });

  describe('2. Standby Application Role: Database-Level Write Fencing', () => {
    it('5. Engine rejects INSERT into public.pastes by standby role', async () => {
      await expect(
        fixture.standbyClient.query(
          "INSERT INTO public.pastes (id, content, created_at) VALUES ('standby_illegal_1', 'bad', 1700000000);"
        )
      ).rejects.toThrow(/permission denied for table pastes/i);
    });

    it('6. Engine rejects UPDATE on public.pastes by standby role', async () => {
      await expect(
        fixture.standbyClient.query("UPDATE public.pastes SET content = 'modified' WHERE id = 'seed_p1';")
      ).rejects.toThrow(/permission denied for table pastes/i);
    });

    it('7. Engine rejects DELETE from public.pastes by standby role', async () => {
      await expect(
        fixture.standbyClient.query("DELETE FROM public.pastes WHERE id = 'seed_p1';")
      ).rejects.toThrow(/permission denied for table pastes/i);
    });

    it('8. Engine rejects TRUNCATE on public.pastes by standby role', async () => {
      await expect(
        fixture.standbyClient.query('TRUNCATE public.pastes;')
      ).rejects.toThrow(/permission denied for table pastes/i);
    });

    it('9. Engine rejects UPDATE on system_state preventing unauthorized epoch advancement', async () => {
      await expect(
        fixture.standbyClient.query(
          "UPDATE public.system_state SET epoch = 2, status = 'PRIMARY' WHERE id = 1;"
        )
      ).rejects.toThrow(/permission denied for table system_state/i);
    });

    it('10. Engine rejects INSERT on sync_tombstones by standby role', async () => {
      await expect(
        fixture.standbyClient.query(
          "INSERT INTO public.sync_tombstones (id, deleted_at, epoch) VALUES ('t_bad', 1700000000, 1);"
        )
      ).rejects.toThrow(/permission denied for table sync_tombstones/i);
    });

    it('11. Engine rejects DDL (CREATE TABLE) by standby role', async () => {
      await expect(
        fixture.standbyClient.query('CREATE TABLE public.shadow_table (id INT);')
      ).rejects.toThrow(/permission denied for schema public/i);
    });

    it('12. Engine rejects privilege escalation attempts (ALTER ROLE) by standby role', async () => {
      await expect(
        fixture.standbyClient.query('ALTER ROLE txtli_app_standby SUPERUSER;')
      ).rejects.toThrow(/permission denied|must be superuser/i);
    });
  });

  // ===========================================================================
  // 2. Recovery Role (txtli_recovery) Verification
  // ===========================================================================
  describe('3. Recovery Role: Cold-Restore Execution & Bounded Privileges', () => {
    it('13. Successfully restores complete synthetic dataset using txtli_recovery role', async () => {
      // Clear initial system_state row so restore inserts clean snapshot state
      await fixture.adminClient.query('DELETE FROM public.system_state;');

      const dataset = getCleanRestoreDataset();

      const result = await fixture.withRole('txtli_recovery', async (client) => {
        return executeLocalRestore(client, dataset);
      });

      expect(result.success).toBe(true);
      expect(result.restoredCounts.pastes).toBe(2);
      expect(result.restoredCounts.sync_tombstones).toBe(1);
      expect(result.restoredCounts.system_state).toBe(1);

      // Verify row presence via admin client
      const pastes = await fixture.adminClient.query('SELECT id FROM public.pastes;');
      expect(pastes.rows).toHaveLength(2);
    });

    it('14. Atomically rolls back on constraint violation and leaves zero partial rows', async () => {
      // Clear initial system_state row before restore attempt
      await fixture.adminClient.query('DELETE FROM public.system_state;');

      const dataset = getCleanRestoreDataset();
      // Introduce poison pill violating check constraint (status must be PRIMARY, STANDBY, or READONLY)
      (dataset.systemState as any).status = 'INVALID_STATUS';

      await expect(
        fixture.withRole('txtli_recovery', async (client) => {
          return executeLocalRestore(client, dataset);
        })
      ).rejects.toThrow(RestoreExecutionError);

      // Confirm zero pastes were committed
      const pastes = await fixture.adminClient.query('SELECT id FROM public.pastes;');
      expect(pastes.rows).toHaveLength(0);

      // Confirm system state was also rolled back (empty)
      const state = await fixture.adminClient.query<{ status: string }>('SELECT status FROM public.system_state;');
      expect(state.rows).toHaveLength(0);
    });

    it('15. Recovery role is strictly prohibited from UPDATE or DELETE on pastes table', async () => {
      // Seed a row
      await fixture.adminClient.query(
        "INSERT INTO public.pastes (id, content, created_at) VALUES ('rec_p1', 'content', 1700000000);"
      );

      await expect(
        fixture.recoveryClient.query("UPDATE public.pastes SET content = 'evil' WHERE id = 'rec_p1';")
      ).rejects.toThrow(/permission denied for table pastes/i);

      await expect(
        fixture.recoveryClient.query("DELETE FROM public.pastes WHERE id = 'rec_p1';")
      ).rejects.toThrow(/permission denied for table pastes/i);
    });

    it('16. Recovery role is strictly prohibited from TRUNCATE on restorable tables', async () => {
      await expect(
        fixture.recoveryClient.query('TRUNCATE public.pastes;')
      ).rejects.toThrow(/permission denied for table pastes/i);

      await expect(
        fixture.recoveryClient.query('TRUNCATE public.sync_tombstones;')
      ).rejects.toThrow(/permission denied for table sync_tombstones/i);
    });

    it('17. Recovery role is prohibited from DDL and schema modifications', async () => {
      await expect(
        fixture.recoveryClient.query('CREATE TABLE public.recovery_scratch (id INT);')
      ).rejects.toThrow(/permission denied for schema public/i);

      await expect(
        fixture.recoveryClient.query('DROP TABLE public.pastes;')
      ).rejects.toThrow(/must be owner of table pastes/i);
    });
  });

  // ===========================================================================
  // 3. Preflight Profile Separation Verification
  // ===========================================================================
  describe('4. Preflight Profile Discrimination & Fail-Closed Behavior', () => {
    it('18. STANDBY_APPLICATION mode passes cleanly for txtli_app_standby', async () => {
      const res = await fixture.withRole('txtli_app_standby', async (client) => {
        return runTargetCompatibilityPreflight(client, { mode: 'STANDBY_APPLICATION' });
      });

      expect(res.success).toBe(true);
      expect(res.overallStatus).toBe('PASS');
      const privCheck = res.checks.find(c => c.id === 'STANDBY_ROLE_PRIVILEGES');
      expect(privCheck?.status).toBe('PASS');
      expect(privCheck?.diagnostic).toContain('strictly read-only');
    });

    it('19. STANDBY_APPLICATION mode fails closed if executed by a role holding write grants', async () => {
      // Run as recovery role (which has INSERT grants)
      const res = await fixture.withRole('txtli_recovery', async (client) => {
        return runTargetCompatibilityPreflight(client, { mode: 'STANDBY_APPLICATION' });
      });

      expect(res.success).toBe(false);
      expect(res.overallStatus).toBe('FAIL');
      const privCheck = res.checks.find(c => c.id === 'STANDBY_ROLE_PRIVILEGES');
      expect(privCheck?.status).toBe('FAIL');
      expect(privCheck?.diagnostic).toContain('SECURITY FLAW');
      expect(privCheck?.diagnostic).toContain('holds write privileges');
    });

    it('20. RECOVERY_TARGET mode passes cleanly for txtli_recovery', async () => {
      const res = await fixture.withRole('txtli_recovery', async (client) => {
        return runTargetCompatibilityPreflight(client, { mode: 'RECOVERY_TARGET' });
      });

      expect(res.success).toBe(true);
      expect(res.overallStatus).toBe('PASS');
      const privCheck = res.checks.find(c => c.id === 'RESTORE_ROLE_PRIVILEGES');
      expect(privCheck?.status).toBe('PASS');
      expect(privCheck?.diagnostic).toContain('holds required SELECT and INSERT privileges');
    });

    it('21. RECOVERY_TARGET mode fails closed if executed by txtli_app_standby', async () => {
      const res = await fixture.withRole('txtli_app_standby', async (client) => {
        return runTargetCompatibilityPreflight(client, { mode: 'RECOVERY_TARGET' });
      });

      expect(res.success).toBe(false);
      expect(res.overallStatus).toBe('FAIL');
      // Should fail either on missing tables or on missing privileges
      const failedChecks = res.checks.filter(c => c.status === 'FAIL');
      expect(failedChecks.length).toBeGreaterThan(0);
    });

    it('22. executeLocalRestore immediately aborts before BEGIN when standby role attempts restore', async () => {
      const dataset = getCleanRestoreDataset();

      await expect(
        fixture.withRole('txtli_app_standby', async (client) => {
          return executeLocalRestore(client, dataset);
        })
      ).rejects.toThrow(RestoreExecutionError);

      // Verify database remains pristine
      const pastes = await fixture.adminClient.query('SELECT id FROM public.pastes;');
      expect(pastes.rows).toHaveLength(0);
    });
  });
});
