-- Migration 0006: Add epoch to tombstones for Phase 4D reverse synchronization
ALTER TABLE sync_tombstones ADD COLUMN epoch INTEGER;
