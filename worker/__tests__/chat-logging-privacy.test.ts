import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitChatDiagnostic } from '../chat/logging';

const events = [
  'pg_archival_succeeded', 'pg_archival_failed',
  'ws_storage_transaction_failed', 'proof_storage_transaction_failed',
  'voice_cleanup_retry', 'outbox_pending_retry', 'voice_r2_delete_failed',
  'outbox_sender_missing', 'outbox_message_conflict', 'outbox_voice_conflict',
  'outbox_pg_sync_failed'
] as const;
const sentinels = [
  'PRIVATE_ROOM_ID', 'PRIVATE_SENDER_ID', 'PRIVATE_MESSAGE_ID',
  'PRIVATE_VOICE_ID', 'PRIVATE_R2_KEY', 'PRIVATE_PASSWORD',
  'PRIVATE_TOKEN', 'postgres://PRIVATE_CONNECTION_STRING',
  'PRIVATE_STACK', 'PRIVATE_NESTED_CAUSE', 'PRIVATE_CONTENT'
];

describe('Private Chat fixed-schema logging', () => {
  afterEach(() => vi.restoreAllMocks());

  it('emits only fixed event/category/timestamp fields for every allowlisted site', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const hostile = Object.create(null);
    for (const key of ['message', 'stack', 'cause', 'code']) {
      Object.defineProperty(hostile, key, { get() { throw new Error(sentinels.join(' ')); } });
    }
    for (const event of events) {
      (emitChatDiagnostic as any)(event, hostile);
    }
    const output = [...log.mock.calls, ...error.mock.calls];
    expect(output).toHaveLength(events.length);
    for (const call of output) {
      expect(call).toHaveLength(1);
      const record = JSON.parse(String(call[0]));
      expect(record.component).toBe('private-chat');
      expect(events).toContain(record.event);
      expect(Object.keys(record).sort()).toEqual(
        record.event === 'pg_archival_succeeded'
          ? ['component', 'event', 'timestamp']
          : ['component', 'error_category', 'event', 'timestamp']
      );
    }
    const text = JSON.stringify(output);
    for (const sentinel of sentinels) expect(text).not.toContain(sentinel);
    (emitChatDiagnostic as any)('PRIVATE_ROOM_ID');
    expect([...log.mock.calls, ...error.mock.calls]).toHaveLength(events.length);
  });

  it('does not let a throwing logger affect caller behavior', () => {
    vi.spyOn(console, 'log').mockImplementation(() => { throw new Error('PRIVATE_STACK'); });
    vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('PRIVATE_PASSWORD'); });
    for (const event of events) expect(() => emitChatDiagnostic(event)).not.toThrow();
  });
});
