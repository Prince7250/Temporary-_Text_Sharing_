-- Migration number: 0002 	 2026-09-04T00:00:00.000Z
ALTER TABLE pastes ADD COLUMN password_hash TEXT;
ALTER TABLE pastes ADD COLUMN password_salt TEXT;
