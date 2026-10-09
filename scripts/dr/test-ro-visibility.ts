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

    console.log('Connected. Querying row counts...');
    
    const pastesRes = await client.query('SELECT count(*) FROM pastes');
    const systemStateRes = await client.query('SELECT count(*) FROM system_state');
    const tombstonesRes = await client.query('SELECT count(*) FROM tombstones');

    const pastesCount = parseInt(pastesRes.rows[0].count, 10);
    const systemStateCount = parseInt(systemStateRes.rows[0].count, 10);
    const tombstonesCount = parseInt(tombstonesRes.rows[0].count, 10);

    console.log('\n--- Row Visibility Results ---');
    console.log(`pastes:       ${pastesCount}`);
    console.log(`tombstones:   ${tombstonesCount}`);
    console.log(`system_state: ${systemStateCount}`);
    console.log('------------------------------\n');

    if (pastesCount === 0) {
      console.warn('WARNING: `pastes` count is 0.');
      console.warn('This is highly likely caused by missing BYPASSRLS on the `txtli_read_only` role.');
      console.warn('Supabase enables Row Level Security (RLS) on tables. Because `txtli_read_only`');
      console.warn('does not own the table and has no explicitly configured RLS policies, the default-deny');
      console.warn('behavior hides all rows from this user, despite having SELECT privileges.');
    } else {
      console.log('SUCCESS: The role can successfully bypass RLS and view rows.');
    }

  } catch (err: any) {
    console.error('Database connection or query failed:', err.message);
  } finally {
    await client.end();
  }
}

main().catch(console.error);
