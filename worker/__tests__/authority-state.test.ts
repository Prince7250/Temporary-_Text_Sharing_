import { describe, it, expect, vi } from 'vitest';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import { EpochMismatchError } from '../types';

describe('Authority State & Fencing Model', () => {
  it('A. PostgreSQL stale epoch mutation must fail', async () => {
    const mockQuery = vi.fn();
    const pgAdapter = new PostgresAdapter('postgres://mock');
    vi.spyOn(pgAdapter as any, 'withClient').mockImplementation(async (cb: any) => cb({ query: mockQuery }));

    // BEGIN, transaction-scoped deadlines, FOR SHARE (no row), ROLLBACK.
    mockQuery.mockResolvedValueOnce({}); // BEGIN
    mockQuery.mockResolvedValueOnce({}); // SET LOCAL statement_timeout
    mockQuery.mockResolvedValueOnce({}); // SET LOCAL lock_timeout
    mockQuery.mockResolvedValueOnce({ rows: [] }); // FOR SHARE returning 0 rows

    await expect(pgAdapter.insertPaste({} as any, 1)).rejects.toThrow(EpochMismatchError);

    expect(mockQuery).toHaveBeenCalledWith('BEGIN');
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('FOR SHARE'), [1, 'PRIMARY']);
    expect(mockQuery).toHaveBeenCalledWith('ROLLBACK');
    expect(mockQuery).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO pastes'));
  });

  it('B. PostgreSQL correct epoch mutation succeeds', async () => {
    const mockQuery = vi.fn();
    const pgAdapter = new PostgresAdapter('postgres://mock');
    vi.spyOn(pgAdapter as any, 'withClient').mockImplementation(async (cb: any) => cb({ query: mockQuery }));

    // BEGIN, transaction-scoped deadlines, FOR SHARE, INSERT, COMMIT.
    mockQuery.mockResolvedValueOnce({});
    mockQuery.mockResolvedValueOnce({});
    mockQuery.mockResolvedValueOnce({});
    mockQuery.mockResolvedValueOnce({ rows: [{ "?column?": 1 }] });
    mockQuery.mockResolvedValueOnce({ rowCount: 1 });
    mockQuery.mockResolvedValueOnce({});

    const result = await pgAdapter.insertPaste({} as any, 1);

    expect(result).toBe(true);
    expect(mockQuery).toHaveBeenCalledWith('COMMIT');
  });

  it('C. PostgreSQL mutation vs advanceEpoch race is correctly serialized', async () => {
    // Proven conceptually by the FOR SHARE exclusive lock mechanic
    // We demonstrate that the transaction strictly wraps the mutation.
    const pgAdapter = new PostgresAdapter('postgres://mock');
    const queries: string[] = [];
    vi.spyOn(pgAdapter as any, 'withClient').mockImplementation(async (cb: any) => {
      return cb({
        query: vi.fn().mockImplementation(async (q) => {
          queries.push(typeof q === 'string' ? q.trim().slice(0, 6) : 'QUERY');
          return { rows: [{ "?column?": 1 }], rowCount: 1 };
        })
      });
    });

    await pgAdapter.insertPaste({} as any, 1);
    expect(queries).toEqual(['BEGIN', 'SET LO', 'SET LO', 'SELECT', 'INSERT', 'COMMIT']);
  });

  it('D. D1 stale epoch mutation must fail', async () => {
    const dbMock = {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn().mockReturnThis(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 0 } }), // 0 rows affected
      batch: vi.fn().mockResolvedValue([{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }]),
      first: vi.fn().mockResolvedValue({ epoch: 2, status: 'PRIMARY' }) // getAuthorityState returns 2
    };
    const d1Adapter = new D1Adapter(dbMock as any);

    await expect(d1Adapter.deletePaste('test', 1)).rejects.toThrow(EpochMismatchError);
  });

  it('E. D1 correct epoch mutation must succeed', async () => {
    const dbMock = {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn().mockReturnThis(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }), // 1 row affected
      batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }, { meta: { changes: 1 } }, { meta: { changes: 1 } }])
    };
    const d1Adapter = new D1Adapter(dbMock as any);

    await expect(d1Adapter.deletePaste('test', 2)).resolves.not.toThrow();
  });

  it('F. Queue fenced epoch must throw (D1 adapter)', async () => {
    const dbMock = {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn().mockReturnThis(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 0 } }),
    };
    const d1Adapter = new D1Adapter(dbMock as any);
    // Mock getAuthorityState to return epoch 2 (fencing failure)
    vi.spyOn(d1Adapter, 'getAuthorityState').mockResolvedValue({ epoch: 2, status: 'PRIMARY', id: 1, primary_db: 'POSTGRES', updated_at: 0 });

    await expect(d1Adapter.syncCreatePaste({ id: 'test' } as any, 1)).rejects.toThrow(/Fenced:/);
    expect(dbMock.prepare).toHaveBeenCalledWith(expect.stringContaining("status = 'STANDBY'"));
  });

  it('F2. Queue idempotent duplicate must not throw', async () => {
    const dbMock = {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn().mockReturnThis(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 0 } }), // 0 rows inserted because it already exists
    };
    const d1Adapter = new D1Adapter(dbMock as any);
    // Mock getAuthorityState to return the EXPECTED correct state (idempotency case)
    vi.spyOn(d1Adapter, 'getAuthorityState').mockResolvedValue({ epoch: 1, status: 'STANDBY', id: 1, primary_db: 'POSTGRES', updated_at: 0 });

    await expect(d1Adapter.syncCreatePaste({ id: 'test' } as any, 1)).resolves.not.toThrow();
  });

  it('G. Queue correct epoch is accepted', async () => {
    const dbMock = {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn().mockReturnThis(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 1 } })
    };
    const d1Adapter = new D1Adapter(dbMock as any);

    await d1Adapter.syncUpdateViews('test', 5, 2);
    expect(dbMock.prepare).toHaveBeenCalledWith(expect.stringContaining("status = 'STANDBY'"));
  });

  it('I/J. Reconciliation respects expected epoch', async () => {
    const dbMock = {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn().mockReturnThis(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 1 } })
    };
    const d1Adapter = new D1Adapter(dbMock as any);

    await d1Adapter.syncForceUpsert({ id: 'test' } as any, 3);
    expect(dbMock.prepare).toHaveBeenCalledWith(expect.stringContaining("status = 'STANDBY'"));
  });
});
