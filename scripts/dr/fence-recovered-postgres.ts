import { PostgresAdapter } from '../../worker/db/postgres';
import * as dotenv from 'dotenv';
import { parseArgs } from 'util';
import * as process from 'process';

dotenv.config();

async function main() {
  const { values } = parseArgs({
    options: {
      environment: { type: 'string' }
    }
  });

  if (values.environment !== 'staging') {
    console.error('FATAL: This script must be run with --environment=staging');
    process.exit(1);
  }

  const connectionString = process.env.HYPERDRIVE_CONNECTION_STRING || process.env.PG_CONNECTION_STRING;
  if (!connectionString) {
    console.error('FATAL: HYPERDRIVE_CONNECTION_STRING or PG_CONNECTION_STRING environment variable is missing.');
    process.exit(1);
  }

  // Production check via connection string (fail closed against prod)
  if (!connectionString.includes('staging') && !connectionString.includes('test')) {
    if (connectionString.includes('prod')) {
      console.error('FATAL: Connection string appears to point to production. Refusing to run.');
      process.exit(1);
    }
  }
  
  if (process.env.ENVIRONMENT === 'production') {
    console.error('FATAL: Current environment is set to production. Refusing to run.');
    process.exit(1);
  }

  const pg = new PostgresAdapter(connectionString);
  
  console.log('Connecting to PostgreSQL to verify authority state...');
  let currentState;
  try {
    currentState = await pg.getAuthorityState();
  } catch (err: any) {
    console.error('FATAL: Failed to connect to PostgreSQL:', err.message);
    process.exit(1);
  }

  if (!currentState) {
    console.error('FATAL: PostgreSQL has no authority state.');
    process.exit(1);
  }

  console.log(`Current PG state: epoch=${currentState.epoch}, primary_db=${currentState.primary_db}, status=${currentState.status}`);

  if (currentState.epoch !== 2 || currentState.primary_db !== 'POSTGRES' || currentState.status !== 'PRIMARY') {
    if (currentState.epoch === 3 && currentState.primary_db === 'D1' && currentState.status === 'STANDBY') {
      console.log('PG is already fenced at epoch=3 D1 STANDBY. Nothing to do.');
      process.exit(0);
    }
    console.error('FATAL: PostgreSQL is not in the exact expected pre-fencing state (epoch=2, POSTGRES, PRIMARY).');
    process.exit(1);
  }

  console.log('PostgreSQL state verified. Proceeding with atomic fencing transition...');
  console.log('Transition: epoch=2 POSTGRES PRIMARY -> epoch=3 D1 STANDBY');

  const result = await pg.advanceEpoch(2, 'D1', 'STANDBY');
  
  if (!result) {
    console.error('FATAL: Failed to advance epoch. State may have changed concurrently.');
    process.exit(1);
  }

  console.log('Fencing transaction committed successfully. Verifying final state...');
  
  const finalState = await pg.getAuthorityState();
  if (!finalState) {
    console.error('FATAL: Failed to read state back after fencing.');
    process.exit(1);
  }
  
  console.log(`Final PG state: epoch=${finalState.epoch}, primary_db=${finalState.primary_db}, status=${finalState.status}`);

  if (finalState.epoch !== 3 || finalState.primary_db !== 'D1' || finalState.status !== 'STANDBY') {
    console.error('FATAL: Fencing transition succeeded but final state verification failed!');
    process.exit(1);
  }

  console.log('PostgreSQL has been successfully fenced and is ready for Hyperdrive reconnection.');
  process.exit(0);
}

main().catch(err => {
  console.error('Unhandled fatal error:', err);
  process.exit(1);
});
