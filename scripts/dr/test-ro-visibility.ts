import { Client } from 'pg';

/**
 * Validates that the read-only role can successfully see rows in the pastes table.
 * Designed to be executed locally by an authorized administrator using environment variables.
 * 
 * Usage:
 * PG_RO_URL="postgresql://txtli_read_only:PASSWORD@db.mrdbfqqwzvnbfyivmbmh.supabase.co:5432/postgres" npx tsx scripts/dr/test-ro-visibility.ts
 */
async function main() {
  const connectionString = process.env.PG_RO_URL;
  
  if (!connectionString) {
    console.error('FATAL: PG_RO_URL environment variable is missing.');
    console.error('Usage: PG_RO_URL="<connection_string>" npx tsx scripts/dr/test-ro-visibility.ts');
    process.exit(1);
  }

  // Prevent accidental execution against the write-capable user
  if (connectionString.includes('postgres:') && !connectionString.includes('txtli_read_only')) {
    console.error('FATAL: The provided connection string appears to use the superuser account.');
    console.error('This script must be executed using the txtli_read_only credentials.');
    process.exit(1);
  }

  const client = new Client({ connectionString });

  try {
    console.log('Connecting to PostgreSQL...');
    await client.connect();

    console.log('Connected. Verifying identity...');
    const userRes = await client.query('SELECT current_user');
    const roleName = userRes.rows[0].current_user;
    
    if (roleName !== 'txtli_read_only') {
      console.error(`FATAL: Authenticated as '${roleName}', but expected 'txtli_read_only'.`);
      process.exit(1);
    }

    const rlsRes = await client.query('SELECT rolbypassrls FROM pg_roles WHERE rolname = $1', [roleName]);
    const hasBypassRls = rlsRes.rows[0]?.rolbypassrls || false;
    
    console.log(`Identity verified: ${roleName} (BYPASSRLS: ${hasBypassRls})`);
    console.log('Querying row counts...');
    
    const pastesRes = await client.query('SELECT count(*) FROM pastes_metadata_vw');
    const systemStateRes = await client.query('SELECT count(*) FROM system_state');
    const tombstonesRes = await client.query('SELECT count(*) FROM sync_tombstones');

    const pastesCount = parseInt(pastesRes.rows[0].count, 10);
    const systemStateCount = parseInt(systemStateRes.rows[0].count, 10);
    const tombstonesCount = parseInt(tombstonesRes.rows[0].count, 10);

    console.log('\n--- Row Visibility Results ---');
    console.log(`Role:         ${roleName}`);
    console.log(`BYPASSRLS:    ${hasBypassRls}`);
    console.log(`pastes_metadata_vw:       ${pastesCount}`);
    console.log(`sync_tombstones:   ${tombstonesCount}`);
    console.log(`system_state: ${systemStateCount}`);
    console.log('------------------------------\n');

    if (pastesCount === 0) {
      console.warn('WARNING: `pastes_metadata_vw` count is 0.');
      console.warn('This might mean the table is actually empty, or that the view is not configured');
      console.warn('correctly as a security definer bypassing underlying RLS.');
    } else {
      console.log('SUCCESS: The role can successfully view metadata rows.');
    }

    console.log('\n--- Negative Access Testing ---');
    try {
      await client.query('SELECT content FROM pastes LIMIT 1');
      console.error('FATAL EXPOSURE: The read-only role successfully queried `content` from `pastes`. The database is vulnerable!');
      process.exit(1);
    } catch (e: any) {
      if (e.message.includes('permission denied')) {
        console.log('SUCCESS: Direct access to `content` was correctly denied by the database.');
      } else {
        console.error('UNEXPECTED ERROR during negative testing:', e.message);
      }
    }

    try {
      await client.query('SELECT password_hash FROM pastes LIMIT 1');
      console.error('FATAL EXPOSURE: The read-only role successfully queried `password_hash` from `pastes`. The database is vulnerable!');
      process.exit(1);
    } catch (e: any) {
      if (e.message.includes('permission denied')) {
        console.log('SUCCESS: Direct access to `password_hash` was correctly denied by the database.');
      } else {
        console.error('UNEXPECTED ERROR during negative testing:', e.message);
      }
    }

  } catch (err: any) {
    console.error('Database connection or query failed:', err.message);
  } finally {
    await client.end();
  }
}

main().catch(console.error);
