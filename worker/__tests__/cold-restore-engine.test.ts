import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  executeLocalRestore,
  validateDatasetAllowlist,
  RestoreExecutionError,
  RestoreDataset
} from '../../scripts/dr/cold-restore-engine';
import {
  convertPasteRow,
  convertTombstoneRow,
  convertSystemStateRow
} from '../../scripts/dr/cold-restore-etl';

describe('Local Cold-Restore Engine (scripts/dr/cold-restore-engine.ts)', () => {
  let pg: PGlite;

  async function createTestSchema(client: PGlite): Promise<void> {
    await client.exec(`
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
        primary_db TEXT NOT NULL CHECK (primary_db IN ('POSTGRES', 'D1')),
        status TEXT NOT NULL CHECK (status IN ('PRIMARY', 'STANDBY', 'READONLY')),
        updated_at INTEGER NOT NULL
      );

      CREATE VIEW pastes_metadata_vw AS
      SELECT id, version, views_remaining, expires_at, (password_hash IS NOT NULL) AS has_password
      FROM pastes;
    `);
  }

  async function createBigintTestSchema(client: PGlite): Promise<void> {
    await client.exec(`
      CREATE TABLE pastes (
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

      CREATE TABLE sync_tombstones (
        id TEXT PRIMARY KEY,
        deleted_at BIGINT NOT NULL,
        epoch INT,
        version INT NOT NULL DEFAULT 1
      );

      CREATE TABLE system_state (
        id INT PRIMARY KEY CHECK (id = 1),
        epoch INT NOT NULL,
        primary_db TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at BIGINT NOT NULL
      );

      CREATE VIEW pastes_metadata_vw AS
      SELECT id, version, views_remaining, expires_at, (password_hash IS NOT NULL) AS has_password
      FROM pastes;
    `);
  }

  beforeEach(async () => {
    pg = new PGlite();
  });

  afterEach(async () => {
    if (pg) {
      await pg.close();
    }
  });

  describe('1. Successful Restoration of Full Dataset', () => {
    it('restores pastes, tombstones, and system_state atomically', async () => {
      await createTestSchema(pg);

      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({
            id: 'paste_1',
            content: 'First Paste Content',
            created_at: 1700000000,
            expires_at: null,
            password_hash: null,
            password_salt: null,
            max_views: 5,
            views_remaining: 5,
            version: 1
          }),
          convertPasteRow({
            id: 'paste_2',
            content: 'Second Secret Paste',
            created_at: 1700000100,
            expires_at: 1700086400,
            password_hash: '$argon2id$v=19$hash123',
            password_salt: 'salt123',
            max_views: null,
            views_remaining: null,
            version: 2
          }),
          convertPasteRow({
            id: 'paste_3',
            content: '', // Empty string preserved
            created_at: 1700000200,
            password_hash: '', // Empty string preserved
            password_salt: ''
          })
        ],
        tombstones: [
          convertTombstoneRow({
            id: 'tomb_1',
            deleted_at: 1700000300,
            epoch: 1,
            version: 1
          }),
          convertTombstoneRow({
            id: 'tomb_2',
            deleted_at: 1700000400,
            epoch: null,
            version: 2
          })
        ],
        systemState: convertSystemStateRow({
          id: 1,
          epoch: 1,
          primary_db: 'D1',
          status: 'STANDBY',
          updated_at: 1700000500
        })
      };

      const result = await executeLocalRestore(pg, dataset);

      expect(result.success).toBe(true);
      expect(result.restoredCounts).toEqual({
        pastes: 3,
        sync_tombstones: 2,
        system_state: 1
      });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);

      // Verify row persistence
      const pastes = await pg.query<{ id: string; content: string; password_hash: string | null }>(
        'SELECT id, content, password_hash FROM pastes ORDER BY id ASC'
      );
      expect(pastes.rows).toHaveLength(3);
      expect(pastes.rows[0].id).toBe('paste_1');
      expect(pastes.rows[1].id).toBe('paste_2');
      expect(pastes.rows[2].id).toBe('paste_3');
      expect(pastes.rows[2].content).toBe('');
      expect(pastes.rows[2].password_hash).toBe('');

      // Verify view projection and derived boolean
      const viewRows = await pg.query<{ id: string; has_password: boolean }>(
        'SELECT id, has_password FROM pastes_metadata_vw ORDER BY id ASC'
      );
      expect(viewRows.rows).toHaveLength(3);
      expect(viewRows.rows[0].has_password).toBe(false);
      expect(viewRows.rows[1].has_password).toBe(true);
      expect(viewRows.rows[2].has_password).toBe(true); // Non-null empty string counts as has_password

      // Verify tombstones
      const tombstones = await pg.query<{ id: string; epoch: number | null }>(
        'SELECT id, epoch FROM sync_tombstones ORDER BY id ASC'
      );
      expect(tombstones.rows).toHaveLength(2);
      expect(tombstones.rows[0].epoch).toBe(1);
      expect(tombstones.rows[1].epoch).toBeNull();

      // Verify system_state
      const state = await pg.query<{ id: number; primary_db: string; status: string }>(
        'SELECT id, primary_db, status FROM system_state WHERE id = 1'
      );
      expect(state.rows).toHaveLength(1);
      expect(state.rows[0].primary_db).toBe('D1');
      expect(state.rows[0].status).toBe('STANDBY');
    });
  });

  describe('2. Empty Datasets', () => {
    it('restores successfully when pastes and tombstones are empty arrays with valid system_state', async () => {
      await createTestSchema(pg);

      const dataset: RestoreDataset = {
        pastes: [],
        tombstones: [],
        systemState: convertSystemStateRow({
          id: 1,
          epoch: 1,
          primary_db: 'D1',
          status: 'STANDBY',
          updated_at: 1700000000
        })
      };

      const result = await executeLocalRestore(pg, dataset);
      expect(result.success).toBe(true);
      expect(result.restoredCounts).toEqual({
        pastes: 0,
        sync_tombstones: 0,
        system_state: 1
      });

      const pastesCount = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
      expect(Number(pastesCount.rows[0].count)).toBe(0);
    });

    it('restores completely empty dataset when requireSystemState is false', async () => {
      await createTestSchema(pg);

      const dataset: RestoreDataset = {
        pastes: [],
        tombstones: []
      };

      const result = await executeLocalRestore(pg, dataset, { requireSystemState: false });
      expect(result.success).toBe(true);
      expect(result.restoredCounts).toEqual({
        pastes: 0,
        sync_tombstones: 0,
        system_state: 0
      });
    });
  });

  describe('3. Duplicate Primary Key Handling & Atomic Rollback', () => {
    it('rolls back all insertions if input dataset contains duplicate paste IDs', async () => {
      await createTestSchema(pg);

      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({ id: 'p_dup', content: 'First entry', created_at: 100 }),
          convertPasteRow({ id: 'p_other', content: 'Second entry', created_at: 200 }),
          convertPasteRow({ id: 'p_dup', content: 'Duplicate entry', created_at: 300 })
        ],
        tombstones: [
          convertTombstoneRow({ id: 't1', deleted_at: 400 })
        ],
        systemState: convertSystemStateRow({
          id: 1,
          epoch: 1,
          primary_db: 'D1',
          status: 'STANDBY',
          updated_at: 500
        })
      };

      await expect(executeLocalRestore(pg, dataset)).rejects.toThrow(RestoreExecutionError);

      // Verify that transaction rollback left zero partial data
      const pastesCount = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
      expect(Number(pastesCount.rows[0].count)).toBe(0);

      const tombstonesCount = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM sync_tombstones');
      expect(Number(tombstonesCount.rows[0].count)).toBe(0);

      const stateCount = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM system_state');
      expect(Number(stateCount.rows[0].count)).toBe(0);
    });

    it('rolls back and preserves pre-existing rows if restore collides with existing data', async () => {
      await createTestSchema(pg);

      // Pre-seed an existing row
      await pg.exec(`
        INSERT INTO pastes (id, content, created_at, version)
        VALUES ('preexisting_paste', 'Existing content', 1000, 1);
      `);

      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({ id: 'new_paste_1', content: 'New 1', created_at: 2000 }),
          convertPasteRow({ id: 'preexisting_paste', content: 'Colliding', created_at: 3000 })
        ]
      };

      await expect(executeLocalRestore(pg, dataset, { requireSystemState: false })).rejects.toThrow(RestoreExecutionError);

      // Pre-existing row is still there, and new_paste_1 was rolled back
      const pastes = await pg.query<{ id: string }>('SELECT id FROM pastes ORDER BY id ASC');
      expect(pastes.rows).toHaveLength(1);
      expect(pastes.rows[0].id).toBe('preexisting_paste');
    });
  });

  describe('4. Constraint Violations & Invalid Rows', () => {
    it('rolls back if system_state check constraint is violated', async () => {
      await createTestSchema(pg);

      const invalidState = {
        id: 1 as 1,
        epoch: 1,
        primary_db: 'INVALID_DB' as any,
        status: 'STANDBY' as const,
        updated_at: 100
      };

      const dataset: RestoreDataset = {
        pastes: [convertPasteRow({ id: 'p1', content: 'c', created_at: 100 })],
        systemState: invalidState
      };

      await expect(executeLocalRestore(pg, dataset)).rejects.toThrow(RestoreExecutionError);

      const count = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
      expect(Number(count.rows[0].count)).toBe(0);
    });
  });

  describe('5. Retry Behavior Without TRUNCATE', () => {
    it('allows clean retry after a failed restore once dataset is corrected without calling TRUNCATE', async () => {
      await createTestSchema(pg);

      // Attempt 1: Poisoned dataset with duplicate key
      const poisonedDataset: RestoreDataset = {
        pastes: [
          convertPasteRow({ id: 'p1', content: 'c1', created_at: 100 }),
          convertPasteRow({ id: 'p1', content: 'c1 duplicate', created_at: 100 })
        ]
      };

      await expect(executeLocalRestore(pg, poisonedDataset, { requireSystemState: false })).rejects.toThrow(RestoreExecutionError);

      // Verify DB has 0 rows
      const check1 = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
      expect(Number(check1.rows[0].count)).toBe(0);

      // Attempt 2: Corrected dataset applied to the exact same database instance without TRUNCATE
      const correctedDataset: RestoreDataset = {
        pastes: [
          convertPasteRow({ id: 'p1', content: 'c1', created_at: 100 }),
          convertPasteRow({ id: 'p2', content: 'c2', created_at: 200 })
        ]
      };

      const result = await executeLocalRestore(pg, correctedDataset, { requireSystemState: false });
      expect(result.success).toBe(true);
      expect(result.restoredCounts.pastes).toBe(2);

      const check2 = await pg.query<{ count: string }>('SELECT count(*)::text as count FROM pastes');
      expect(Number(check2.rows[0].count)).toBe(2);
    });
  });

  describe('6. Table Allowlisting & Exclusion of sync_outbox', () => {
    it('strictly forbids sync_outbox from restore dataset', async () => {
      await createTestSchema(pg);

      const unauthorizedDataset: RestoreDataset = {
        pastes: [],
        sync_outbox: [{ sequence_id: 1, operation: 'CREATE' }]
      };

      await expect(executeLocalRestore(pg, unauthorizedDataset)).rejects.toThrow(
        /Unauthorized table "sync_outbox" in restore dataset/
      );
    });

    it('strictly forbids arbitrary unknown tables', () => {
      expect(() => {
        validateDatasetAllowlist({
          pastes: [],
          arbitrary_table: []
        });
      }).toThrow(/Unauthorized table "arbitrary_table"/);
    });
  });

  describe('7. BIGINT vs INTEGER Schema Compatibility', () => {
    it('restores cleanly into target schema using BIGINT timestamp columns', async () => {
      await createBigintTestSchema(pg);

      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({
            id: 'bigint_paste_1',
            content: 'Testing BIGINT column support',
            created_at: 1700000000,
            expires_at: 1700086400,
            version: 1
          })
        ],
        tombstones: [
          convertTombstoneRow({
            id: 'bigint_tomb_1',
            deleted_at: 1700000500,
            epoch: 1,
            version: 1
          })
        ],
        systemState: convertSystemStateRow({
          id: 1,
          epoch: 1,
          primary_db: 'D1',
          status: 'STANDBY',
          updated_at: 1700000600
        })
      };

      const result = await executeLocalRestore(pg, dataset);
      expect(result.success).toBe(true);
      expect(result.restoredCounts).toEqual({
        pastes: 1,
        sync_tombstones: 1,
        system_state: 1
      });

      const pastes = await pg.query<{ id: string; created_at: string | number }>(
        'SELECT id, created_at FROM pastes WHERE id = $1',
        ['bigint_paste_1']
      );
      expect(pastes.rows).toHaveLength(1);
      expect(Number(pastes.rows[0].created_at)).toBe(1700000000);
    });
  });

});
