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

  describe('UPDATE_VIEWS Idempotency & Fencing Regressions', () => {
    const updateViewsEvent = {
      source: 'D1',
      sequence_id: 42,
      operation: 'UPDATE_VIEWS',
      pasteId: 'paste-uv-1',
      payload: { views_remaining: 4, version: 2 },
      epoch: 1,
      paste_version: 2,
      timestamp: 2000
    };

    it('6. Valid UPDATE_VIEWS event applies successfully', async () => {
      // Target state: version = 1, views_remaining = 5
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) {
          return { rows: [{ version: 1, content: 'secret_text', views_remaining: 5 }] };
        }
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
        if (sql.includes('UPDATE pastes')) return { rowCount: 1, rows: [{ id: 'paste-uv-1' }] };
        return { rows: [] };
      });

      const res = await pgAdapter.applyOutboxEvent(updateViewsEvent);
      expect(res).toBe('ACK');

      const updateCall = mockQuery.mock.calls.find(c => c[0].includes('UPDATE pastes'));
      expect(updateCall).toBeDefined();
      expect(updateCall![1]).toEqual([4, 2, 'paste-uv-1']);
    });

    it('7. Re-delivery of same UPDATE_VIEWS event is idempotent and does not decrement views twice', async () => {
      // Target state: already updated to version = 2, views_remaining = 4
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) {
          return { rows: [{ version: 2, content: 'secret_text', views_remaining: 4 }] };
        }
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
        return { rows: [] };
      });

      const res = await pgAdapter.applyOutboxEvent(updateViewsEvent);
      expect(res).toBe('ACK'); // Successfully recognized as safe duplicate

      const updateCall = mockQuery.mock.calls.find(c => c[0].includes('UPDATE pastes'));
      expect(updateCall).toBeUndefined(); // Did not execute UPDATE query again
    });

    it('8. Retrying after ambiguous failure does not incorrectly quarantine already-applied event', async () => {
      // Target state has version = 2, views_remaining = 4, but payload lacks 'content'
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) {
          return { rows: [{ version: 2, content: 'secret_text', views_remaining: 4 }] };
        }
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
        return { rows: [] };
      });

      // Confirm payload.content is undefined
      expect((updateViewsEvent.payload as any).content).toBeUndefined();

      const res = await pgAdapter.applyOutboxEvent(updateViewsEvent);
      expect(res).toBe('ACK'); // Bug fix: previously returned 'QUARANTINE' due to content mismatch
      expect(res).not.toBe('QUARANTINE');
    });

    it('9. Stale version handled according to existing fencing semantics (safely superseded)', async () => {
      // Target state: already at version = 3, views_remaining = 3
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) {
          return { rows: [{ version: 3, content: 'secret_text', views_remaining: 3 }] };
        }
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
        return { rows: [] };
      });

      // Incoming event is at version 2 (< 3)
      const res = await pgAdapter.applyOutboxEvent(updateViewsEvent);
      expect(res).toBe('ACK'); // Superseded

      const updateCall = mockQuery.mock.calls.find(c => c[0].includes('UPDATE pastes'));
      expect(updateCall).toBeUndefined();
    });

    it('10a. Genuinely conflicting payload at same version is quarantined', async () => {
      // Target state: version = 2, views_remaining = 4
      // Incoming event: version = 2, but views_remaining = 99 (conflict!)
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) {
          return { rows: [{ version: 2, content: 'secret_text', views_remaining: 4 }] };
        }
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
        return { rows: [] };
      });

      const conflictingEvent = {
        ...updateViewsEvent,
        payload: { views_remaining: 99, version: 2 }
      };

      const res = await pgAdapter.applyOutboxEvent(conflictingEvent);
      expect(res).toBe('QUARANTINE');

      const updateCall = mockQuery.mock.calls.find(c => c[0].includes('UPDATE pastes'));
      expect(updateCall).toBeUndefined();
    });

    it('10b. Malformed payload at same version is quarantined', async () => {
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) {
          return { rows: [{ version: 2, content: 'secret_text', views_remaining: 4 }] };
        }
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
        return { rows: [] };
      });

      const malformedEvent = {
        ...updateViewsEvent,
        payload: { views_remaining: 'not_a_number' }
      };

      const res = await pgAdapter.applyOutboxEvent(malformedEvent as any);
      expect(res).toBe('QUARANTINE');
    });

    it('10c. Malformed payload on new version is quarantined without executing UPDATE', async () => {
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) {
          return { rows: [{ version: 1, content: 'secret_text', views_remaining: 5 }] };
        }
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
        return { rows: [] };
      });

      const malformedEvent = {
        ...updateViewsEvent,
        payload: {} // missing views_remaining
      };

      const res = await pgAdapter.applyOutboxEvent(malformedEvent as any);
      expect(res).toBe('QUARANTINE');

      const updateCall = mockQuery.mock.calls.find(c => c[0].includes('UPDATE pastes'));
      expect(updateCall).toBeUndefined();
    });

    it('10d. Missing target paste on new version is quarantined', async () => {
      // Row missing in pastes table (e.g. out-of-order UPDATE_VIEWS before CREATE)
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) return { rows: [] };
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [] };
        if (sql.includes('UPDATE pastes')) return { rowCount: 0, rows: [] };
        return { rows: [] };
      });

      const res = await pgAdapter.applyOutboxEvent(updateViewsEvent);
      expect(res).toBe('QUARANTINE');
    });

    it('11a. Tombstone at same version causes quarantine', async () => {
      // Target state: paste deleted at version 2 (tombstone exists at version 2)
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) {
          return { rows: [{ version: 2, content: 'secret_text', views_remaining: 4 }] };
        }
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [{ version: 2 }] };
        return { rows: [] };
      });

      const res = await pgAdapter.applyOutboxEvent(updateViewsEvent);
      expect(res).toBe('QUARANTINE');
    });

    it('11b. Tombstone at higher version safely supersedes event without resurrecting', async () => {
      // Target state: tombstone at version 3
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{ epoch: 1, status: 'STANDBY' }] };
        if (sql.includes('SELECT version, content, views_remaining FROM pastes')) return { rows: [] };
        if (sql.includes('SELECT version FROM sync_tombstones')) return { rows: [{ version: 3 }] };
        return { rows: [] };
      });

      const res = await pgAdapter.applyOutboxEvent(updateViewsEvent);
      expect(res).toBe('ACK'); // Older than tombstone version 3

      const updateCall = mockQuery.mock.calls.find(c => c[0].includes('UPDATE pastes'));
      expect(updateCall).toBeUndefined();
    });

    it('11c. Epoch fencing rejects event if target epoch differs or status is not STANDBY', async () => {
      // Target state: epoch is 2, event has epoch 1
      mockQuery.mockImplementation(async (sql: string, args: any[]) => {
        if (sql.includes('SELECT 1 FROM system_state')) {
          return { rows: [] }; // Fencing fails
        }
        return { rows: [] };
      });

      await expect(pgAdapter.applyOutboxEvent(updateViewsEvent)).rejects.toThrow(
        /Epoch mismatch or database is not STANDBY/
      );
    });
  });

});
