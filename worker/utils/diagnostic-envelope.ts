/** Local tail filter: output only reconstructed, allowlisted diagnostic fields. */
const outboxEvents = new Set([
  'pg_connect_started', 'pg_connect_succeeded', 'pg_authority_started',
  'pg_authority_succeeded', 'pg_begin_started', 'pg_begin_succeeded',
  'pg_apply_started', 'pg_apply_succeeded', 'pg_lock_started', 'pg_lock_succeeded',
  'pg_query_timeout', 'pg_lock_timeout', 'pg_operation_deadline',
  'outbox_lease_acquired', 'd1_ack_guard_failed',
  'pg_commit_started', 'pg_commit_succeeded',
  'd1_ack_started', 'd1_ack_succeeded', 'pg_rollback_failed',
  'outbox_event_failed', 'outbox_event_deadline', 'outbox_lease_lost',
  'scheduled_sweep_failed', 'queue_event_failed', 'queue_event_dropped_stale'
]);
const scheduledEvents = new Set([
  'scheduled_started', 'scheduled_stage_started', 'scheduled_stage_completed',
  'scheduled_stage_failed', 'scheduled_completed'
]);
const outboxKeys = new Set([
  'component', 'event', 'timestamp', 'sequence_id', 'operation', 'retry_count',
  'stage', 'connection_phase', 'original_failure_stage', 'error_category',
  'sqlstate', 'outcome'
]);
const scheduledKeys = new Set([
  'component', 'event', 'timestamp', 'invocation_id', 'scheduled_time',
  'stage', 'outcome', 'error_category', 'failure_count', 'skip_count'
]);
const safeString = /^[a-z][a-z0-9_]*$/;
const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const stages = new Set(['pg_connect', 'pg_authority', 'pg_begin', 'pg_apply', 'pg_commit',
  'pg_disconnect', 'pg_rollback', 'd1_ack', 'queue_validation', 'outbox_sweep',
  'paste_cleanup', 'reconciliation', 'chat_cleanup']);
const categories = new Set([
  'pg_authentication_error', 'pg_connection_error', 'pg_authority_error', 'pg_begin_error',
  'pg_apply_error', 'pg_commit_outcome_unknown', 'pg_disconnect_error', 'pg_rollback_error',
  'd1_ack_error', 'queue_validation_error', 'outbox_processing_error',
  'd1_authority_error', 'paste_authority_skip', 'paste_cleanup_error',
  'queue_publish_error', 'reconciliation_error', 'reconciliation_authority_skip',
  'reconciliation_partial_error', 'chat_pg_error', 'chat_r2_error',
  'dependency_unavailable', 'unexpected_error'
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fallbackId = /^local-[0-9a-z]+-[0-9]+$/;

export type DiagnosticEnvelopeResult =
  | { accepted: true; record: Record<string, string | number> }
  | { accepted: false; reason: 'shape' | 'schema' | 'value' };

export function parseSanitizedDiagnosticEnvelope(input: unknown): DiagnosticEnvelopeResult {
  try {
    const envelope = typeof input === 'string' ? JSON.parse(input) : input;
    const log = typeof envelope === 'object' && envelope !== null &&
      Array.isArray((envelope as { logs?: unknown }).logs)
      ? (envelope as { logs: unknown[] }).logs.length === 1
        ? (envelope as { logs: unknown[] }).logs[0] : null
      : envelope;
    const messageValue = typeof log === 'object' && log !== null && 'message' in log
      ? (log as { message: unknown }).message : log;
    const message = Array.isArray(messageValue)
      ? messageValue.length === 1 ? messageValue[0] : null
      : messageValue;
    const record = typeof message === 'string' ? JSON.parse(message) : message;
    if (!record || typeof record !== 'object' || Array.isArray(record)) return { accepted: false, reason: 'shape' };
    const source = record as Record<string, unknown>;
    const outbox = source.component === 'outbox-sweeper' && outboxEvents.has(source.event as string);
    const scheduled = source.component === 'scheduled-handler' && scheduledEvents.has(source.event as string);
    if (!outbox && !scheduled) return { accepted: false, reason: 'schema' };
    const keys = outbox ? outboxKeys : scheduledKeys;
    if (Object.keys(source).some(key => !keys.has(key))) return { accepted: false, reason: 'schema' };
    if (typeof source.timestamp !== 'string' || !iso.test(source.timestamp) ||
      !Number.isFinite(Date.parse(source.timestamp)) || new Date(source.timestamp).toISOString() !== source.timestamp) {
      return { accepted: false, reason: 'value' };
    }
    const clean: Record<string, string | number> = {};
    for (const key of Object.keys(source)) {
      const value = source[key];
      if (key === 'sequence_id' || key === 'retry_count' || key === 'failure_count' || key === 'skip_count') {
        if (!Number.isSafeInteger(value) || (value as number) < 0) return { accepted: false, reason: 'value' };
      } else {
        if (typeof value !== 'string' || value.length > 128) return { accepted: false, reason: 'value' };
        if (key === 'scheduled_time') {
          if (!iso.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) return { accepted: false, reason: 'value' };
        } else if (key === 'invocation_id') {
          if (!(uuid.test(value) || fallbackId.test(value))) return { accepted: false, reason: 'value' };
        } else if (key === 'stage' || key === 'original_failure_stage') {
          if (!stages.has(value)) return { accepted: false, reason: 'value' };
        } else if (key === 'operation') {
          if (!['CREATE', 'UPDATE_VIEWS', 'DELETE', 'UNKNOWN'].includes(value)) return { accepted: false, reason: 'value' };
        } else if (key === 'connection_phase') {
          if (!['preflight', 'fence', 'apply'].includes(value)) return { accepted: false, reason: 'value' };
        } else if (key === 'outcome') {
          if (!['unknown', 'success', 'skipped', 'partial_failure', 'degraded', 'aborted'].includes(value)) return { accepted: false, reason: 'value' };
        } else if (key === 'error_category') {
          if (!categories.has(value)) return { accepted: false, reason: 'value' };
        } else if (key === 'sqlstate') {
          if (!/^[0-9A-Z]{5}$/.test(value)) return { accepted: false, reason: 'value' };
        } else if (key !== 'timestamp' && key !== 'component' && key !== 'event' && !safeString.test(value)) {
          return { accepted: false, reason: 'value' };
        }
      }
      clean[key] = value as string | number;
    }
    if (scheduled && typeof source.invocation_id !== 'string') return { accepted: false, reason: 'value' };
    if (outbox && source.sequence_id !== undefined && !Number.isSafeInteger(source.sequence_id)) {
      return { accepted: false, reason: 'value' };
    }
    return { accepted: true, record: clean };
  } catch {
    return { accepted: false, reason: 'shape' };
  }
}
