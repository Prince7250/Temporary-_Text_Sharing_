import { describe, it, expect, vi } from 'vitest';
import { getActiveDatabase } from '../db/manager';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import type { Env } from '../types';

describe('Database Abstraction Layer', () => {
  describe('Database Manager (Authority-Aware)', () => {
    it('should select PostgresAdapter when authority state demands POSTGRES', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 5, primary_db: 'POSTGRES', status: 'STANDBY', id: 1, updated_at: 1 });
      const env = { DB: {}, HYPERDRIVE: { connectionString: 'postgres://fake' } } as unknown as Env;
      const { db, expectedEpoch } = await getActiveDatabase(env);
      expect(db).toBeInstanceOf(PostgresAdapter);
      expect(expectedEpoch).toBe(5);
    });

    it('should select D1Adapter when authority state demands D1', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 4, primary_db: 'D1', status: 'PRIMARY', id: 1, updated_at: 1 });
      const env = { DB: {}, HYPERDRIVE: { connectionString: 'postgres://fake' } } as unknown as Env;
      const { db, expectedEpoch } = await getActiveDatabase(env);
      expect(db).toBeInstanceOf(D1Adapter);
      expect(expectedEpoch).toBe(4);
    });

    it('should throw if D1 reports it is primary but its status is not PRIMARY', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 4, primary_db: 'D1', status: 'STANDBY', id: 1, updated_at: 1 });
      const env = { DB: {} } as unknown as Env;
      await expect(getActiveDatabase(env)).rejects.toThrow('Service temporarily unavailable');
    });

    it('should throw an error in production if authority demands POSTGRES but HYPERDRIVE is missing', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 5, primary_db: 'POSTGRES', status: 'STANDBY', id: 1, updated_at: 1 });
      const env = { ENVIRONMENT: 'production', DB: {} } as unknown as Env;
      await expect(getActiveDatabase(env)).rejects.toThrow('Production database configuration (HYPERDRIVE) is missing.');
    });

    it('should throw if authority state demands POSTGRES but HYPERDRIVE is missing (non-prod)', async () => {
      vi.spyOn(D1Adapter.prototype, 'getAuthorityState').mockResolvedValue({ epoch: 5, primary_db: 'POSTGRES', status: 'STANDBY', id: 1, updated_at: 1 });
      const env = { DB: {} } as unknown as Env;
      await expect(getActiveDatabase(env)).rejects.toThrow('Service temporarily unavailable due to database maintenance or failover.');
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
      vi.spyOn(db as any, 'withFencedTransaction').mockImplementation(async (epoch: any, fn: any) => {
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
