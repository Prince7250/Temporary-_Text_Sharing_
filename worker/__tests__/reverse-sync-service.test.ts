import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runReverseSync } from '../services/reverse-sync-service';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import type { PasteRow } from '../types';

vi.mock('../db/postgres');
vi.mock('../db/d1');

describe('Reverse Sync Service (D1 -> PG)', () => {
  let mockPg: any;
  let mockD1: any;
  let env: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPg = {
      getAuthorityState: vi.fn(),
      getPastesByIds: vi.fn(),
      syncForceUpsert: vi.fn(),
      syncDeletePaste: vi.fn()
    };
    mockD1 = {
      getAuthorityState: vi.fn(),
      getPastesBatch: vi.fn(),
      getTombstonesBatch: vi.fn()
    };

    (PostgresAdapter as any).mockImplementation(() => mockPg);
    (D1Adapter as any).mockImplementation(() => mockD1);

    env = { DB: {}, HYPERDRIVE: {} };
  });

  it('I. PostgreSQL PRIMARY blocks reverse synchronization', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 5 });
    mockPg.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 5 });
    const stats = await runReverseSync(env);
    expect(stats.d1Checked).toBe(0);
    expect(mockD1.getPastesBatch).not.toHaveBeenCalled();
  });

  it('D1 STANDBY blocks reverse synchronization', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 5 });
    mockPg.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 5 });
    const stats = await runReverseSync(env);
    expect(stats.d1Checked).toBe(0);
  });

  it('Mismatched epochs blocks reverse synchronization', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 5 });
    mockPg.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 4 });
    const stats = await runReverseSync(env);
    expect(stats.d1Checked).toBe(0);
  });

  it('J. Correct recovery authority state (D1 PRIMARY, PG STANDBY) permits reverse synchronization', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 5 });
    mockPg.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 5 });
    mockD1.getPastesBatch.mockResolvedValueOnce([]); 
    mockD1.getTombstonesBatch.mockResolvedValueOnce([]);
    const stats = await runReverseSync(env);
    expect(mockD1.getPastesBatch).toHaveBeenCalled();
  });

  it('A, B, C, E, M, N, O, P. Syncs inserts, updates, skips identical, copies ciphertext exactly', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 5 });
    mockPg.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 5 });

    const paste1 = { id: '1', content: 'c1', created_at: 1, expires_at: null, password_hash: 'ph', password_salt: 'ps', max_views: null, views_remaining: null };
    const paste2 = { id: '2', content: 'c2_changed', created_at: 1, expires_at: 2, password_hash: null, password_salt: null, max_views: 5, views_remaining: 3 };
    const paste3 = { id: '3', content: 'c3', created_at: 1, expires_at: null, password_hash: null, password_salt: null, max_views: null, views_remaining: null };

    mockD1.getPastesBatch.mockResolvedValueOnce([paste1, paste2, paste3]).mockResolvedValueOnce([]);
    mockD1.getTombstonesBatch.mockResolvedValueOnce([]);

    const outdatedPaste2 = { ...paste2, content: 'c2_old', views_remaining: 5 };
    mockPg.getPastesByIds.mockResolvedValueOnce([outdatedPaste2, paste3]);

    const stats = await runReverseSync(env);

    expect(stats.d1Checked).toBe(3);
    expect(stats.pgUpserted).toBe(2); 
    expect(stats.alreadySync).toBe(1); 

    expect(mockPg.syncForceUpsert).toHaveBeenCalledWith(paste1, 5);
    expect(mockPg.syncForceUpsert).toHaveBeenCalledWith(paste2, 5);
    expect(mockPg.syncForceUpsert).not.toHaveBeenCalledWith(paste3, expect.anything());
  });

  it('F, G, H, M, N. Tombstones from correct epoch are processed idempotently', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 5 });
    mockPg.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 5 });
    mockD1.getPastesBatch.mockResolvedValueOnce([]);
    
    const tombstone1 = { id: 't1', deleted_at: 100, epoch: 5 };
    const tombstone2 = { id: 't2', deleted_at: 200, epoch: 5 };

    mockD1.getTombstonesBatch
      .mockResolvedValueOnce([tombstone1, tombstone2])
      .mockResolvedValueOnce([]);

    const stats = await runReverseSync(env);

    expect(mockPg.syncDeletePaste).toHaveBeenCalledWith('t1', 100, 5);
    expect(mockPg.syncDeletePaste).toHaveBeenCalledWith('t2', 200, 5);
    expect(stats.errors).toBe(0);
  });

  it('K, L. Tombstones from wrong/stale/null epoch are safely skipped (epoch safety)', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 5 });
    mockPg.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 5 });
    mockD1.getPastesBatch.mockResolvedValueOnce([]);
    
    const staleTombstone = { id: 't1', deleted_at: 100, epoch: 2 };
    const validTombstone = { id: 't2', deleted_at: 200, epoch: 5 };
    const nullTombstone = { id: 't3', deleted_at: 300, epoch: null };

    mockD1.getTombstonesBatch.mockResolvedValueOnce([staleTombstone, validTombstone, nullTombstone]).mockResolvedValueOnce([]);

    const stats = await runReverseSync(env);

    expect(stats.deletionsSkipped).toBe(2);
    expect(mockPg.syncDeletePaste).not.toHaveBeenCalledWith('t1', expect.anything(), expect.anything());
    expect(mockPg.syncDeletePaste).toHaveBeenCalledWith('t2', 200, 5);
    expect(mockPg.syncDeletePaste).not.toHaveBeenCalledWith('t3', expect.anything(), expect.anything());
  });

  it('O. Failed paste synchronization safely aborts batch without skipping', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 5 });
    mockPg.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 5 });

    const paste1 = { id: '1', content: '1', created_at: 1, expires_at: null, password_hash: null, password_salt: null, max_views: null, views_remaining: null };
    const paste2 = { id: '2', content: '2', created_at: 1, expires_at: null, password_hash: null, password_salt: null, max_views: null, views_remaining: null };
    
    mockD1.getPastesBatch.mockResolvedValueOnce([paste1, paste2]).mockResolvedValueOnce([]);
    mockPg.getPastesByIds.mockResolvedValue([]); 

    mockPg.syncForceUpsert.mockRejectedValueOnce(new Error('Transient DB error'));

    const stats = await runReverseSync(env);

    // It errors on paste1, so it should abort the whole loop.
    // paste2 should NOT be processed.
    expect(stats.errors).toBe(1);
    expect(stats.pgUpserted).toBe(0); 
    // And getTombstonesBatch should not be called because we returned early
    expect(mockD1.getTombstonesBatch).not.toHaveBeenCalled();
  });
  
  it('P. Failed tombstone synchronization safely aborts batch without skipping', async () => {
    mockD1.getAuthorityState.mockResolvedValue({ status: 'PRIMARY', epoch: 5 });
    mockPg.getAuthorityState.mockResolvedValue({ status: 'STANDBY', epoch: 5 });
    mockD1.getPastesBatch.mockResolvedValueOnce([]);
    
    const tombstone1 = { id: 't1', deleted_at: 100, epoch: 5 };
    const tombstone2 = { id: 't2', deleted_at: 200, epoch: 5 };

    mockD1.getTombstonesBatch.mockResolvedValueOnce([tombstone1, tombstone2]).mockResolvedValueOnce([]);

    mockPg.syncDeletePaste.mockRejectedValueOnce(new Error('PG down'));

    const stats = await runReverseSync(env);

    expect(stats.errors).toBe(1);
    expect(mockPg.syncDeletePaste).toHaveBeenCalledTimes(1);
    expect(mockPg.syncDeletePaste).toHaveBeenCalledWith('t1', 100, 5);
    // tombstone2 is not processed because loop aborted
  });
});
