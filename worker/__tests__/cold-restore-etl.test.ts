import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  convertPasteRow,
  convertTombstoneRow,
  convertSystemStateRow,
  convertPasteDataset,
  convertTombstoneDataset,
  convertSystemStateDataset,
  buildPasteInsert,
  buildTombstoneInsert,
  buildSystemStateInsert,
  assertRestorableTable,
  isRestorableTable,
  EtlValidationError
} from '../../scripts/dr/cold-restore-etl';

describe('Cold-Restore ETL Translation Engine (scripts/dr/cold-restore-etl.ts)', () => {

  describe('1. Normal Value Conversions', () => {
    it('converts a fully populated paste row', () => {
      const raw = {
        id: 'paste_full_1',
        content: 'encrypted_payload_data',
        created_at: 1700000000,
        expires_at: 1700086400,
        password_hash: '$argon2id$v=19$m=65536,t=3,p=4$abc',
        password_salt: 'salt_12345',
        max_views: 10,
        views_remaining: 5,
        version: 2
      };

      const result = convertPasteRow(raw);
      expect(result).toEqual({
        id: 'paste_full_1',
        content: 'encrypted_payload_data',
        created_at: 1700000000,
        expires_at: 1700086400,
        password_hash: '$argon2id$v=19$m=65536,t=3,p=4$abc',
        password_salt: 'salt_12345',
        max_views: 10,
        views_remaining: 5,
        version: 2
      });
    });

    it('converts a minimal paste row with nullable defaults', () => {
      const raw = {
        id: 'paste_min_1',
        content: 'plain text content',
        created_at: 1700000000
      };

      const result = convertPasteRow(raw);
      expect(result).toEqual({
        id: 'paste_min_1',
        content: 'plain text content',
        created_at: 1700000000,
        expires_at: null,
        password_hash: null,
        password_salt: null,
        max_views: null,
        views_remaining: null,
        version: 1 // Defaults to 1 per migration 0008
      });
    });

    it('converts a tombstone row with explicit epoch and version', () => {
      const raw = {
        id: 'tomb_1',
        deleted_at: 1700001000,
        epoch: 1,
        version: 3
      };

      const result = convertTombstoneRow(raw);
      expect(result).toEqual({
        id: 'tomb_1',
        deleted_at: 1700001000,
        epoch: 1,
        version: 3
      });
    });

    it('converts a tombstone row with null epoch and default version', () => {
      const raw = {
        id: 'tomb_2',
        deleted_at: 1700002000
      };

      const result = convertTombstoneRow(raw);
      expect(result).toEqual({
        id: 'tomb_2',
        deleted_at: 1700002000,
        epoch: null,
        version: 1
      });
    });

    it('converts a valid system_state row', () => {
      const raw = {
        id: 1,
        epoch: 1,
        primary_db: 'D1',
        status: 'PRIMARY',
        updated_at: 1700000000
      };

      const result = convertSystemStateRow(raw);
      expect(result).toEqual({
        id: 1,
        epoch: 1,
        primary_db: 'D1',
        status: 'PRIMARY',
        updated_at: 1700000000
      });
    });

    it('converts batch datasets cleanly', () => {
      const pastes = convertPasteDataset([
        { id: 'p1', content: 'c1', created_at: 100 },
        { id: 'p2', content: 'c2', created_at: 200 }
      ]);
      expect(pastes).toHaveLength(2);
      expect(pastes[0].id).toBe('p1');
      expect(pastes[1].id).toBe('p2');

      const tombstones = convertTombstoneDataset([
        { id: 't1', deleted_at: 300 }
      ]);
      expect(tombstones).toHaveLength(1);
      expect(tombstones[0].id).toBe('t1');

      const states = convertSystemStateDataset([
        { id: 1, epoch: 1, primary_db: 'POSTGRES', status: 'STANDBY', updated_at: 400 }
      ]);
      expect(states).toHaveLength(1);
      expect(states[0].status).toBe('STANDBY');
    });
  });

  describe('2. NULL versus Empty String Preservation', () => {
    it('preserves empty string for content without coercing to null', () => {
      const result = convertPasteRow({
        id: 'paste_empty_content',
        content: '',
        created_at: 1700000000
      });
      expect(result.content).toBe('');
      expect(result.content).not.toBeNull();
    });

    it('preserves empty string for password_hash without coercing to null', () => {
      const result = convertPasteRow({
        id: 'paste_empty_hash',
        content: 'test',
        created_at: 1700000000,
        password_hash: '',
        password_salt: ''
      });
      expect(result.password_hash).toBe('');
      expect(result.password_hash).not.toBeNull();
      expect(result.password_salt).toBe('');
      expect(result.password_salt).not.toBeNull();
    });

    it('preserves null for password_hash and password_salt', () => {
      const result = convertPasteRow({
        id: 'paste_null_hash',
        content: 'test',
        created_at: 1700000000,
        password_hash: null,
        password_salt: null
      });
      expect(result.password_hash).toBeNull();
      expect(result.password_salt).toBeNull();
    });
  });

  describe('3. Unicode & Multi-Byte Content Preservation', () => {
    it('preserves complex UTF-8, emoji, and multi-byte characters', () => {
      const unicodeContent = '🔥 Txtli Paste: 日本語 text, العربية, emoji 🌍🚀, and accents: éàçü';
      const result = convertPasteRow({
        id: 'paste_unicode_1',
        content: unicodeContent,
        created_at: 1700000000
      });
      expect(result.content).toBe(unicodeContent);
    });

    it('preserves control characters and escaped whitespace in content', () => {
      const controlContent = 'Line 1\nLine 2\r\nLine 3\tTabbed "Quoted" \'Single\'';
      const result = convertPasteRow({
        id: 'paste_controls_1',
        content: controlContent,
        created_at: 1700000000
      });
      expect(result.content).toBe(controlContent);
    });
  });

  describe('4. Integer Boundaries & Strict Numeric Parsing', () => {
    it('handles zero timestamps and view counters', () => {
      const result = convertPasteRow({
        id: 'paste_zeroes',
        content: 'test',
        created_at: 0,
        expires_at: 0,
        views_remaining: 0,
        version: 1
      });
      expect(result.created_at).toBe(0);
      expect(result.expires_at).toBe(0);
      expect(result.views_remaining).toBe(0);
    });

    it('handles large integer timestamps up to MAX_SAFE_INTEGER', () => {
      const largeTime = Number.MAX_SAFE_INTEGER;
      const result = convertPasteRow({
        id: 'paste_large',
        content: 'test',
        created_at: largeTime,
        version: 1000000
      });
      expect(result.created_at).toBe(largeTime);
      expect(result.version).toBe(1000000);
    });

    it('parses strictly formatted integer strings', () => {
      const result = convertPasteRow({
        id: 'paste_string_ints',
        content: 'test',
        created_at: '1700000000',
        expires_at: '1700086400',
        max_views: '5',
        views_remaining: '3',
        version: '2'
      });
      expect(result.created_at).toBe(1700000000);
      expect(result.expires_at).toBe(1700086400);
      expect(result.max_views).toBe(5);
      expect(result.views_remaining).toBe(3);
      expect(result.version).toBe(2);
    });
  });

  describe('5. Strict Validation and Rejection of Invalid Booleans', () => {
    it('rejects boolean values for created_at integer field', () => {
      expect(() => {
        convertPasteRow({
          id: 'paste_bad_bool',
          content: 'test',
          created_at: true as any
        });
      }).toThrow(EtlValidationError);

      expect(() => {
        convertPasteRow({
          id: 'paste_bad_bool2',
          content: 'test',
          created_at: false as any
        });
      }).toThrow(EtlValidationError);
    });

    it('rejects boolean values for version integer field', () => {
      expect(() => {
        convertPasteRow({
          id: 'p1',
          content: 'test',
          created_at: 100,
          version: true as any
        });
      }).toThrow(EtlValidationError);
    });

    it('rejects boolean values for views_remaining integer field', () => {
      expect(() => {
        convertPasteRow({
          id: 'p1',
          content: 'test',
          created_at: 100,
          views_remaining: false as any
        });
      }).toThrow(EtlValidationError);
    });

    it('rejects boolean values for text fields (id, content, password_hash)', () => {
      expect(() => {
        convertPasteRow({
          id: true as any,
          content: 'test',
          created_at: 100
        });
      }).toThrow(EtlValidationError);

      expect(() => {
        convertPasteRow({
          id: 'p1',
          content: false as any,
          created_at: 100
        });
      }).toThrow(EtlValidationError);

      expect(() => {
        convertPasteRow({
          id: 'p1',
          content: 'test',
          created_at: 100,
          password_hash: true as any
        });
      }).toThrow(EtlValidationError);
    });
  });

  describe('6. Rejection of Invalid Timestamps and Numbers', () => {
    it('rejects negative timestamps and versions', () => {
      expect(() => {
        convertPasteRow({ id: 'p1', content: 'c', created_at: -1 });
      }).toThrow(EtlValidationError);

      expect(() => {
        convertPasteRow({ id: 'p1', content: 'c', created_at: 100, expires_at: -50 });
      }).toThrow(EtlValidationError);

      expect(() => {
        convertPasteRow({ id: 'p1', content: 'c', created_at: 100, version: 0 });
      }).toThrow(EtlValidationError);

      expect(() => {
        convertPasteRow({ id: 'p1', content: 'c', created_at: 100, version: -1 });
      }).toThrow(EtlValidationError);
    });

    it('rejects float numbers for integer fields', () => {
      expect(() => {
        convertPasteRow({ id: 'p1', content: 'c', created_at: 1700000000.5 });
      }).toThrow(EtlValidationError);

      expect(() => {
        convertPasteRow({ id: 'p1', content: 'c', created_at: 100, version: 1.5 });
      }).toThrow(EtlValidationError);

      expect(() => {
        convertPasteRow({ id: 'p1', content: 'c', created_at: 100, views_remaining: 2.1 });
      }).toThrow(EtlValidationError);
    });

    it('rejects NaN and non-numeric strings', () => {
      expect(() => {
        convertPasteRow({ id: 'p1', content: 'c', created_at: NaN });
      }).toThrow(EtlValidationError);

      expect(() => {
        convertPasteRow({ id: 'p1', content: 'c', created_at: 'not_a_number' });
      }).toThrow(EtlValidationError);
    });
  });

  describe('7. System State Constraint Enforcement', () => {
    it('rejects system_state with id !== 1', () => {
      expect(() => {
        convertSystemStateRow({
          id: 2,
          epoch: 1,
          primary_db: 'D1',
          status: 'PRIMARY',
          updated_at: 100
        });
      }).toThrow(/system_state\.id must be 1/);
    });

    it('rejects invalid primary_db values', () => {
      expect(() => {
        convertSystemStateRow({
          id: 1,
          epoch: 1,
          primary_db: 'SQLITE' as any,
          status: 'PRIMARY',
          updated_at: 100
        });
      }).toThrow(/primary_db must be 'POSTGRES' or 'D1'/);
    });

    it('rejects invalid status values', () => {
      expect(() => {
        convertSystemStateRow({
          id: 1,
          epoch: 1,
          primary_db: 'D1',
          status: 'ACTIVE' as any,
          updated_at: 100
        });
      }).toThrow(/status must be 'PRIMARY', 'STANDBY', or 'READONLY'/);
    });
  });

  describe('8. Table Authorization & sync_outbox Exclusion', () => {
    it('authorizes pastes, sync_tombstones, and system_state', () => {
      expect(isRestorableTable('pastes')).toBe(true);
      expect(isRestorableTable('sync_tombstones')).toBe(true);
      expect(isRestorableTable('system_state')).toBe(true);

      expect(() => assertRestorableTable('pastes')).not.toThrow();
      expect(() => assertRestorableTable('sync_tombstones')).not.toThrow();
      expect(() => assertRestorableTable('system_state')).not.toThrow();
    });

    it('explicitly rejects sync_outbox from restoration', () => {
      expect(isRestorableTable('sync_outbox')).toBe(false);
      expect(() => assertRestorableTable('sync_outbox')).toThrow(
        /Table "sync_outbox" is not authorized for cold-restore/
      );
    });

    it('rejects arbitrary unknown tables', () => {
      expect(isRestorableTable('user_accounts')).toBe(false);
      expect(() => assertRestorableTable('user_accounts')).toThrow(EtlValidationError);
    });
  });

  describe('9. Parameterized Query Builders & Determinism', () => {
    it('builds a valid parameterized insert for pastes', () => {
      const paste = convertPasteRow({
        id: 'p_param_1',
        content: 'content_text',
        created_at: 1700000000,
        expires_at: 1700086400,
        password_hash: 'hash_abc',
        password_salt: 'salt_abc',
        max_views: 5,
        views_remaining: 4,
        version: 1
      });

      const q = buildPasteInsert(paste);
      expect(q.text).toBe(
        'INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)'
      );
      expect(q.values).toEqual([
        'p_param_1',
        'content_text',
        1700000000,
        1700086400,
        'hash_abc',
        'salt_abc',
        5,
        4,
        1
      ]);
    });

    it('builds a valid parameterized insert for tombstones', () => {
      const tombstone = convertTombstoneRow({
        id: 't_param_1',
        deleted_at: 1700005000,
        epoch: 1,
        version: 2
      });

      const q = buildTombstoneInsert(tombstone);
      expect(q.text).toBe(
        'INSERT INTO sync_tombstones (id, deleted_at, epoch, version) VALUES ($1, $2, $3, $4)'
      );
      expect(q.values).toEqual(['t_param_1', 1700005000, 1, 2]);
    });

    it('builds a valid parameterized insert for system_state', () => {
      const state = convertSystemStateRow({
        id: 1,
        epoch: 1,
        primary_db: 'D1',
        status: 'PRIMARY',
        updated_at: 1700000000
      });

      const q = buildSystemStateInsert(state);
      expect(q.text).toBe(
        'INSERT INTO system_state (id, epoch, primary_db, status, updated_at) VALUES ($1, $2, $3, $4, $5)'
      );
      expect(q.values).toEqual([1, 1, 'D1', 'PRIMARY', 1700000000]);
    });

    it('guarantees deterministic output across multiple invocations', () => {
      const input = {
        id: 'deterministic_id',
        content: 'same_content',
        created_at: 1700000000,
        version: 1
      };

      const out1 = convertPasteRow(input);
      const out2 = convertPasteRow(input);
      expect(out1).toEqual(out2);

      const q1 = buildPasteInsert(out1);
      const q2 = buildPasteInsert(out2);
      expect(q1).toEqual(q2);
    });
  });

  describe('10. Disposable PostgreSQL Engine (PGlite) Integration', () => {
    let pg: PGlite;

    it('executes parameterized inserts cleanly in an in-memory PostgreSQL instance', async () => {
      pg = new PGlite();

      // 1. Provision target schema matching scripts/dr/init-postgres.ts and candidate SQL
      await pg.exec(`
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
          id INTEGER PRIMARY KEY,
          epoch INTEGER NOT NULL,
          primary_db TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE VIEW pastes_metadata_vw AS
        SELECT id, version, views_remaining, expires_at, (password_hash IS NOT NULL) AS has_password
        FROM pastes;
      `);

      // 2. Convert and insert test pastes
      const p1 = convertPasteRow({
        id: 'pg_paste_1',
        content: 'Hello 🌍 PGlite',
        created_at: 1700000000,
        expires_at: null,
        password_hash: '$argon$hash',
        password_salt: 'salt1',
        max_views: 10,
        views_remaining: 10,
        version: 1
      });

      const p2 = convertPasteRow({
        id: 'pg_paste_2',
        content: '', // Empty string preservation
        created_at: 1700000100,
        expires_at: 1700086400,
        password_hash: null, // Null hash -> has_password should be false
        password_salt: null,
        max_views: null,
        views_remaining: null,
        version: 2
      });

      const insertQ1 = buildPasteInsert(p1);
      const insertQ2 = buildPasteInsert(p2);

      await pg.query(insertQ1.text, insertQ1.values);
      await pg.query(insertQ2.text, insertQ2.values);

      // 3. Convert and insert test tombstone
      const tomb = convertTombstoneRow({
        id: 'pg_tomb_1',
        deleted_at: 1700000200,
        epoch: 1,
        version: 1
      });
      const insertTomb = buildTombstoneInsert(tomb);
      await pg.query(insertTomb.text, insertTomb.values);

      // 4. Convert and insert test system_state
      const state = convertSystemStateRow({
        id: 1,
        epoch: 1,
        primary_db: 'D1',
        status: 'PRIMARY',
        updated_at: 1700000300
      });
      const insertState = buildSystemStateInsert(state);
      await pg.query(insertState.text, insertState.values);

      // 5. Query and verify table data
      const pastesRes = await pg.query<{
        id: string;
        content: string;
        password_hash: string | null;
        version: number;
      }>('SELECT id, content, password_hash, version FROM pastes ORDER BY id ASC');

      expect(pastesRes.rows).toHaveLength(2);
      expect(pastesRes.rows[0].id).toBe('pg_paste_1');
      expect(pastesRes.rows[0].content).toBe('Hello 🌍 PGlite');
      expect(pastesRes.rows[0].password_hash).toBe('$argon$hash');

      expect(pastesRes.rows[1].id).toBe('pg_paste_2');
      expect(pastesRes.rows[1].content).toBe(''); // Empty string preserved in DB
      expect(pastesRes.rows[1].password_hash).toBeNull(); // Null preserved in DB

      // 6. Query and verify pastes_metadata_vw view behavior
      const viewRes = await pg.query<{
        id: string;
        version: number;
        has_password: boolean;
      }>('SELECT id, version, has_password FROM pastes_metadata_vw ORDER BY id ASC');

      expect(viewRes.rows).toHaveLength(2);
      expect(viewRes.rows[0].id).toBe('pg_paste_1');
      expect(viewRes.rows[0].has_password).toBe(true); // Derived boolean in view
      expect(viewRes.rows[1].id).toBe('pg_paste_2');
      expect(viewRes.rows[1].has_password).toBe(false); // Derived boolean in view

      // 7. Query and verify sync_tombstones and system_state
      const tombRes = await pg.query<{ id: string; deleted_at: number; epoch: number }>(
        'SELECT id, deleted_at, epoch FROM sync_tombstones'
      );
      expect(tombRes.rows).toHaveLength(1);
      expect(tombRes.rows[0].id).toBe('pg_tomb_1');
      expect(tombRes.rows[0].deleted_at).toBe(1700000200);

      const stateRes = await pg.query<{ id: number; primary_db: string; status: string }>(
        'SELECT id, primary_db, status FROM system_state WHERE id = 1'
      );
      expect(stateRes.rows).toHaveLength(1);
      expect(stateRes.rows[0].primary_db).toBe('D1');
      expect(stateRes.rows[0].status).toBe('PRIMARY');

      await pg.close();
    });
  });

});
