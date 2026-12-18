import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  cleanOutboxBatch,
  cleanOutboxUntilExhausted,
  initializeOutboxSchema,
  getOutboxStatusCounts,
  assertLocalTestDatabase,
  OutboxCleanupError,
  OutboxCleanupValidationError,
  DEFAULT_CLEANUP_BATCH_LIMIT,
  MAX_CLEANUP_BATCH_LIMIT
} from '../../scripts/dr/outbox-cleanup';

describe('Local Outbox Cleanup Prototype (Hardened)', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    initializeOutboxSchema(db);
  });

  afterEach(() => {
    if (db) {
      db.close();
    }
  });

  function seedRow(row: {
    sequence_id?: number;
    operation?: string;
    paste_id: string;
    payload?: string;
    epoch?: number;
    version?: number;
    created_at: number;
    status: string;
    locked_at?: number | null;
    retry_count?: number;
  }): void {
    if (row.sequence_id !== undefined) {
      db.prepare(`
        INSERT INTO sync_outbox (sequence_id, operation, paste_id, payload, epoch, version, created_at, status, locked_at, retry_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        row.sequence_id,
        row.operation ?? 'CREATE',
        row.paste_id,
        row.payload ?? '{}',
        row.epoch ?? 1,
        row.version ?? 1,
        row.created_at,
        row.status,
        row.locked_at ?? null,
        row.retry_count ?? 0
      );
    } else {
      db.prepare(`
        INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at, status, locked_at, retry_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        row.operation ?? 'CREATE',
        row.paste_id,
        row.payload ?? '{}',
        row.epoch ?? 1,
        row.version ?? 1,
        row.created_at,
        row.status,
        row.locked_at ?? null,
        row.retry_count ?? 0
      );
    }
  }

  function getAllRows(): any[] {
    return db.prepare('SELECT * FROM sync_outbox ORDER BY sequence_id ASC').all();
  }

  describe('1. Safety Isolation & Database Target Verification', () => {
    it('1. Rejects execution without explicit safetyMode: LOCAL_SYNTHETIC_ONLY', async () => {
      seedRow({ paste_id: 'p1', created_at: 1000, status: 'DONE' });

      // Omitted safetyMode
      await expect(
        cleanOutboxBatch(db, { cutoffTimestamp: 2000 } as any)
      ).rejects.toThrow(OutboxCleanupValidationError);

      // Invalid safetyMode
      await expect(
        cleanOutboxBatch(db, { cutoffTimestamp: 2000, safetyMode: 'PRODUCTION' } as any)
      ).rejects.toThrow(OutboxCleanupValidationError);

      // Verify no records deleted
      expect(getAllRows()).toHaveLength(1);
    });

    it('2. Rejects simulated production Cloudflare D1 database bindings', async () => {
      // Simulates an unauthorized Cloudflare D1 production database instance
      const fakeProductionD1 = {
        batch: vi.fn(),
        dump: vi.fn(),
        prepare: vi.fn()
      };

      await expect(
        cleanOutboxBatch(fakeProductionD1 as any, {
          cutoffTimestamp: 2000,
          safetyMode: 'LOCAL_SYNTHETIC_ONLY'
        })
      ).rejects.toThrow(/Production D1 database bindings are strictly forbidden/);

      expect(fakeProductionD1.prepare).not.toHaveBeenCalled();
    });

    it('3. Rejects arbitrary unverified database handles', async () => {
      const arbitraryDb = {
        prepare: vi.fn()
      };

      await expect(
        cleanOutboxBatch(arbitraryDb as any, {
          cutoffTimestamp: 2000,
          safetyMode: 'LOCAL_SYNTHETIC_ONLY'
        })
      ).rejects.toThrow(/Database target is not an authorized local test database/);
    });

    it('4. Rejects formerly marked local synthetic mocks and D1-shaped objects', async () => {
      const marker = Symbol.for('txtli.local_sqlite_test_db');
      const arbitrary = { [marker]: true, exec: vi.fn(), prepare: vi.fn() };
      const d1Like = { [marker]: true, batch: vi.fn(), dump: vi.fn(), prepare: vi.fn() };
      for (const target of [arbitrary, d1Like]) {
        await expect(cleanOutboxBatch(target as any, {
          cutoffTimestamp: 2000, safetyMode: 'LOCAL_SYNTHETIC_ONLY'
        })).rejects.toThrow(OutboxCleanupError);
        expect(target.prepare).not.toHaveBeenCalled();
      }
    });

    it('accepts the genuine Node SQLite instance without relying on its constructor name', () => {
      expect(db).toBeInstanceOf(DatabaseSync);
      expect(() => assertLocalTestDatabase(db)).not.toThrow();
      expect(db.prepare('SELECT 1 AS value').get()).toEqual({ value: 1 });
    });

    it('rejects constructor-name, prototype-chain, and method-shape impostors', () => {
      const nameFake = { constructor: { name: 'DatabaseSync' }, exec: vi.fn(), prepare: vi.fn() };
      const prototypeFake = Object.create(DatabaseSync.prototype);
      const methodFake = { exec: vi.fn(), prepare: vi.fn() };
      expect(prototypeFake).toBeInstanceOf(DatabaseSync);
      for (const fake of [nameFake, prototypeFake, methodFake]) {
        expect(() => assertLocalTestDatabase(fake)).toThrow(OutboxCleanupError);
      }
      expect(nameFake.exec).not.toHaveBeenCalled();
      expect(nameFake.prepare).not.toHaveBeenCalled();
      expect(methodFake.exec).not.toHaveBeenCalled();
      expect(methodFake.prepare).not.toHaveBeenCalled();
    });

    it('rejects explicit D1 and Worker-runtime targets', () => {
      class D1Database { batch = vi.fn(); dump = vi.fn(); prepare = vi.fn(); }
      const d1 = new D1Database();
      expect(() => assertLocalTestDatabase(d1)).toThrow(OutboxCleanupError);
      expect(d1.prepare).not.toHaveBeenCalled();

      const prior = Object.getOwnPropertyDescriptor(globalThis, 'WebSocketPair');
      Object.defineProperty(globalThis, 'WebSocketPair', { configurable: true, value: class WebSocketPair {} });
      try {
        expect(() => assertLocalTestDatabase(db)).toThrow(OutboxCleanupError);
      } finally {
        if (prior) Object.defineProperty(globalThis, 'WebSocketPair', prior);
        else Reflect.deleteProperty(globalThis, 'WebSocketPair');
      }
    });
  });

  describe('2. Core Eligibility & Retention Guards', () => {
    it('5. Old DONE record is eligible and safely deleted', async () => {
      seedRow({ paste_id: 'p1', created_at: 1000, status: 'DONE' });

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(1);
      expect(result.deletedSequenceIds).toEqual([1]);
      expect(getAllRows()).toHaveLength(0);
    });

    it('6. Recent DONE record is retained', async () => {
      seedRow({ paste_id: 'p-recent', created_at: 3000, status: 'DONE' });

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(0);
      expect(getAllRows()).toHaveLength(1);
    });

    it('7. PENDING records are retained regardless of age', async () => {
      seedRow({ paste_id: 'p-pending', created_at: 100, status: 'PENDING' });

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(0);

      const counts = await getOutboxStatusCounts(db);
      expect(counts.PENDING).toBe(1);
    });

    it('8. PROCESSING records are retained even when their lease has expired', async () => {
      seedRow({
        paste_id: 'p-expired-lease',
        created_at: 100,
        status: 'PROCESSING',
        locked_at: 150,
        retry_count: 3
      });

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(0);

      const counts = await getOutboxStatusCounts(db);
      expect(counts.PROCESSING).toBe(1);
    });

    it('9. QUARANTINED records are retained regardless of age', async () => {
      seedRow({
        paste_id: 'p-quarantine',
        created_at: 100,
        status: 'QUARANTINED',
        retry_count: 5
      });

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(0);

      const counts = await getOutboxStatusCounts(db);
      expect(counts.QUARANTINED).toBe(1);
    });
  });

  describe('3. Partial Failures, Concurrency, and Re-checking', () => {
    it('10. Failure during candidate selection handles gracefully with zero deletion', async () => {
      seedRow({ paste_id: 'p1', created_at: 1000, status: 'DONE' });

      const originalPrepare = db.prepare.bind(db);
      (db as any).prepare = (sql: string) => {
        if (sql.includes('SELECT sequence_id')) {
          throw new Error('Database disk I/O failure during candidate selection');
        }
        return originalPrepare(sql);
      };

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(false);
      expect(result.deletedCount).toBe(0);
      expect(result.error).toContain('Database disk I/O failure during candidate selection');
    });

    it('11. Failure during deletion handles gracefully with zero records committed', async () => {
      seedRow({ paste_id: 'p1', created_at: 1000, status: 'DONE' });

      const originalPrepare = db.prepare.bind(db);
      (db as any).prepare = (sql: string) => {
        if (sql.includes('DELETE FROM sync_outbox')) {
          throw new Error('Write conflict / lock failure during DELETE');
        }
        return originalPrepare(sql);
      };

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(false);
      expect(result.deletedCount).toBe(0);
      expect(result.error).toContain('Write conflict / lock failure during DELETE');
    });

    it.each([
      ['failed without results', { success: false }],
      ['failed with empty results', { success: false, results: [] }],
      ['missing results', { success: true }],
      ['malformed results', { success: true, results: 'not-an-array' }]
    ])('rejects %s selection without attempting DELETE', async (_name, envelope) => {
      const originalPrepare = db.prepare.bind(db);
      const statements: string[] = [];
      (db as any).prepare = (sql: string) => {
        statements.push(sql);
        if (sql.includes('SELECT sequence_id')) {
          return { bind: () => ({ all: () => envelope }) };
        }
        if (sql.includes('DELETE FROM sync_outbox')) throw new Error('DELETE must not run');
        return originalPrepare(sql);
      };
      await expect(cleanOutboxBatch(db, {
        cutoffTimestamp: 2000, safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      })).rejects.toMatchObject({ code: 'ERR_QUERY_RESULT' });
      expect(statements.some(sql => sql.includes('DELETE FROM sync_outbox'))).toBe(false);
    });

    it('accepts a successful empty selection envelope and rejects a malformed native result', async () => {
      const originalPrepare = db.prepare.bind(db);
      (db as any).prepare = (sql: string) => sql.includes('SELECT sequence_id')
        ? { bind: () => ({ all: () => ({ success: true, results: [] }) }) }
        : originalPrepare(sql);
      const empty = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000, safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });
      expect(empty).toMatchObject({ success: true, candidateCount: 0, deletedCount: 0 });

      (db as any).prepare = (sql: string) => sql.includes('SELECT sequence_id')
        ? { all: () => ({ results: [] }) }
        : originalPrepare(sql);
      await expect(cleanOutboxBatch(db, {
        cutoffTimestamp: 2000, safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      })).rejects.toMatchObject({ code: 'ERR_QUERY_RESULT' });
    });

    it('fails closed when RETURNING is unavailable after an earlier candidate changes', async () => {
      seedRow({ sequence_id: 1, paste_id: 'p1', created_at: 1000, status: 'DONE' });
      seedRow({ sequence_id: 2, paste_id: 'p2', created_at: 1000, status: 'DONE' });
      const originalPrepare = db.prepare.bind(db);
      const statements: string[] = [];
      let selected = false;
      (db as any).prepare = (sql: string) => {
        statements.push(sql);
        if (sql.includes('SELECT sequence_id') && !selected) {
          const stmt = originalPrepare(sql);
          return { all: (...args: any[]) => {
            const rows = stmt.all(...args);
            selected = true;
            originalPrepare("UPDATE sync_outbox SET status = 'PROCESSING' WHERE sequence_id = 1").run();
            return rows;
          } };
        }
        if (sql.includes('DELETE FROM sync_outbox')) {
          return { all: () => { throw new Error('syntax error near RETURNING'); } };
        }
        return originalPrepare(sql);
      };
      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000, safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });
      expect(result).toMatchObject({ success: false, deletedCount: 0, deletedSequenceIds: [] });
      expect(statements.filter(sql => sql.includes('DELETE FROM sync_outbox'))).toHaveLength(1);
      expect(getAllRows().map(row => [row.sequence_id, row.status]))
        .toEqual([[1, 'PROCESSING'], [2, 'DONE']]);
    });

    it('12. Deletion rechecks status = DONE: concurrent status transition spares the modified row', async () => {
      // Seed 3 eligible records
      seedRow({ sequence_id: 1, paste_id: 'p1', created_at: 1000, status: 'DONE' });
      seedRow({ sequence_id: 2, paste_id: 'p2', created_at: 1000, status: 'DONE' });
      seedRow({ sequence_id: 3, paste_id: 'p3', created_at: 1000, status: 'DONE' });

      // Wrap db.prepare to simulate a concurrent sweeper lease claiming sequence_id 2
      // right between candidate selection and deletion
      const originalPrepare = db.prepare.bind(db);
      let selectExecuted = false;

      (db as any).prepare = (sql: string) => {
        const stmt = originalPrepare(sql);
        if (sql.includes('SELECT sequence_id') && !selectExecuted) {
          const originalAll = stmt.all.bind(stmt);
          stmt.all = (...args: any[]) => {
            const rows = originalAll(...args);
            selectExecuted = true;
            // Concurrently change row 2 to PROCESSING before DELETE executes!
            originalPrepare("UPDATE sync_outbox SET status = 'PROCESSING' WHERE sequence_id = 2").run();
            return rows;
          };
        }
        return stmt;
      };

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(true);
      expect(result.candidateCount).toBe(3);
      expect(result.deletedCount).toBe(2); // Only rows 1 and 3 were deleted!
      expect(result.divergenceDetected).toBe(true);
      expect(result.deletedSequenceIds).toEqual([1, 3]);

      // Verify row 2 survived deletion because its status was no longer 'DONE'
      const remaining = getAllRows();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].sequence_id).toBe(2);
      expect(remaining[0].status).toBe('PROCESSING');
    });

    it('13. Deletion rechecks age cutoff: concurrent timestamp update spares the row', async () => {
      seedRow({ sequence_id: 1, paste_id: 'p1', created_at: 1000, status: 'DONE' });
      seedRow({ sequence_id: 2, paste_id: 'p2', created_at: 1000, status: 'DONE' });

      const originalPrepare = db.prepare.bind(db);
      let selectExecuted = false;

      (db as any).prepare = (sql: string) => {
        const stmt = originalPrepare(sql);
        if (sql.includes('SELECT sequence_id') && !selectExecuted) {
          const originalAll = stmt.all.bind(stmt);
          stmt.all = (...args: any[]) => {
            const rows = originalAll(...args);
            selectExecuted = true;
            // Concurrently update row 2's timestamp beyond the cutoff
            originalPrepare("UPDATE sync_outbox SET created_at = 3000 WHERE sequence_id = 2").run();
            return rows;
          };
        }
        return stmt;
      };

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(true);
      expect(result.candidateCount).toBe(2);
      expect(result.deletedCount).toBe(1); // Only row 1 deleted
      expect(result.divergenceDetected).toBe(true);
      expect(result.deletedSequenceIds).toEqual([1]);

      const remaining = getAllRows();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].sequence_id).toBe(2);
      expect(remaining[0].created_at).toBe(3000);
    });

    it('14. Repeated execution after partial failure recovers cleanly', async () => {
      seedRow({ sequence_id: 1, paste_id: 'p1', created_at: 1000, status: 'DONE' });
      seedRow({ sequence_id: 2, paste_id: 'p2', created_at: 1000, status: 'DONE' });

      // Run 1: Intercepted failure during deletion
      const originalPrepare = db.prepare.bind(db);
      let failOnce = true;

      (db as any).prepare = (sql: string) => {
        if (sql.includes('DELETE FROM sync_outbox') && failOnce) {
          failOnce = false;
          throw new Error('Simulated transient lock collision');
        }
        return originalPrepare(sql);
      };

      const run1 = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });
      expect(run1.success).toBe(false);
      expect(run1.deletedCount).toBe(0);

      // Verify all rows remain intact after failure
      expect(getAllRows()).toHaveLength(2);

      // Run 2: Clean retry succeeds and prunes both rows
      (db as any).prepare = originalPrepare;
      const run2 = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });
      expect(run2.success).toBe(true);
      expect(run2.deletedCount).toBe(2);
      expect(getAllRows()).toHaveLength(0);
    });
  });

  describe('4. Bounded Execution & Multi-Batch Iteration', () => {
    it('15. A batch never deletes more than its configured batch limit in FIFO order', async () => {
      for (let i = 1; i <= 10; i++) {
        seedRow({
          sequence_id: i,
          paste_id: `p-${i}`,
          created_at: 1000 + i,
          status: 'DONE'
        });
      }

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 5000,
        batchLimit: 4,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(4);
      expect(result.deletedSequenceIds).toEqual([1, 2, 3, 4]);

      const remaining = getAllRows();
      expect(remaining).toHaveLength(6);
      expect(remaining.map(r => r.sequence_id)).toEqual([5, 6, 7, 8, 9, 10]);
    });

    it('16. Dry-run mode discovers candidates without issuing any deletions', async () => {
      seedRow({ paste_id: 'p-dry-1', created_at: 1000, status: 'DONE' });
      seedRow({ paste_id: 'p-dry-2', created_at: 1001, status: 'DONE' });

      const result = await cleanOutboxBatch(db, {
        cutoffTimestamp: 2000,
        dryRun: true,
        safetyMode: 'LOCAL_SYNTHETIC_ONLY'
      });

      expect(result.success).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(result.deletedCount).toBe(2);
      expect(result.candidateCount).toBe(2);
      expect(result.deletedSequenceIds).toEqual([1, 2]);

      // Database rows remain completely untouched
      expect(getAllRows()).toHaveLength(2);
    });

    it('17. Multi-batch execution stops safely when an error occurs', async () => {
      for (let i = 1; i <= 15; i++) {
        seedRow({
          sequence_id: i,
          paste_id: `done-${i}`,
          created_at: 1000 + i,
          status: 'DONE'
        });
      }

      // Allow batch 1 to succeed, fail on batch 2
      const originalPrepare = db.prepare.bind(db);
      let batchCount = 0;

      (db as any).prepare = (sql: string) => {
        if (sql.includes('SELECT sequence_id')) {
          batchCount++;
          if (batchCount === 2) {
            throw new Error('Simulated failure during batch 2');
          }
        }
        return originalPrepare(sql);
      };

      const iterativeResult = await cleanOutboxUntilExhausted(
        db,
        { cutoffTimestamp: 5000, batchLimit: 5, safetyMode: 'LOCAL_SYNTHETIC_ONLY' },
        { maxBatches: 5, yieldDelayMs: 0 }
      );

      expect(iterativeResult.success).toBe(false);
      expect(iterativeResult.batchesExecuted).toBe(2); // 1 success + 1 failed
      expect(iterativeResult.totalDeleted).toBe(5); // Only batch 1's 5 records were deleted
      expect(iterativeResult.exhausted).toBe(false);
      expect(iterativeResult.error).toContain('Simulated failure during batch 2');

      // Verify the 10 remaining records were not touched
      (db as any).prepare = originalPrepare;
      expect(getAllRows()).toHaveLength(10);
    });

    it('18. Multi-batch execution finishes cleanly when backlog is exhausted', async () => {
      for (let i = 1; i <= 12; i++) {
        seedRow({
          sequence_id: i,
          paste_id: `done-${i}`,
          created_at: 1000 + i,
          status: 'DONE'
        });
      }
      seedRow({ sequence_id: 13, paste_id: 'pending-1', created_at: 500, status: 'PENDING' });

      const iterativeResult = await cleanOutboxUntilExhausted(
        db,
        { cutoffTimestamp: 5000, batchLimit: 5, safetyMode: 'LOCAL_SYNTHETIC_ONLY' },
        { maxBatches: 5, yieldDelayMs: 0 }
      );

      expect(iterativeResult.success).toBe(true);
      expect(iterativeResult.totalDeleted).toBe(12);
      expect(iterativeResult.batchesExecuted).toBe(3); // 5 + 5 + 2 = 12
      expect(iterativeResult.exhausted).toBe(true);

      const remaining = getAllRows();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].status).toBe('PENDING');
    });

    it('19. Invalid limits and cutoffs fail before any database operations', async () => {
      seedRow({ paste_id: 'p-safe', created_at: 500, status: 'DONE' });

      await expect(
        cleanOutboxBatch(db, { cutoffTimestamp: 0, safetyMode: 'LOCAL_SYNTHETIC_ONLY' })
      ).rejects.toThrow(OutboxCleanupValidationError);

      await expect(
        cleanOutboxBatch(db, { cutoffTimestamp: -1, safetyMode: 'LOCAL_SYNTHETIC_ONLY' })
      ).rejects.toThrow(OutboxCleanupValidationError);

      await expect(
        cleanOutboxBatch(db, { cutoffTimestamp: NaN, safetyMode: 'LOCAL_SYNTHETIC_ONLY' })
      ).rejects.toThrow(OutboxCleanupValidationError);

      await expect(
        cleanOutboxBatch(db, { cutoffTimestamp: 1000, batchLimit: 0, safetyMode: 'LOCAL_SYNTHETIC_ONLY' })
      ).rejects.toThrow(OutboxCleanupValidationError);

      await expect(
        cleanOutboxBatch(db, { cutoffTimestamp: 1000, batchLimit: 5000, safetyMode: 'LOCAL_SYNTHETIC_ONLY' })
      ).rejects.toThrow(OutboxCleanupValidationError);

      // Verify no records deleted
      expect(getAllRows()).toHaveLength(1);
    });
  });
});
