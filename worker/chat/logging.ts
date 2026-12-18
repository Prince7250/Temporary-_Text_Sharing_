/** Private Chat diagnostics: fixed labels only, never user data or exception objects. */
const eventCategories = {
  pg_archival_succeeded: null,
  pg_archival_failed: 'pg_archival_error',
  ws_storage_transaction_failed: 'storage_error',
  proof_storage_transaction_failed: 'storage_error',
  voice_cleanup_retry: 'r2_delete_error',
  outbox_pending_retry: 'outbox_pending',
  voice_r2_delete_failed: 'r2_delete_error',
  outbox_sender_missing: 'sender_missing',
  outbox_message_conflict: 'message_conflict',
  outbox_voice_conflict: 'voice_conflict',
  outbox_pg_sync_failed: 'pg_sync_error'
} as const;

export type ChatDiagnosticEvent = keyof typeof eventCategories;

export function emitChatDiagnostic(event: ChatDiagnosticEvent): void {
  try {
    if (!Object.prototype.hasOwnProperty.call(eventCategories, event)) return;
    const category = eventCategories[event];
    const record: Record<string, string> = {
      component: 'private-chat',
      event,
      timestamp: new Date().toISOString()
    };
    if (category) record.error_category = category;
    const serialized = JSON.stringify(record);
    if (category) console.error(serialized);
    else console.log(serialized);
  } catch {
    // Diagnostic logging must not affect chat state, retries, or responses.
  }
}
