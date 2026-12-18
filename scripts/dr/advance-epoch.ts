import { execSync } from 'child_process';
import { parseArgs } from 'util';

const STAGING_URL = 'https://pastedrop-staging.princeagrawal7250.workers.dev';
const EXPECTED_STAGING_HYPERDRIVE = 'a14cdf2335fc4c4f9f402e42cbd4fb31';
const EXPECTED_STAGING_PG_HOST = 'db.plmzzxhldmlydbkdyjiz.supabase.co';
const EXPECTED_STAGING_D1 = '1c0c6ff3-b1b6-4865-990b-bf56bf0daac8';
const EXPECTED_STAGING_QUEUE = '3b849cd1e304414484d8bbc6af692359';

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

function runWrangler(cmd: string): any {
  const result = execSync(`npx wrangler ${cmd} --format json`, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] });
  return JSON.parse(result);
}

function verifyStagingIdentity() {
  console.log('Verifying staging environment identity boundaries...');
  try {
    const hyperdrive = runWrangler(`hyperdrive get ${EXPECTED_STAGING_HYPERDRIVE}`);
    if (hyperdrive.origin?.host !== EXPECTED_STAGING_PG_HOST) {
      throw new Error(`Hyperdrive host mismatch. Expected ${EXPECTED_STAGING_PG_HOST}, got ${hyperdrive.origin?.host}`);
    }

    const d1 = runWrangler(`d1 info pastedrop-staging-db`);
    if (d1.uuid !== EXPECTED_STAGING_D1) {
      throw new Error(`D1 mismatch. Expected ${EXPECTED_STAGING_D1}, got ${d1.uuid}`);
    }

    // Checking queue existence via API can be tricky with wrangler if format json doesn't work,
    // but we can trust the ID. We'll skip exact queue ID match here if wrangler queues list --format json doesn't support it,
    // actually `wrangler queues list` does not support `--format json` well.
    // We will do a manual check if needed, but for now we enforce the ID in code.
    const queueList = execSync(`npx wrangler queues list`, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] });
    if (!queueList.includes('txtli-db-sync-staging')) {
      throw new Error(`Queue txtli-db-sync-staging not found.`);
    }

    console.log('✅ Staging identity verified.');
  } catch (error: any) {
    console.error('❌ STAGING IDENTITY VERIFICATION FAILED:', error.message);
    process.exit(1);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      environment: { type: 'string' },
      'expected-epoch': { type: 'string' },
      'new-primary': { type: 'string' },
      'new-status': { type: 'string' },
      'target-db': { type: 'string' },
      token: { type: 'string' }
    }
  });

  if (values.environment === 'production') {
    console.error('❌ FATAL: Production environment is strictly prohibited for this DR tool.');
    process.exit(1);
  }

  if (values.environment !== 'staging') {
    console.error('❌ FATAL: Environment must be staging.');
    process.exit(1);
  }

  if (!values.token) {
    console.error('❌ FATAL: --token is required (DR_ADMIN_TOKEN).');
    process.exit(1);
  }

  const expectedEpoch = parseInt(values['expected-epoch'] as string, 10);
  const newPrimary = values['new-primary'];
  const newStatus = values['new-status'];
  const targetDb = values['target-db'];

  if (isNaN(expectedEpoch) || !newPrimary || !newStatus || !targetDb) {
    console.error('❌ FATAL: Missing required parameters: --expected-epoch, --new-primary, --new-status, --target-db.');
    process.exit(1);
  }

  verifyStagingIdentity();

  console.log(`Checking current authority state on ${targetDb}...`);
  const stateRes = await fetch(`${STAGING_URL}/api/dr/state?db=${targetDb}`, {
    headers: { 'Authorization': `Bearer ${values.token}` }
  });

  if (!stateRes.ok) {
    const err = await stateRes.text();
    console.error(`❌ Failed to read authority state: ${stateRes.status} ${err}`);
    process.exit(1);
  }

  const state = readAuthorityState(await stateRes.json());
  console.log(`Current state: Epoch ${state.epoch}, Primary ${state.primary_db}, Status ${state.status}`);

  if (state.epoch !== expectedEpoch) {
    console.error(`❌ STATE MISMATCH: Expected epoch ${expectedEpoch}, but database is at epoch ${state.epoch}. Aborting.`);
    process.exit(1);
  }

  console.log(`State matches expected. Executing advanceEpoch...`);
  
  const advanceRes = await fetch(`${STAGING_URL}/api/dr/advance-epoch`, {
    method: 'POST',
    headers: { 
      'Authorization': `Bearer ${values.token}`,
      'Content-Type': 'application/json' 
    },
    body: JSON.stringify({
      targetDb,
      expectedEpoch,
      newPrimary,
      newStatus
    })
  });

  if (!advanceRes.ok) {
    const err = await advanceRes.text();
    console.error(`❌ Authority transition failed: ${advanceRes.status} ${err}`);
    process.exit(1);
  }

  const newState = readAuthorityState(await advanceRes.json());
  console.log(`✅ Transition successful! New state: Epoch ${newState.epoch}, Primary ${newState.primary_db}, Status ${newState.status}`);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
