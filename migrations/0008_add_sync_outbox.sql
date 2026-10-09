
ALTER TABLE pastes ADD COLUMN version INTEGER DEFAULT 1;

ALTER TABLE sync_tombstones ADD COLUMN version INTEGER DEFAULT 1;

CREATE TABLE sync_outbox (
  sequence_id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation TEXT NOT NULL,
  paste_id TEXT NOT NULL,
  payload TEXT,
  epoch INTEGER NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT DEFAULT 'PENDING',
  locked_at INTEGER,
  retry_count INTEGER DEFAULT 0
);

CREATE INDEX idx_sync_outbox_status_created ON sync_outbox(status, created_at);

