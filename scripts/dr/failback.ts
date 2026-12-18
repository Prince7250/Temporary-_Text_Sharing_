import { execSync } from 'child_process';
import { parseArgs } from 'util';

const STAGING_URL = 'https://pastedrop-staging.princeagrawal7250.workers.dev';

function readAuthorityState(value: unknown): { epoch: number; primary_db: string; status: string } {
  if (!value || typeof value !== 'object' || !('state' in value)) throw new Error('Missing authority state');
  const state = value.state;
  if (!state || typeof state !== 'object' || !('epoch' in state) || !('primary_db' in state) || !('status' in state)
    || typeof state.epoch !== 'number' || !Number.isSafeInteger(state.epoch)
    || typeof state.primary_db !== 'string' || typeof state.status !== 'string') {
    throw new Error('Invalid authority state');
  }
  return { epoch: state.epoch, primary_db: state.primary_db, status: state.status };
}

async function drFetch(endpoint: string, method: string, token: string, body?: any) {
  const res = await fetch(`${STAGING_URL}/api/dr/${endpoint}`, {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

async function main() {
  const { values } = parseArgs({
    options: {
      environment: { type: 'string' },
      token: { type: 'string' }
    }
  });

  if (values.environment !== 'staging') {
    console.error('FATAL: Environment must be staging.');
    process.exit(1);
  }

  if (!values.token) {
    console.error('FATAL: --token is required.');
    process.exit(1);
  }

  const token = values.token as string;

  console.log('Step 1: Validating D1 is currently Authoritative...');
  const d1State = readAuthorityState(await drFetch('state?db=D1', 'GET', token));
  if (d1State.primary_db !== 'D1') {
    console.error(`Precondition failed. D1 primary: ${d1State.primary_db}`);
    process.exit(1);
  }
  const expectedEpoch = d1State.epoch;
  console.log(`D1 is Authoritative at Epoch ${expectedEpoch}.`);

  console.log('Step 2: Quiescing D1 (Setting to READONLY)...');
  if (d1State.status !== 'READONLY') {
    await drFetch('advance-epoch', 'POST', token, {
      targetDb: 'D1',
      expectedEpoch: expectedEpoch,
      newPrimary: 'D1',
      newStatus: 'READONLY'
    });
    console.log('D1 is now READONLY.');
  }

  console.log('Step 3: Verifying Reverse Synchronization completion programmatically...');
  try {
    await drFetch('verify', 'GET', token);
    console.log('Reverse-sync verification passed. D1 matches PostgreSQL exactly.');
  } catch (err: any) {
    console.error(`Verification failed: ${err.message}`);
    process.exit(1);
  }

  console.log(`Step 4: Promoting PostgreSQL to Epoch ${expectedEpoch + 1} (PRIMARY)...`);
  const pgState = readAuthorityState(await drFetch('state?db=POSTGRES', 'GET', token));
  if (pgState.epoch !== expectedEpoch) {
    console.error(`PostgreSQL is not at epoch ${expectedEpoch}. Currently at ${pgState.epoch}.`);
    process.exit(1);
  }
  
  await drFetch('advance-epoch', 'POST', token, {
    targetDb: 'POSTGRES',
    expectedEpoch: expectedEpoch,
    newPrimary: 'POSTGRES',
    newStatus: 'PRIMARY'
  });
  console.log(`PostgreSQL is now PRIMARY at Epoch ${expectedEpoch + 1}.`);

  console.log(`Step 5: Demoting D1 to Epoch ${expectedEpoch + 1} (STANDBY)...`);
  await drFetch('advance-epoch', 'POST', token, {
    targetDb: 'D1',
    expectedEpoch: expectedEpoch, // the epoch before the advance
    newPrimary: 'POSTGRES',
    newStatus: 'STANDBY'
  });
  console.log(`D1 is now STANDBY at Epoch ${expectedEpoch + 1}.`);

  console.log('Failback to PostgreSQL successful! No split-brain possible.');
}

main().catch(err => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
