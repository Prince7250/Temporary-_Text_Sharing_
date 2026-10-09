import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PostgresAdapter } from '../db/postgres';

describe('Postgres Outbox Fencing (applyOutboxEvent)', () => {
  let mockQuery: ReturnType<typeof vi.fn>;
  let pgAdapter: PostgresAdapter;
  let mockClient: any;

  beforeEach(() => {
    mockQuery = vi.fn();
    mockClient = { query: mockQuery, connect: vi.fn(), end: vi.fn() };
    pgAdapter = new PostgresAdapter('postgres://mock:mock@mock:5432/mock');
    (pgAdapter as any).withClient = async (fn: any) => fn(mockClient);
  });

  async function callApply(event: any, authorityEpoch: number = 1, authorityStatus: string = 'STANDBY') {
    // Mock the fence
    mockQuery.mockImplementation(async (sql: string, args: any[]) => {
      if (sql.includes('SELECT epoch, status FROM system_state')) {
        return { rows: [{ epoch: authorityEpoch, status: authorityStatus }] };
      }
      return { rows: [] };
    });
    return pgAdapter.applyOutboxEvent(event);
  }

  const baseEvent = {
    source: 'D1',
    sequence_id: 1,
    operation: 'CREATE',
    pasteId: 'p1',
    payload: { content: 'abc', views_remaining: null },
    epoch: 1,
    paste_version: 2,
    timestamp: 1000
  };

  it('1. New version applied safely', async () => {
    // Current version = 1
    mockQuery.mockImplementation(async (sql: string, args: any[]) => {
      if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
      if (sql.includes('SELECT version, content, views_remaining FROM pastes')) return { rows: [{ version: 1 }] };
      if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
      return { rows: [] };
    });

    const res = await pgAdapter.applyOutboxEvent(baseEvent);
    expect(res).toBe('ACK');
    // Check if INSERT / UPDATE was called
    const insertCall = mockQuery.mock.calls.find(c => c[0].includes('INSERT INTO pastes'));
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toContain(2); // paste_version
  });

  it('2. Older version safely ACKed without mutating', async () => {
    // Current version = 3, incoming = 2
    mockQuery.mockImplementation(async (sql: string, args: any[]) => {
      if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
      if (sql.includes('SELECT version, content, views_remaining FROM pastes')) return { rows: [{ version: 3 }] };
      if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
      return { rows: [] };
    });

    const res = await pgAdapter.applyOutboxEvent(baseEvent);
    expect(res).toBe('ACK');
    const insertCall = mockQuery.mock.calls.find(c => c[0].includes('INSERT INTO pastes'));
    expect(insertCall).toBeUndefined();
  });

  it('3. Equal version safe duplicate -> ACKed', async () => {
    // Current version = 2, incoming = 2, matching payload
    mockQuery.mockImplementation(async (sql: string, args: any[]) => {
      if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
      if (sql.includes('SELECT version, content, views_remaining FROM pastes')) return { rows: [{ version: 2, content: 'abc', views_remaining: null }] };
      if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
      return { rows: [] };
    });

    const res = await pgAdapter.applyOutboxEvent(baseEvent);
    expect(res).toBe('ACK');
    const insertCall = mockQuery.mock.calls.find(c => c[0].includes('INSERT INTO pastes'));
    expect(insertCall).toBeUndefined();
  });

  it('4. Equal version conflicting payload -> QUARANTINE', async () => {
    // Current version = 2, incoming = 2, mismatch payload
    mockQuery.mockImplementation(async (sql: string, args: any[]) => {
      if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
      if (sql.includes('SELECT version, content, views_remaining FROM pastes')) return { rows: [{ version: 2, content: 'different', views_remaining: null }] };
      if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
      return { rows: [] };
    });

    const res = await pgAdapter.applyOutboxEvent(baseEvent);
    expect(res).toBe('QUARANTINE');
    const insertCall = mockQuery.mock.calls.find(c => c[0].includes('INSERT INTO pastes'));
    expect(insertCall).toBeUndefined();
  });

  it('5. Delete operation prevents resurrection', async () => {
    // Current tombstone = 2, incoming CREATE = 1
    mockQuery.mockImplementation(async (sql: string, args: any[]) => {
      if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
      if (sql.includes('SELECT version, content, views_remaining FROM pastes')) return { rows: [] };
      if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [{ version: 2 }] };
      return { rows: [] };
    });

    const res = await pgAdapter.applyOutboxEvent({ ...baseEvent, paste_version: 1 });
    expect(res).toBe('ACK'); // Older than tombstone!
    const insertCall = mockQuery.mock.calls.find(c => c[0].includes('INSERT INTO pastes'));
    expect(insertCall).toBeUndefined();
  });
});
