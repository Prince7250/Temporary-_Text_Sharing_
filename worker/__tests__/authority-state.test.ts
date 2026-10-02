import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';

describe('Authority State Model', () => {
  it('advances epoch only if expected epoch matches', async () => {
    // Mock Postgres client
    const mockQuery = vi.fn();
    const pgAdapter = new PostgresAdapter('postgres://mock');
    vi.spyOn(pgAdapter as any, 'withClient').mockImplementation(async (cb: any) => {
      return cb({ query: mockQuery });
    });

    mockQuery.mockResolvedValueOnce({ rows: [{ id: 1, epoch: 2, primary_db: 'D1', status: 'PRIMARY', updated_at: 100 }] });

    const state = await pgAdapter.advanceEpoch(1, 'D1', 'PRIMARY');
    
    expect(state).toBeTruthy();
    expect(state?.epoch).toBe(2);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE system_state'),
      expect.arrayContaining(['D1', 'PRIMARY', expect.any(Number), 1])
    );
  });

  it('fails safely on stale epoch advancement', async () => {
    const mockQuery = vi.fn();
    const pgAdapter = new PostgresAdapter('postgres://mock');
    vi.spyOn(pgAdapter as any, 'withClient').mockImplementation(async (cb: any) => {
      return cb({ query: mockQuery });
    });

    // When the WHERE clause (expected epoch) does not match, RETURNING * gives empty rows
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const state = await pgAdapter.advanceEpoch(1, 'POSTGRES', 'PRIMARY');
    
    expect(state).toBeNull();
  });

  it('D1 adapter behaves similarly for authority state', async () => {
    const dbMock = {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn().mockReturnThis(),
      first: vi.fn()
    };
    const d1Adapter = new D1Adapter(dbMock as any);

    dbMock.first.mockResolvedValueOnce({ id: 1, epoch: 2, primary_db: 'D1', status: 'PRIMARY', updated_at: 100 });

    const state = await d1Adapter.advanceEpoch(1, 'D1', 'PRIMARY');
    expect(state).toBeTruthy();
    expect(state?.epoch).toBe(2);
    expect(dbMock.prepare).toHaveBeenCalledWith(expect.stringContaining('UPDATE system_state'));
    expect(dbMock.bind).toHaveBeenCalledWith('D1', 'PRIMARY', expect.any(Number), 1);
  });

  it('getAuthorityState executes only a SELECT query', async () => {
    const mockQuery = vi.fn().mockResolvedValue({ rows: [{ id: 1, epoch: 1, primary_db: 'POSTGRES', status: 'PRIMARY', updated_at: 100 }] });
    const pgAdapter = new PostgresAdapter('postgres://mock');
    vi.spyOn(pgAdapter as any, 'withClient').mockImplementation(async (cb: any) => cb({ query: mockQuery }));

    const state = await pgAdapter.getAuthorityState();
    
    expect(state).toBeTruthy();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('SELECT * FROM system_state'));
    expect(mockQuery).not.toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE'));
  });
});
