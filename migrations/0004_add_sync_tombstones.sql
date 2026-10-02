-- Migration to support idempotent Phase 2 D1 synchronization
-- We use a tombstone table to prevent stale CREATE/UPDATE queue events
-- from resurrecting a paste that has already been legitimately DELETEd.

CREATE TABLE IF NOT EXISTS sync_tombstones (
  id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);
