import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runReconciliation } from '../services/reconciliation-service';
import type { Env, PasteRow } from '../types';
import * as pgModule from '../db/postgres';
import * as d1Module from '../db/d1';

describe('Reconciliation Service', () => {
  let env: Env;
  let pgMock: any;
  let d1Mock: any;

  const mockPaste = (id: string, views: number | null): PasteRow => ({
    id, content: 'encrypted', created_at: 100, expires_at: null,
    password_hash: null, password_salt: null, max_views: null, views_remaining: views
  });

  beforeEach(() => {
    env = { DB: {}, HYPERDRIVE: {} } as unknown as Env;

    pgMock = {
      getPastesBatch: vi.fn().mockResolvedValue([]),
      getPastesByIds: vi.fn().mockResolvedValue([]),
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 1, status: 'PRIMARY' })
    };
    vi.spyOn(pgModule, 'PostgresAdapter').mockImplementation(() => pgMock as any);

    d1Mock = {
      getPastesBatch: vi.fn().mockResolvedValue([]),
      getPastesByIds: vi.fn().mockResolvedValue([]),
      syncForceUpsert: vi.fn().mockResolvedValue(undefined),
      syncDeletePaste: vi.fn().mockResolvedValue(undefined)
    };
    vi.spyOn(d1Module, 'D1Adapter').mockImplementation(() => d1Mock as any);
  });

  it('does nothing if DB or HYPERDRIVE is missing', async () => {
    const res = await runReconciliation({} as Env);
    expect(res.pgChecked).toBe(0);
    expect(pgMock.getPastesBatch).not.toHaveBeenCalled();
  });

  it('reports dependency and non-PRIMARY skips without changing reconciliation work', async () => {
    const report = vi.fn();
    expect((await runReconciliation({} as Env, report)).pgChecked).toBe(0);
    expect(report).toHaveBeenCalledWith('skipped', 'dependency_unavailable');
    report.mockClear();
    pgMock.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    expect((await runReconciliation(env, report)).pgChecked).toBe(0);
    expect(report).toHaveBeenCalledWith('skipped', 'reconciliation_authority_skip');
    expect(pgMock.getPastesBatch).not.toHaveBeenCalled();
  });

  it('reports a caught row failure without leaking its identifier or changing pagination', async () => {
    const row = mockPaste('PRIVATE_PASTE_ID', null);
    pgMock.getPastesBatch.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
    d1Mock.getPastesByIds.mockResolvedValueOnce([]);
    d1Mock.syncForceUpsert.mockRejectedValueOnce(new Error('PRIVATE_SECRET'));
    const report = vi.fn();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const stats = await runReconciliation(env, report);
      expect(stats.errors).toBe(1);
      expect(stats.pgChecked).toBe(1);
      expect(pgMock.getPastesBatch).toHaveBeenCalledTimes(2);
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith('partial_failure', 'reconciliation_partial_error');
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('PRIVATE_PASTE_ID');
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('PRIVATE_SECRET');
    } finally {
      errorLog.mockRestore();
    }
  });

  it('inserts missing row into D1 (missed CREATE)', async () => {
    const p1 = mockPaste('1', null);
    pgMock.getPastesBatch.mockResolvedValueOnce([p1]).mockResolvedValueOnce([]);
    d1Mock.getPastesByIds.mockResolvedValueOnce([]); // Missing in D1

    const stats = await runReconciliation(env);
    expect(stats.inserted).toBe(1);
    expect(d1Mock.syncForceUpsert).toHaveBeenCalledWith(p1, 1);
  });

  it('updates drifted row in D1 (stale UPDATE or missed UPDATE)', async () => {
    const pgPaste = mockPaste('2', 5);
    const d1Paste = mockPaste('2', 6); // D1 has stale views
    
    pgMock.getPastesBatch.mockResolvedValueOnce([pgPaste]).mockResolvedValueOnce([]);
    d1Mock.getPastesByIds.mockResolvedValueOnce([d1Paste]);

    const stats = await runReconciliation(env);
    expect(stats.updated).toBe(1);
    expect(d1Mock.syncForceUpsert).toHaveBeenCalledWith(pgPaste, 1);
  });

  it('deletes extra row in D1 (missed DELETE)', async () => {
    const d1Paste = mockPaste('3', null);
    
    // Pass 1: PG scan is empty
    pgMock.getPastesBatch.mockResolvedValueOnce([]);
    
    // Pass 2: D1 scan returns extra row
    d1Mock.getPastesBatch.mockResolvedValueOnce([d1Paste]).mockResolvedValueOnce([]);
    pgMock.getPastesByIds.mockResolvedValueOnce([]); // Missing in PG

    const stats = await runReconciliation(env);
    expect(stats.deleted).toBe(1);
    expect(d1Mock.syncDeletePaste).toHaveBeenCalledWith('3', expect.any(Number), 1);
  });

  it('does nothing if row matches', async () => {
    const p1 = mockPaste('4', 10);
    pgMock.getPastesBatch.mockResolvedValueOnce([p1]).mockResolvedValueOnce([]);
    d1Mock.getPastesByIds.mockResolvedValueOnce([{ ...p1 }]); // Exact copy

    const stats = await runReconciliation(env);
    expect(stats.already_sync).toBe(1);
    expect(stats.inserted).toBe(0);
    expect(stats.updated).toBe(0);
    expect(d1Mock.syncForceUpsert).not.toHaveBeenCalled();
  });

  it('repairs UPDATE-before-CREATE cleanly', async () => {
    // PG has final row. D1 is missing it (because CREATE arrived late and we are reconciling).
    const pgFinal = mockPaste('5', 3);
    pgMock.getPastesBatch.mockResolvedValueOnce([pgFinal]).mockResolvedValueOnce([]);
    d1Mock.getPastesByIds.mockResolvedValueOnce([]); // D1 currently missing it

    const stats = await runReconciliation(env);
    expect(stats.inserted).toBe(1);
    expect(d1Mock.syncForceUpsert).toHaveBeenCalledWith(pgFinal, 1);
  });

  it('safely handles multi-batch pagination', async () => {
    const allPastes = Array.from({ length: 1001 }).map((_, i) => mockPaste(String(i).padStart(4, '0'), 10));
    
    pgMock.getPastesBatch
      .mockResolvedValueOnce(allPastes.slice(0, 500))
      .mockResolvedValueOnce(allPastes.slice(500, 1000))
      .mockResolvedValueOnce(allPastes.slice(1000, 1001))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]); // Pass 2 empty

    d1Mock.getPastesByIds.mockResolvedValue([]);
    d1Mock.getPastesBatch.mockResolvedValueOnce([]);

    const stats = await runReconciliation(env);
    expect(stats.inserted).toBe(1001);
    expect(stats.errors).toBe(0);
    expect(pgMock.getPastesBatch).toHaveBeenCalledTimes(4); // 3 batches + 1 empty
  });

  it('safely distinguishes PostgreSQL lookup failure from missing row', async () => {
    const d1Paste = mockPaste('err_test', null);
    
    pgMock.getPastesBatch.mockResolvedValueOnce([]);
    d1Mock.getPastesBatch.mockResolvedValueOnce([d1Paste]).mockResolvedValueOnce([]);
    
    // BUT PG lookup throws a transient error
    pgMock.getPastesByIds.mockRejectedValueOnce(new Error('Transient PG connection error'));

    try {
      await runReconciliation(env);
    } catch (e) {
      // It bubbles up safely
    }
    
    expect(d1Mock.syncDeletePaste).not.toHaveBeenCalled();
  });
});
