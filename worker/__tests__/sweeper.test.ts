import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runOutboxSweeper } from '../services/outbox-sweeper';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';

vi.mock('../db/d1');
vi.mock('../db/postgres');

describe('Outbox Sweeper', () => {
  let mockEnv: any;
  let mockD1Adapter: any;
  let mockPgAdapter: any;

  beforeEach(() => {
    mockEnv = { DB: {}, HYPERDRIVE: { connectionString: 'mock' } };
    
    mockD1Adapter = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 1, status: 'PRIMARY' }),
      acquireOutboxLeases: vi.fn().mockResolvedValue([]),
      ownsOutboxLease: vi.fn().mockResolvedValue(true),
      updateOutboxStatus: vi.fn().mockResolvedValue({})
    };
    (D1Adapter as any).mockImplementation(() => mockD1Adapter);

    mockPgAdapter = {
      getAuthorityState: vi.fn().mockResolvedValue({ epoch: 1, status: 'STANDBY' }),
      applyOutboxEvent: vi.fn().mockResolvedValue('ACK'),
      abortActiveClients: vi.fn()
    };
    (PostgresAdapter as any).mockImplementation(() => mockPgAdapter);
  });

  const makeEvent = (seq: number) => ({
    sequence_id: seq, operation: 'CREATE', paste_id: 'p1', payload: '{}', epoch: 1, version: 1, created_at: 1000,
    locked_at: 1000, retry_count: 1
  });

  it('1. Revalidates D1 source authority and exits if not PRIMARY', async () => {
    mockD1Adapter.getAuthorityState.mockResolvedValue({ epoch: 1, status: 'STANDBY' });
    await runOutboxSweeper(mockEnv);
    expect(mockD1Adapter.acquireOutboxLeases).not.toHaveBeenCalled();
  });

  it('2. Bounded batch processing and backlog progress', async () => {
    const batch = [makeEvent(1), makeEvent(2)];
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([batch[0]]).mockResolvedValueOnce([batch[1]]).mockResolvedValue([]);

    await runOutboxSweeper(mockEnv);

    expect(mockD1Adapter.acquireOutboxLeases).toHaveBeenCalledWith(expect.any(Number), 30, 1);
    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalledTimes(2);
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(1, 'DONE', { lockedAt: 1000, retryCount: 1 });
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(2, 'DONE', { lockedAt: 1000, retryCount: 1 });
  });

  it('3. Queue publication failure / Worker crash followed by scheduled recovery', async () => {
    // Simulates picking up a PENDING event (worker crashed before queue pub, or queue failed)
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([makeEvent(10)]);
    await runOutboxSweeper(mockEnv);
    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalled();
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(10, 'DONE', { lockedAt: 1000, retryCount: 1 });
  });

  it('4. Expired lease reclamation after a Worker crash', async () => {
    // Simulates picking up a PROCESSING event whose lease expired
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([makeEvent(11)]);
    await runOutboxSweeper(mockEnv);
    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalled();
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(11, 'DONE', { lockedAt: 1000, retryCount: 1 });
  });

  it('5. PostgreSQL outage followed by successful recovery', async () => {
    // First run: PG fails
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([makeEvent(12)]).mockResolvedValueOnce([makeEvent(12)]);
    mockPgAdapter.applyOutboxEvent.mockRejectedValue(new Error('PG down'));
    await expect(async () => {
      await runOutboxSweeper(mockEnv);
    }).rejects.toThrow('Outbox sweep completed with 1 failures.');
    
    // Status is NOT updated, remains PROCESSING (will expire and be retried)
    expect(mockD1Adapter.updateOutboxStatus).not.toHaveBeenCalled();

    // Second run: PG recovers
    mockPgAdapter.applyOutboxEvent.mockResolvedValue('ACK');
    await runOutboxSweeper(mockEnv);
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(12, 'DONE', { lockedAt: 1000, retryCount: 1 });
  });

  it('6. Target commit followed by source acknowledgement failure', async () => {
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([makeEvent(13)]);
    mockPgAdapter.applyOutboxEvent.mockResolvedValue('ACK');
    mockD1Adapter.updateOutboxStatus.mockRejectedValue(new Error('D1 down'));
    
    await expect(async () => {
      await runOutboxSweeper(mockEnv);
    }).rejects.toThrow('Outbox sweep completed with 1 failures.');

    expect(mockPgAdapter.applyOutboxEvent).toHaveBeenCalled();
  });

  it('7. Secret redaction during logging', async () => {
    const sensitiveError = new Error('postgres://super_secret_user:password123@db.example.com failed to connect');
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([makeEvent(14)]);
    mockPgAdapter.applyOutboxEvent.mockRejectedValue(sensitiveError);

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(async () => {
      await runOutboxSweeper(mockEnv);
    }).rejects.toThrow('Outbox sweep completed with 1 failures.');

    expect(consoleErrorSpy).toHaveBeenCalled();
    const logCall = consoleErrorSpy.mock.calls[0][0];
    const parsedLog = JSON.parse(logCall);
    
    expect(parsedLog.error_category).toBe('pg_apply_error');
    expect(parsedLog.stage).toBe('pg_apply');
    expect(parsedLog.error).toBeUndefined();
    expect(logCall).not.toContain('super_secret_user');
    expect(logCall).not.toContain('password123');

    consoleErrorSpy.mockRestore();
  });

  it('8. Malformed events and operator-visible quarantine', async () => {
    const malformed = makeEvent(15);
    malformed.payload = '{ invalid json';
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([malformed]);

    await runOutboxSweeper(mockEnv);
    expect(mockPgAdapter.applyOutboxEvent).not.toHaveBeenCalled();
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(15, 'QUARANTINED', { lockedAt: 1000, retryCount: 1 });
  });

  it('does not report quarantine when the guarded terminal update fails', async () => {
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([{ ...makeEvent(21), payload: '{broken' }]);
    mockD1Adapter.updateOutboxStatus.mockRejectedValueOnce(new Error('synthetic acknowledgment failure'));
    const output: string[] = [];
    const log = vi.spyOn(console, 'error').mockImplementation(value => { output.push(String(value)); });
    try {
      await expect(runOutboxSweeper(mockEnv)).rejects.toThrow('Outbox sweep completed with 1 failures.');
      expect(output.some(line => line.includes('event_quarantined'))).toBe(false);
    } finally { log.mockRestore(); }
  });

  it('9. Verbose D1 acknowledgement markers appear only in staging', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([makeEvent(16)]);
    mockEnv.ENVIRONMENT = 'production';
    await runOutboxSweeper(mockEnv);
    expect(logSpy.mock.calls.some(call => String(call[0]).includes('d1_ack_started'))).toBe(false);
    expect(logSpy.mock.calls.some(call => String(call[0]).includes('d1_ack_succeeded'))).toBe(false);

    logSpy.mockClear();
    mockEnv.ENVIRONMENT = 'staging';
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([makeEvent(16)]);
    await runOutboxSweeper(mockEnv);
    const markers = logSpy.mock.calls.map(call => {
      try { return JSON.parse(String(call[0])).event; } catch { return undefined; }
    });
    expect(markers.indexOf('d1_ack_started')).toBeGreaterThan(-1);
    expect(markers.indexOf('d1_ack_succeeded')).toBeGreaterThan(markers.indexOf('d1_ack_started'));
    expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(16, 'DONE', { lockedAt: 1000, retryCount: 1 });
    logSpy.mockRestore();
  });

  it('quarantines an unsupported operation without applying PostgreSQL SQL or marking DONE', async () => {
    const claimed = { ...makeEvent(17), operation: 'PRIVATE_PASTE_ID', paste_id: 'PRIVATE_PASTE_ID',
      payload: JSON.stringify({ content: 'PRIVATE_CONTENT' }) };
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([claimed]);
    mockEnv.ENVIRONMENT = 'staging';
    const output: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation(value => { output.push(String(value)); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(value => { output.push(String(value)); });
    try {
      await runOutboxSweeper(mockEnv);
      expect(mockPgAdapter.applyOutboxEvent).not.toHaveBeenCalled();
      expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(
        17, 'QUARANTINED', { lockedAt: 1000, retryCount: 1 }
      );
      expect(mockD1Adapter.updateOutboxStatus).not.toHaveBeenCalledWith(17, 'DONE', expect.anything());
      expect(output.join(' ')).toContain('unsupported_operation');
      expect(output.join(' ')).not.toMatch(/PRIVATE_PASTE_ID|PRIVATE_CONTENT|password|connectionString|SELECT /);
    } finally { log.mockRestore(); warn.mockRestore(); }
  });

  it('a throwing logger cannot prevent a successful terminal acknowledgment', async () => {
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([makeEvent(18)]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => { throw new Error('logger failure'); });
    try {
      await expect(runOutboxSweeper(mockEnv)).resolves.toBeUndefined();
      expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(
        18, 'DONE', { lockedAt: 1000, retryCount: 1 }
      );
    } finally { log.mockRestore(); }
  });

  it('a throwing quarantine logger cannot prevent malformed-payload quarantine', async () => {
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([{ ...makeEvent(19), payload: '{broken' }]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('logger failure'); });
    try {
      await expect(runOutboxSweeper(mockEnv)).resolves.toBeUndefined();
      expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(
        19, 'QUARANTINED', { lockedAt: 1000, retryCount: 1 }
      );
    } finally { error.mockRestore(); }
  });

  it('a throwing failure logger does not suppress the actual sweep failure', async () => {
    mockD1Adapter.acquireOutboxLeases.mockResolvedValueOnce([makeEvent(20)]);
    mockPgAdapter.applyOutboxEvent.mockRejectedValue(new Error('PRIVATE_ERROR_MESSAGE'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('logger failure'); });
    try {
      await expect(runOutboxSweeper(mockEnv)).rejects.toThrow('Outbox sweep completed with 1 failures.');
      expect(mockD1Adapter.updateOutboxStatus).not.toHaveBeenCalled();
    } finally { error.mockRestore(); }
  });
});
