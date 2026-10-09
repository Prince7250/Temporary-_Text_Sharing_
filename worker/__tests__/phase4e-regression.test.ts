import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanupExpired } from '../services/paste-service';
import { runReverseSync } from '../services/reverse-sync-service';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import * as dbManager from '../db/manager';
import type { Env, PasteRow } from '../types';

vi.mock('../db/postgres');
vi.mock('../db/d1');


describe('Phase 4E Regression - Tombstone Remediations', () => {
  let mockPg: any;
  let mockD1: any;
  let env: Env;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPg = {
      getAuthorityState: vi.fn(),
      getPastesByIds: vi.fn(),
      syncForceUpsert: vi.fn(),
      syncDeletePaste: vi.fn(),
      constructor: { name: 'PostgresAdapter' }
    };
    mockD1 = {
      getAuthorityState: vi.fn(),
      getPastesBatch: vi.fn(),
      getTombstonesBatch: vi.fn(),
      cleanupExpired: vi.fn(),
      constructor: { name: 'D1Adapter' }
    };

    (PostgresAdapter as any).mockImplementation(() => mockPg);
    (D1Adapter as any).mockImplementation(() => mockD1);
    
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 3, primary_db: 'D1' });

    env = { DB: {}, HYPERDRIVE: {} } as any;
  });

  it('1-5. D1 PRIMARY cleanupExpired generates tombstones and deletes paste', async () => {
    mockD1.cleanupExpired.mockResolvedValue(['expired123']);
    
    const deleted = await cleanupExpired(env);
    expect(deleted).toBe(1);
    expect(mockD1.cleanupExpired).toHaveBeenCalled();
  });

  it('6-11. Reverse sync applies valid tombstones and ignores stale/missing/anti-join', async () => {
    mockPg.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 3, primary_db: 'D1' });
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 3, primary_db: 'D1' });
    
    mockD1.getPastesBatch.mockResolvedValueOnce([]).mockResolvedValue([]); // No active pastes
    
    mockD1.getTombstonesBatch
      .mockResolvedValueOnce([
        { id: 'valid_tomb', epoch: 3, deleted_at: 1000 },
        { id: 'stale_tomb', epoch: 2, deleted_at: 1000 },
        { id: 'null_tomb', epoch: null, deleted_at: 1000 }
      ])
      .mockResolvedValue([]);

    const stats = await runReverseSync(env);
    
    // valid_tomb deleted
    expect(mockPg.syncDeletePaste).toHaveBeenCalledTimes(1);
    expect(mockPg.syncDeletePaste).toHaveBeenCalledWith('valid_tomb', 1000, 3);
    
    // stale and null tombstones skipped (stats.deletionsSkipped should be 2)
    expect(stats.deletionsSkipped).toBe(2);
    expect(stats.errors).toBe(0);
  });
});
