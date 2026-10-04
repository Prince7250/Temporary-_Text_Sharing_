import { describe, it, expect, vi } from 'vitest';
import { getDatabase } from '../db/manager';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import type { Env } from '../types';

describe('Database Abstraction Layer', () => {
  describe('Database Manager', () => {
    it('should select PostgresAdapter when HYPERDRIVE is present', () => {
      const env = {
        HYPERDRIVE: { connectionString: 'postgres://fake' }
      } as Env;
      
      const db = getDatabase(env);
      expect(db).toBeInstanceOf(PostgresAdapter);
    });

    it('should throw an error in production if HYPERDRIVE is missing', () => {
      const env = {
        ENVIRONMENT: 'production',
        DB: {} // Mock D1 exists, but should not be used
      } as unknown as Env;
      
      expect(() => getDatabase(env)).toThrow('Production database configuration (HYPERDRIVE) is missing.');
    });

    it('should select D1Adapter when DB is present but HYPERDRIVE is not (non-production)', () => {
      const env = {
        DB: {} // Mock D1
      } as unknown as Env;
      
      const db = getDatabase(env);
      expect(db).toBeInstanceOf(D1Adapter);
    });

    it('should throw an error if no database is configured', () => {
      const env = {} as Env;
      expect(() => getDatabase(env)).toThrow('No database configured');
    });
  });

  describe('D1 Adapter Behavior', () => {
    // We can use the same pattern as paste-service.test.ts if we want to mock D1
    it('should implement all interface methods', () => {
      const mockD1 = {} as D1Database;
      const db = new D1Adapter(mockD1);
      
      expect(typeof db.insertPaste).toBe('function');
      expect(typeof db.getPaste).toBe('function');
      expect(typeof db.deletePaste).toBe('function');
      expect(typeof db.decrementViewLimitGet).toBe('function');
      expect(typeof db.deleteAndReturnGet).toBe('function');
      expect(typeof db.decrementViewLimitUnlock).toBe('function');
      expect(typeof db.deleteAndReturnUnlock).toBe('function');
      expect(typeof db.cleanupExpired).toBe('function');
    });
  });

  describe('Postgres Adapter Behavior', () => {
    it('should implement all interface methods', () => {
      const db = new PostgresAdapter('postgres://fake');
      
      expect(typeof db.insertPaste).toBe('function');
      expect(typeof db.getPaste).toBe('function');
      expect(typeof db.deletePaste).toBe('function');
      expect(typeof db.decrementViewLimitGet).toBe('function');
      expect(typeof db.deleteAndReturnGet).toBe('function');
      expect(typeof db.decrementViewLimitUnlock).toBe('function');
      expect(typeof db.deleteAndReturnUnlock).toBe('function');
      expect(typeof db.cleanupExpired).toBe('function');
    });

    it('1. PG authoritative delete creates tombstone', async () => {
      const db = new PostgresAdapter('postgres://fake');
      let capturedQueries: string[] = [];
      // Mock withFencedTransaction to just run the callback
      vi.spyOn(db as any, 'withFencedTransaction').mockImplementation(async (epoch, fn) => {
        const mockClient = {
          query: vi.fn().mockImplementation((q) => {
            capturedQueries.push(q);
            return Promise.resolve({ rows: [{ id: 'test' }], rowCount: 1 });
          })
        };
        return fn(mockClient);
      });

      await db.deletePaste('test', 2);
      expect(capturedQueries.some(q => q.includes('INSERT INTO sync_tombstones'))).toBe(true);
      expect(capturedQueries.some(q => q.includes('DELETE FROM pastes'))).toBe(true);
    });
  });
});
