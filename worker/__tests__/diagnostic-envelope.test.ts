import { describe, expect, it } from 'vitest';
import { parseSanitizedDiagnosticEnvelope } from '../utils/diagnostic-envelope';

describe('synthetic privacy-filtered tail envelopes', () => {
  const outbox = { component: 'outbox-sweeper', event: 'pg_begin_started',
    timestamp: '2026-12-15T10:00:00.000Z', sequence_id: 103,
    operation: 'CREATE', stage: 'pg_begin', connection_phase: 'apply' };

  it('accepts nested pretty-log shapes without coercing the ISO timestamp', () => {
    expect(parseSanitizedDiagnosticEnvelope({ logs: [{ message: JSON.stringify(outbox) }]}))
      .toEqual({ accepted: true, record: outbox });
    expect(parseSanitizedDiagnosticEnvelope({ logs: [{ message: [JSON.stringify(outbox)] }]}))
      .toEqual({ accepted: true, record: outbox });
    const scheduled = { component: 'scheduled-handler', event: 'scheduled_stage_completed',
      timestamp: '2026-12-15T10:00:01.000Z', invocation_id: 'local-test-1',
      stage: 'paste_cleanup', outcome: 'success' };
    expect(parseSanitizedDiagnosticEnvelope({ logs: [{ message: JSON.stringify(scheduled) }]}))
      .toEqual({ accepted: true, record: scheduled });
  });

  it('rejects unknown keys, raw errors, secrets, and malformed envelopes without echoing them', () => {
    const secret = 'SYNTHETIC_PRIVATE_PASSWORD';
    for (const input of [
      { logs: [{ message: JSON.stringify({ ...outbox, paste_id: secret }) }] },
      { logs: [{ message: JSON.stringify({ ...outbox, error: { message: secret } }) }] },
      { logs: [{ message: { ...outbox, timestamp: new Date(outbox.timestamp) } }] },
      { logs: [{ message: JSON.stringify({ ...outbox, operation: secret }) }] },
      { logs: [{ message: [JSON.stringify(outbox), secret] }] },
      { logs: [{ message: 'not-json-' + secret }] }
    ]) {
      const result = parseSanitizedDiagnosticEnvelope(input);
      expect(result.accepted).toBe(false);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });
});
