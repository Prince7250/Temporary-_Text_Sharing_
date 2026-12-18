import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  verifyColdRestoreParity,
  serializeCanonicalField,
  serializePastesTable,
  serializeTombstonesTable,
  serializeSystemStateTable,
  computeCanonicalSha256,
  compareOctetStrings,
  ParityReport
} from '../../scripts/dr/cold-restore-parity';
import {
  executeLocalRestore,
  RestoreDataset
} from '../../scripts/dr/cold-restore-engine';
import {
  convertPasteRow,
  convertTombstoneRow,
  convertSystemStateRow
} from '../../scripts/dr/cold-restore-etl';

describe('Local Cold-Restore Parity Verifier (scripts/dr/cold-restore-parity.ts)', () => {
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

  beforeEach(async () => {
    pg = new PGlite();
    await createTestSchema(pg);
  });

  afterEach(async () => {
    if (pg) {
      await pg.close();
    }
  });

  describe('1. Exact Parity Verification', () => {
    it('verifies exact parity across pastes, sync_tombstones, system_state, and metadata view', async () => {
      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({
            id: 'paste_a',
            content: 'Standard content',
            created_at: 1700000000,
            expires_at: 1700086400,
            password_hash: '$argon2id$v=19$hash1',
            password_salt: 'salt1',
            max_views: 10,
            views_remaining: 10,
            version: 1
          }),
          convertPasteRow({
            id: 'paste_b',
            content: 'Unprotected content',
            created_at: 1700000100,
            expires_at: null,
            password_hash: null,
            password_salt: null,
            max_views: null,
            views_remaining: null,
            version: 1
          })
        ],
        tombstones: [
          convertTombstoneRow({
            id: 'tomb_1',
            deleted_at: 1700000200,
            epoch: 1,
            version: 1
          })
        ],
        systemState: convertSystemStateRow({
          id: 1,
          epoch: 1,
          primary_db: 'D1',
          status: 'STANDBY',
          updated_at: 1700000300
        })
      };

      // 1. Restore dataset into PGlite
      const restoreRes = await executeLocalRestore(pg, dataset);
      expect(restoreRes.success).toBe(true);

      // 2. Run parity verification
      const report: ParityReport = await verifyColdRestoreParity(pg, dataset);

      expect(report.success).toBe(true);
      expect(report.totalDifferences).toBe(0);

      // Verify table digests
      expect(report.tables.pastes.digestMatch).toBe(true);
      expect(report.tables.pastes.sourceCount).toBe(2);
      expect(report.tables.pastes.targetCount).toBe(2);

      expect(report.tables.sync_tombstones.digestMatch).toBe(true);
      expect(report.tables.sync_tombstones.sourceCount).toBe(1);
      expect(report.tables.sync_tombstones.targetCount).toBe(1);

      expect(report.tables.system_state.digestMatch).toBe(true);
      expect(report.tables.system_state.sourceCount).toBe(1);
      expect(report.tables.system_state.targetCount).toBe(1);

      // Verify view audit
      expect(report.viewAudit.isSecurityShielded).toBe(true);
      expect(report.viewAudit.exposedForbiddenColumns).toHaveLength(0);
      expect(report.viewAudit.rowCountMatchesPastes).toBe(true);
      expect(report.viewAudit.hasPasswordEvaluationsClean).toBe(true);
    });
  });

  describe('2. Discrepancy Detection: Missing & Unexpected Rows', () => {
    it('detects missing rows in target database', async () => {
      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({ id: 'p1', content: 'c1', created_at: 100 }),
          convertPasteRow({ id: 'p2', content: 'c2', created_at: 200 })
        ],
        tombstones: [],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 300 })
      };

      // Restore only p1, simulate p2 missing in DB
      await executeLocalRestore(pg, {
        pastes: [dataset.pastes![0]],
        tombstones: [],
        systemState: dataset.systemState
      });

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.success).toBe(false);
      expect(report.tables.pastes.digestMatch).toBe(false);
      expect(report.tables.pastes.missingInTarget).toEqual(['p2']);
      expect(report.tables.pastes.unexpectedInTarget).toHaveLength(0);
      expect(report.totalDifferences).toBe(1);
    });

    it('detects unexpected ghost rows in target database', async () => {
      const dataset: RestoreDataset = {
        pastes: [convertPasteRow({ id: 'p1', content: 'c1', created_at: 100 })],
        tombstones: [],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 200 })
      };

      // Restore dataset
      await executeLocalRestore(pg, dataset);

      // Inject unexpected ghost row directly into DB
      await pg.exec("INSERT INTO pastes (id, content, created_at) VALUES ('ghost_paste', 'unrecorded', 300)");

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.success).toBe(false);
      expect(report.tables.pastes.digestMatch).toBe(false);
      expect(report.tables.pastes.unexpectedInTarget).toEqual(['ghost_paste']);
      expect(report.tables.pastes.missingInTarget).toHaveLength(0);
      expect(report.totalDifferences).toBe(1);
    });
  });

  describe('3. Discrepancy Detection: Changed Field Values', () => {
    it('detects modified content, version, and view counts', async () => {
      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({
            id: 'p1',
            content: 'Original content',
            created_at: 100,
            views_remaining: 5,
            version: 1
          })
        ],
        tombstones: [],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 200 })
      };

      await executeLocalRestore(pg, dataset);

      // Mutate target fields in DB
      await pg.exec(`
        UPDATE pastes 
        SET content = 'Tampered content', views_remaining = 4, version = 2
        WHERE id = 'p1'
      `);

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.success).toBe(false);
      expect(report.tables.pastes.digestMatch).toBe(false);
      expect(report.tables.pastes.changedFields).toEqual([
        { id: 'p1', field: 'content', sourceValue: 'Original content', targetValue: 'Tampered content' },
        { id: 'p1', field: 'views_remaining', sourceValue: 5, targetValue: 4 },
        { id: 'p1', field: 'version', sourceValue: 1, targetValue: 2 }
      ]);
      expect(report.totalDifferences).toBe(3);
    });
  });

  describe('4. NULL versus Empty String Distinction', () => {
    it('detects divergence when source has empty string and target has NULL', async () => {
      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({
            id: 'p_empty',
            content: 'c',
            created_at: 100,
            password_hash: '', // Source has empty string
            password_salt: ''
          })
        ],
        tombstones: [],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 200 })
      };

      await executeLocalRestore(pg, dataset);

      // Alter target in DB to NULL
      await pg.exec("UPDATE pastes SET password_hash = NULL WHERE id = 'p_empty'");

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.success).toBe(false);
      expect(report.tables.pastes.digestMatch).toBe(false);
      expect(report.tables.pastes.changedFields).toEqual([
        { id: 'p_empty', field: 'password_hash', sourceValue: '', targetValue: null }
      ]);
    });

    it('matches digests when both source and target have empty strings', async () => {
      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({
            id: 'p_empty_both',
            content: '', // Empty content
            created_at: 100,
            password_hash: '', // Empty hash
            password_salt: ''
          })
        ],
        tombstones: [],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 200 })
      };

      await executeLocalRestore(pg, dataset);

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.success).toBe(true);
      expect(report.tables.pastes.digestMatch).toBe(true);
      expect(report.tables.pastes.changedFields).toHaveLength(0);
    });
  });

  describe('5. Unicode and Multi-Byte Content Parity', () => {
    it('guarantees byte-exact serialization and digest match for complex Unicode', async () => {
      const unicodeContent = '🔥 Txtli Parity: 日本語テキスト, اللغة العربية, 🚀🌍, quotes: "hello" \'world\'';
      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({
            id: 'p_unicode_1',
            content: unicodeContent,
            created_at: 1700000000,
            password_hash: 'ハッシュ',
            password_salt: 'ソルト'
          })
        ],
        tombstones: [],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 200 })
      };

      await executeLocalRestore(pg, dataset);

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.success).toBe(true);
      expect(report.tables.pastes.digestMatch).toBe(true);
    });
  });

  describe('6. Tombstones & System State Parity Divergence', () => {
    it('detects tombstone epoch and deletion timestamp mismatches', async () => {
      const dataset: RestoreDataset = {
        pastes: [],
        tombstones: [
          convertTombstoneRow({ id: 't1', deleted_at: 1000, epoch: 1, version: 1 })
        ],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 200 })
      };

      await executeLocalRestore(pg, dataset);

      // Alter tombstone in DB
      await pg.exec("UPDATE sync_tombstones SET deleted_at = 2000, epoch = 2 WHERE id = 't1'");

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.success).toBe(false);
      expect(report.tables.sync_tombstones.digestMatch).toBe(false);
      expect(report.tables.sync_tombstones.changedFields).toEqual([
        { id: 't1', field: 'deleted_at', sourceValue: 1000, targetValue: 2000 },
        { id: 't1', field: 'epoch', sourceValue: 1, targetValue: 2 }
      ]);
    });

    it('detects system_state authority status mismatch', async () => {
      const dataset: RestoreDataset = {
        pastes: [],
        tombstones: [],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 200 })
      };

      await executeLocalRestore(pg, dataset);

      // Alter status in DB to PRIMARY
      await pg.exec("UPDATE system_state SET status = 'PRIMARY' WHERE id = 1");

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.success).toBe(false);
      expect(report.tables.system_state.digestMatch).toBe(false);
      expect(report.tables.system_state.changedFields).toEqual([
        { id: '1', field: 'status', sourceValue: 'STANDBY', targetValue: 'PRIMARY' }
      ]);
    });
  });

  describe('7. Canonical Serialization Rules & Determinism', () => {
    it('formats fields injectively and delimiter-safely', () => {
      expect(serializeCanonicalField(null, 'test')).toBe('N;');
      expect(serializeCanonicalField(0, 'test')).toBe('I:0;');
      expect(serializeCanonicalField(1700000000, 'test')).toBe('I:1700000000;');
      expect(serializeCanonicalField('', 'test')).toBe('S:0:;');
      expect(serializeCanonicalField('N;', 'test')).toBe('S:2:N;;');
      expect(serializeCanonicalField('🔥', 'test')).toBe('S:4:🔥;'); // UTF-8 byte count = 4
    });

    it('rejects invalid serialization inputs', () => {
      expect(() => serializeCanonicalField(NaN, 'test')).toThrow(/non-finite number/);
      expect(() => serializeCanonicalField(Infinity, 'test')).toThrow(/non-finite number/);
      expect(() => serializeCanonicalField({} as any, 'test')).toThrow(/Unsupported type/);
    });

    it('guarantees identical SHA-256 digest regardless of source row insertion order', () => {
      const row1 = convertPasteRow({ id: 'b_paste', content: 'b', created_at: 200 });
      const row2 = convertPasteRow({ id: 'a_paste', content: 'a', created_at: 100 });
      const row3 = convertPasteRow({ id: 'c_paste', content: 'c', created_at: 300 });

      // Order 1: [row1, row2, row3]
      const stream1 = serializePastesTable([row1, row2, row3]);
      const digest1 = computeCanonicalSha256(stream1);

      // Order 2: [row3, row1, row2]
      const stream2 = serializePastesTable([row3, row1, row2]);
      const digest2 = computeCanonicalSha256(stream2);

      expect(stream1).toBe(stream2);
      expect(digest1).toBe(digest2);
    });

    it('compares octet strings correctly using raw byte values', () => {
      expect(compareOctetStrings('a', 'b')).toBeLessThan(0);
      expect(compareOctetStrings('b', 'a')).toBeGreaterThan(0);
      expect(compareOctetStrings('abc', 'abc')).toBe(0);
    });
  });

  describe('8. Metadata View Security & Column Audit', () => {
    it('verifies that pastes_metadata_vw exposes only permitted columns and shields secrets', async () => {
      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({
            id: 'secret_paste',
            content: 'HIGHLY_CONFIDENTIAL_CONTENT',
            created_at: 100,
            password_hash: '$argon$hash',
            password_salt: 'secret_salt'
          })
        ],
        tombstones: [],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 200 })
      };

      await executeLocalRestore(pg, dataset);

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.viewAudit.isSecurityShielded).toBe(true);
      expect(report.viewAudit.exposedForbiddenColumns).toHaveLength(0);
      expect(report.viewAudit.columns).toEqual([
        'id',
        'version',
        'views_remaining',
        'expires_at',
        'has_password'
      ]);
      expect(report.viewAudit.hasPasswordEvaluationsClean).toBe(true);
    });

    it('detects divergence if has_password evaluation in view is corrupted', async () => {
      // Create a corrupted view where has_password always returns false
      await pg.exec(`
        DROP VIEW pastes_metadata_vw;
        CREATE VIEW pastes_metadata_vw AS
        SELECT id, version, views_remaining, expires_at, FALSE AS has_password
        FROM pastes;
      `);

      const dataset: RestoreDataset = {
        pastes: [
          convertPasteRow({
            id: 'password_paste',
            content: 'content',
            created_at: 100,
            password_hash: 'valid_hash' // has_password should be true
          })
        ],
        tombstones: [],
        systemState: convertSystemStateRow({ id: 1, epoch: 1, primary_db: 'D1', status: 'STANDBY', updated_at: 200 })
      };

      await executeLocalRestore(pg, dataset);

      const report = await verifyColdRestoreParity(pg, dataset);
      expect(report.success).toBe(false);
      expect(report.viewAudit.hasPasswordEvaluationsClean).toBe(false);
      expect(report.viewAudit.mismatchedPasswordRows).toEqual(['password_paste']);
    });
  });

});
