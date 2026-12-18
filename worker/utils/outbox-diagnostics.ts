export type OutboxStage =
  | 'pg_connect' | 'pg_authority' | 'pg_begin' | 'pg_apply'
  | 'pg_commit' | 'pg_disconnect' | 'pg_rollback' | 'd1_ack' | 'queue_validation';

export type OutboxDiagnosticEvent =
  | 'pg_connect_started' | 'pg_connect_succeeded'
  | 'pg_authority_started' | 'pg_authority_succeeded'
  | 'pg_begin_started' | 'pg_begin_succeeded'
  | 'pg_apply_started' | 'pg_apply_succeeded'
  | 'pg_lock_started' | 'pg_lock_succeeded'
  | 'pg_query_timeout' | 'pg_lock_timeout' | 'pg_operation_deadline'
  | 'outbox_lease_acquired' | 'd1_ack_guard_failed'
  | 'pg_commit_started' | 'pg_commit_succeeded'
  | 'd1_ack_started' | 'd1_ack_succeeded'
  | 'pg_rollback_failed' | 'outbox_event_failed'
  | 'outbox_event_deadline' | 'outbox_lease_lost'
  | 'scheduled_sweep_failed' | 'queue_event_failed' | 'queue_event_dropped_stale';

export interface OutboxDiagnosticContext {
  sequenceId?: number;
  operation?: string;
  retryCount?: number;
  staging: boolean;
  stage?: OutboxStage;
  connectionPhase?: 'preflight' | 'fence' | 'apply';
}

const verboseEvents = new Set<OutboxDiagnosticEvent>([
  'pg_connect_started', 'pg_connect_succeeded', 'pg_authority_started',
  'pg_authority_succeeded', 'pg_begin_started', 'pg_begin_succeeded',
  'pg_apply_started', 'pg_apply_succeeded', 'pg_lock_started', 'pg_lock_succeeded',
  'pg_query_timeout', 'pg_lock_timeout', 'pg_operation_deadline',
  'outbox_lease_acquired', 'd1_ack_guard_failed',
  'pg_commit_started', 'pg_commit_succeeded',
  'd1_ack_started', 'd1_ack_succeeded', 'queue_event_dropped_stale',
  'outbox_event_deadline', 'outbox_lease_lost'
]);

const sqlstateClasses = new Set([
  '00', '01', '02', '03', '08', '09', '0A', '0B', '0F', '0L', '0P', '0Z',
  '20', '21', '22', '23', '24', '25', '26', '27', '28', '2B', '2D', '2F',
  '34', '38', '39', '3B', '3D', '3F', '40', '42', '44', '53', '54', '55',
  '57', '58', 'F0', 'HV', 'P0', 'XX'
]);

export function validatedSqlstate(error: unknown): string | undefined {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return undefined;
    return sqlstateClasses.has(code.slice(0, 2)) ? code : undefined;
  } catch {
    return undefined;
  }
}

function category(stage: OutboxStage | undefined, sqlstate: string | undefined): string {
  if (stage === 'pg_connect') return sqlstate?.startsWith('28') ? 'pg_authentication_error' : 'pg_connection_error';
  if (stage === 'pg_authority') return 'pg_authority_error';
  if (stage === 'pg_begin') return 'pg_begin_error';
  if (stage === 'pg_apply') return 'pg_apply_error';
  if (stage === 'pg_commit') return 'pg_commit_outcome_unknown';
  if (stage === 'pg_disconnect') return 'pg_disconnect_error';
  if (stage === 'pg_rollback') return 'pg_rollback_error';
  if (stage === 'd1_ack') return 'd1_ack_error';
  if (stage === 'queue_validation') return 'queue_validation_error';
  return 'outbox_processing_error';
}

/** All output fields are constructed from fixed names and validated primitive values. Logging never throws. */
export function emitOutboxDiagnostic(
  event: OutboxDiagnosticEvent,
  context: OutboxDiagnosticContext,
  error?: unknown,
  originalFailureStage?: OutboxStage
): void {
  if (verboseEvents.has(event) && !context.staging) return;
  try {
    const record: Record<string, string | number> = {
      component: 'outbox-sweeper', event, timestamp: new Date().toISOString()
    };
    if (Number.isSafeInteger(context.sequenceId) && (context.sequenceId as number) >= 0) record.sequence_id = context.sequenceId as number;
    if (context.operation === 'CREATE' || context.operation === 'UPDATE_VIEWS' || context.operation === 'DELETE') record.operation = context.operation;
    else if (context.operation !== undefined) record.operation = 'UNKNOWN';
    if (Number.isSafeInteger(context.retryCount) && (context.retryCount as number) >= 0) record.retry_count = context.retryCount as number;
    if (context.stage) record.stage = context.stage;
    if (context.connectionPhase) record.connection_phase = context.connectionPhase;
    if (originalFailureStage) record.original_failure_stage = originalFailureStage;
    if (event === 'outbox_event_failed' || event === 'pg_rollback_failed' || event === 'scheduled_sweep_failed' || event === 'queue_event_failed') {
      const sqlstate = validatedSqlstate(error);
      record.error_category = category(context.stage, sqlstate);
      if (sqlstate) record.sqlstate = sqlstate;
      if (context.stage === 'pg_commit') record.outcome = 'unknown';
    }
    const serialized = JSON.stringify(record);
    if (event === 'outbox_event_failed' || event === 'pg_rollback_failed' || event === 'scheduled_sweep_failed' || event === 'queue_event_failed') console.error(serialized);
    else console.log(serialized);
  } catch {
    // Diagnostic failures must not affect transactions, acknowledgments, or retries.
  }
}
