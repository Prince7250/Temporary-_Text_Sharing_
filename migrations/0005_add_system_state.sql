-- Add database-local authority state for Phase 4 failover fencing
CREATE TABLE system_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL,
  primary_db TEXT NOT NULL CHECK (primary_db IN ('POSTGRES', 'D1')),
  status TEXT NOT NULL CHECK (status IN ('PRIMARY', 'STANDBY', 'READONLY')),
  updated_at INTEGER NOT NULL
);

-- Initialize PostgreSQL as the primary at epoch 1
INSERT INTO system_state (id, epoch, primary_db, status, updated_at) 
VALUES (1, 1, 'POSTGRES', 'PRIMARY', CAST(strftime('%s', 'now') AS INTEGER));
