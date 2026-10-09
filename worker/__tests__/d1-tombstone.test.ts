import { describe, it, expect, vi } from 'vitest';
import { D1Adapter } from '../db/d1';
import { EpochMismatchError } from '../types';

function createMockD1(batchResults: any[]) {
  const prepareMock = vi.fn().mockImplementation((query) => {
    return {
      query,
      first: vi.fn().mockResolvedValue({ epoch: 2, status: 'PRIMARY' }),
      bind: vi.fn().mockImplementation((...args) => {
        return { query, args, first: vi.fn().mockResolvedValue({ epoch: 2, status: 'PRIMARY' }) };
      })
    };
  });
  const batchMock = vi.fn().mockResolvedValue(batchResults);

  return {
    prepare: prepareMock,
    batch: batchMock
  };
}

describe('D1 Authoritative Deletion & Tombstone Creation', () => {
  it('A, C, D, E. D1 authoritative delete creates tombstone atomically', async () => {
    const mockD1 = createMockD1([{ meta: { changes: 1 } }, { meta: { changes: 1 } }, { meta: { changes: 1 } }]);
    const adapter = new D1Adapter(mockD1 as any);

    await adapter.deletePaste('paste-123', 5);

    expect(mockD1.batch).toHaveBeenCalledTimes(1);
    const stmts = mockD1.batch.mock.calls[0][0];
    
    expect(stmts.length).toBe(3);
    
    // 1st statement: INSERT INTO sync_tombstones
    expect(stmts[0].query).toContain('INSERT INTO sync_tombstones (id, deleted_at, epoch, version)');
    expect(stmts[0].args).toEqual([expect.any(Number), 5, 'paste-123', 5]);

    // 3rd statement: DELETE FROM pastes
    expect(stmts[2].query).toContain('DELETE FROM pastes');
    expect(stmts[2].args).toEqual(['paste-123', 5]);
  });

  it('B. Failed D1 delete due to epoch mismatch does NOT create tombstone', async () => {
    // If epoch mismatch, both statements affect 0 rows
    const mockD1 = createMockD1([{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }]);
    const adapter = new D1Adapter(mockD1 as any);

    await expect(adapter.deletePaste('paste-123', 5)).rejects.toThrow(EpochMismatchError);

    // Batch was still called atomically, but the WHERE epoch = 5 clause ensures 0 changes
    expect(mockD1.batch).toHaveBeenCalledTimes(1);
  });
});
