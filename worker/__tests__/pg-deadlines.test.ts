import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ client: null as any }));
vi.mock('pg', () => ({ Client: vi.fn().mockImplementation(() => state.client) }));
import { PostgresAdapter } from '../db/postgres';

const never = () => new Promise<never>(() => {});
function client() {
  const destroy = vi.fn();
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('SELECT 1 FROM system_state')) return { rows: [{}] };
    if (sql.includes('SELECT * FROM system_state')) return { rows: [{ epoch: 5, status: 'STANDBY' }] };
    return { rows: [], rowCount: 1 };
  });
  state.client = { connect: vi.fn(async () => {}), end: vi.fn(async () => {}), query,
    connection: { stream: { destroy } } };
  return state.client;
}

const event = { operation: 'DELETE', epoch: 5, pasteId: 'synthetic', paste_version: 2,
  timestamp: 1000, payload: {} };
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('PostgreSQL execution boundaries', () => {
  it('accepts transaction-local statement and lock limits in disposable PostgreSQL', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    try {
      await db.exec('BEGIN');
      await db.exec("SET LOCAL statement_timeout = '7000ms'");
      await db.exec("SET LOCAL lock_timeout = '3000ms'");
      const result = await db.query<{ statement: string; lock: string }>(
        "SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock"
      );
      expect(result.rows[0]).toEqual({ statement: '7s', lock: '3s' });
      await db.exec('ROLLBACK');
    } finally { await db.close(); }
  });

  it('destroys a never-connected client after the 5-second connection deadline', async () => {
    vi.useFakeTimers();
    const c = client(); c.connect.mockImplementation(never);
    const result = expect(new PostgresAdapter('synthetic').getAuthorityState())
      .rejects.toThrow('PostgreSQL operation deadline exceeded');
    await vi.advanceTimersByTimeAsync(5001);
    await result;
    expect(c.connection.stream.destroy).toHaveBeenCalled();
    expect(c.query).not.toHaveBeenCalled();
  });

  it.each([
    ['BEGIN', (sql: string) => sql === 'BEGIN'],
    ['advisory lock', (sql: string) => sql.includes('pg_advisory_xact_lock')],
    ['application query', (sql: string) => sql.includes('SELECT version, content, views_remaining FROM pastes')]
  ])('destroys a stalled %s connection without COMMIT', async (_label, stalled) => {
    vi.useFakeTimers();
    const c = client();
    const normal = c.query.getMockImplementation();
    c.query.mockImplementation((sql: string) => stalled(sql) ? never() : normal!(sql));
    const result = expect(new PostgresAdapter('synthetic').applyOutboxEvent(event))
      .rejects.toThrow('PostgreSQL operation deadline exceeded');
    await vi.advanceTimersByTimeAsync(15001);
    await result;
    expect(c.connection.stream.destroy).toHaveBeenCalled();
    expect(c.query.mock.calls.some(([sql]: [string]) => sql === 'COMMIT')).toBe(false);
  });

  it('preserves the original query error when rollback never replies', async () => {
    vi.useFakeTimers();
    const c = client();
    const normal = c.query.getMockImplementation();
    const original = new Error('SYNTHETIC_ORIGINAL');
    c.query.mockImplementation((sql: string) => {
      if (sql === 'ROLLBACK') return never();
      if (sql.includes('pg_advisory_xact_lock')) return Promise.reject(original);
      return normal!(sql);
    });
    const result = expect(new PostgresAdapter('synthetic').applyOutboxEvent(event)).rejects.toBe(original);
    await vi.advanceTimersByTimeAsync(2001);
    await result;
    expect(c.connection.stream.destroy).toHaveBeenCalled();
  });

  it('destroys a client whose end never replies', async () => {
    vi.useFakeTimers();
    const c = client(); c.end.mockImplementation(never);
    const result = expect(new PostgresAdapter('synthetic').getAuthorityState())
      .rejects.toThrow('PostgreSQL disposal deadline exceeded');
    await vi.advanceTimersByTimeAsync(2001);
    await result;
    expect(c.connection.stream.destroy).toHaveBeenCalled();
  });

  it('classifies driver read timeout and lock SQLSTATE without emitting raw errors', async () => {
    const c = client();
    const output: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation(value => { output.push(String(value)); });
    const diagnostic = { staging: true, sequenceId: 103, operation: 'CREATE' } as any;
    try {
      c.query.mockRejectedValueOnce(new Error('Query read timeout'));
      await expect(new PostgresAdapter('synthetic').getAuthorityState(diagnostic)).rejects.toThrow();
      expect(output.some(line => line.includes('pg_query_timeout'))).toBe(true);
      output.length = 0;
      c.query.mockRejectedValueOnce(Object.assign(new Error('PRIVATE_PASSWORD'), { code: '55P03' }));
      await expect(new PostgresAdapter('synthetic').getAuthorityState(diagnostic)).rejects.toThrow();
      expect(output.some(line => line.includes('pg_lock_timeout'))).toBe(true);
      expect(output.join(' ')).not.toContain('PRIVATE_PASSWORD');
    } finally { log.mockRestore(); }
  });
});
