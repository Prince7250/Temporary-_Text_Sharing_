/** Fixed-schema, staging-only diagnostics for the hourly scheduled handler. */
export type ScheduledStage = 'outbox_sweep' | 'paste_cleanup' | 'reconciliation' | 'chat_cleanup';
export type ScheduledStageOutcome = 'success' | 'skipped' | 'partial_failure';
export type ScheduledFinalOutcome = 'success' | 'degraded' | 'aborted';
export type ScheduledErrorCategory =
  | 'd1_authority_error' | 'outbox_processing_error'
  | 'paste_authority_skip' | 'paste_cleanup_error' | 'queue_publish_error'
  | 'reconciliation_error' | 'reconciliation_authority_skip' | 'reconciliation_partial_error'
  | 'chat_pg_error' | 'chat_r2_error' | 'dependency_unavailable'
  | 'unexpected_error';
export type ScheduledEvent =
  | 'scheduled_started' | 'scheduled_stage_started'
  | 'scheduled_stage_completed' | 'scheduled_stage_failed'
  | 'scheduled_completed';

export type ScheduledStatusReporter = (
  outcome: 'skipped' | 'partial_failure',
  category: ScheduledErrorCategory
) => void;

export interface ScheduledDiagnosticContext {
  staging: boolean;
  invocationId: string;
  scheduledTime?: string;
}

const stages = new Set<ScheduledStage>(['outbox_sweep', 'paste_cleanup', 'reconciliation', 'chat_cleanup']);
const stageOutcomes = new Set<ScheduledStageOutcome>(['success', 'skipped', 'partial_failure']);
const finalOutcomes = new Set<ScheduledFinalOutcome>(['success', 'degraded', 'aborted']);
const categories = new Set<ScheduledErrorCategory>([
  'd1_authority_error', 'outbox_processing_error', 'paste_authority_skip',
  'paste_cleanup_error', 'queue_publish_error', 'reconciliation_error',
  'reconciliation_authority_skip', 'reconciliation_partial_error',
  'chat_pg_error', 'chat_r2_error',
  'dependency_unavailable', 'unexpected_error'
]);
const events = new Set<ScheduledEvent>([
  'scheduled_started', 'scheduled_stage_started', 'scheduled_stage_completed',
  'scheduled_stage_failed', 'scheduled_completed'
]);
let fallbackSequence = 0;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fallbackPattern = /^local-[0-9a-z]+-[0-9]+$/;

/** Neither a malformed controller nor unavailable crypto may affect scheduled work. */
export function createScheduledDiagnosticContext(staging: boolean, controller: unknown): ScheduledDiagnosticContext {
  let invocationId: string;
  try {
    invocationId = crypto.randomUUID();
    if (!uuidPattern.test(invocationId)) throw new Error('Invalid local invocation ID');
  } catch {
    fallbackSequence += 1;
    invocationId = `local-${Date.now().toString(36)}-${fallbackSequence}`;
  }
  const context: ScheduledDiagnosticContext = { staging: staging === true, invocationId };
  try {
    const value = (controller as { scheduledTime?: unknown } | null)?.scheduledTime;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000) {
      context.scheduledTime = new Date(value).toISOString();
    }
  } catch {
    // Invalid or throwing controller properties are omitted.
  }
  return context;
}

/** A callback supplied by a caller must never change cleanup or retry behavior. */
export function reportScheduledStatus(
  reporter: ScheduledStatusReporter | undefined,
  outcome: 'skipped' | 'partial_failure',
  category: ScheduledErrorCategory
): void {
  try {
    reporter?.(outcome, category);
  } catch {
    // Diagnostics are always best effort.
  }
}

/** Retain one aggregate status without emitting per-row diagnostics. */
export function createScheduledStatusAccumulator(): {
  report: ScheduledStatusReporter;
  result: () => { outcome: ScheduledStageOutcome; category?: ScheduledErrorCategory };
} {
  let outcome: ScheduledStageOutcome = 'success';
  let category: ScheduledErrorCategory | undefined;
  return {
    report(next, nextCategory) {
      if (next === 'partial_failure' || outcome === 'success') {
        outcome = next;
        category = nextCategory;
      }
    },
    result: () => ({ outcome, category })
  };
}

export function emitScheduledDiagnostic(
  event: ScheduledEvent,
  context: ScheduledDiagnosticContext,
  detail: {
    stage?: ScheduledStage;
    outcome?: ScheduledStageOutcome | ScheduledFinalOutcome;
    errorCategory?: ScheduledErrorCategory;
    failureCount?: number;
    skipCount?: number;
  } = {}
): void {
  try {
    if (!context.staging || !events.has(event)) return;
    if (typeof context.invocationId !== 'string' ||
        !(uuidPattern.test(context.invocationId) || fallbackPattern.test(context.invocationId))) return;
    const record: Record<string, string | number> = {
      component: 'scheduled-handler',
      event,
      invocation_id: context.invocationId,
      timestamp: new Date().toISOString()
    };
    if (typeof context.scheduledTime === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(context.scheduledTime) &&
        Number.isFinite(Date.parse(context.scheduledTime)) &&
        new Date(context.scheduledTime).toISOString() === context.scheduledTime) {
      record.scheduled_time = context.scheduledTime;
    }
    if ((event === 'scheduled_stage_started' || event === 'scheduled_stage_completed' || event === 'scheduled_stage_failed') &&
        detail.stage && stages.has(detail.stage)) record.stage = detail.stage;
    if (event === 'scheduled_stage_completed' && detail.outcome && stageOutcomes.has(detail.outcome as ScheduledStageOutcome)) {
      record.outcome = detail.outcome;
    }
    if (event === 'scheduled_completed' && detail.outcome && finalOutcomes.has(detail.outcome as ScheduledFinalOutcome)) {
      record.outcome = detail.outcome;
    }
    if ((event === 'scheduled_stage_failed' || event === 'scheduled_stage_completed') &&
        detail.errorCategory && categories.has(detail.errorCategory)) record.error_category = detail.errorCategory;
    if (event === 'scheduled_completed') {
      if (Number.isSafeInteger(detail.failureCount) && (detail.failureCount as number) >= 0) record.failure_count = detail.failureCount as number;
      if (Number.isSafeInteger(detail.skipCount) && (detail.skipCount as number) >= 0) record.skip_count = detail.skipCount as number;
    }
    const serialized = JSON.stringify(record);
    if (event === 'scheduled_stage_failed') console.error(serialized);
    else console.log(serialized);
  } catch {
    // Logging, serialization, and hostile properties must never alter scheduled work.
  }
}
