import { Client } from 'pg';
import * as dotenv from 'dotenv';
import { resolve } from 'path';

dotenv.config({ path: resolve(process.cwd(), '.env.staging') });

async function initPostgres() {
  const connectionString = process.env.HYPERDRIVE_CONNECTION_STRING || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('HYPERDRIVE_CONNECTION_STRING or DATABASE_URL must be defined');
  }

  const client = new Client({ connectionString });
  await client.connect();

  console.log('Connected to PostgreSQL. Checking system state...');

  try {
    await client.query('BEGIN');

    // Check if system_state exists
    const tableCheck = await client.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'system_state'
      ) as exists;
    `);

    if (tableCheck.rows[0].exists) {
      const stateRes = await client.query('SELECT * FROM system_state WHERE id = 1');
      if (stateRes.rows.length > 0) {
        const state = stateRes.rows[0];
        console.log(`Current system state: Epoch ${state.epoch}, Primary ${state.primary_db}, Status ${state.status}`);
        
        if (state.epoch > 1) {
          throw new Error(`Cannot initialize: Database is already at epoch ${state.epoch}. Initialization is only for epoch 1 or empty databases.`);
        }
        if (state.primary_db !== 'D1') {
          throw new Error(`Cannot initialize: Primary DB is currently ${state.primary_db}, expecting D1.`);
        }
      }
    }

    console.log('Initializing schema...');
    
    await client.query(`
      CREATE TABLE IF NOT EXISTS pastes (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        password_hash TEXT,
        password_salt TEXT,
        max_views INTEGER,
        views_remaining INTEGER,
        version INTEGER DEFAULT 1
      );
    `);

    // Ensure idempotency for older phase 4 schemas
    await client.query(`
      ALTER TABLE pastes ADD COLUMN IF NOT EXISTS version INTEGER DEFAULT 1;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS sync_tombstones (
        id TEXT PRIMARY KEY,
        deleted_at INTEGER NOT NULL,
        epoch INTEGER,
        version INTEGER NOT NULL DEFAULT 1
      );
    `);

    await client.query(`
      ALTER TABLE sync_tombstones ADD COLUMN IF NOT EXISTS epoch INTEGER;
      ALTER TABLE sync_tombstones ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS system_state (
        id INTEGER PRIMARY KEY,
        epoch INTEGER NOT NULL,
        primary_db TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    console.log('Setting system state to STANDBY / Epoch 1...');
    await client.query(`
      INSERT INTO system_state (id, epoch, primary_db, status, updated_at)
      VALUES (1, 1, 'D1', 'STANDBY', extract(epoch from now()))
      ON CONFLICT (id) DO UPDATE SET 
        epoch = EXCLUDED.epoch, 
        primary_db = EXCLUDED.primary_db, 
        status = EXCLUDED.status
      WHERE system_state.epoch <= 1;
    `);

    await client.query('COMMIT');
    console.log('PostgreSQL initialization complete.');

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Initialization failed:', err);
    process.exit(1);
  } finally {
    await client.end();
  }
}

initPostgres();
