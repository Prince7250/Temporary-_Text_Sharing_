import { Client } from 'pg';

/**
 * Validates that the read-only role can successfully see rows in the pastes table.
 * Designed to be executed locally by an authorized administrator using environment variables.
 * 
 * Usage:
 * PG_RO_URL="postgresql://txtli_read_only:PASSWORD@db.mrdbfqqwzvnbfyivmbmh.supabase.co:5432/postgres" npx tsx scripts/dr/test-ro-visibility.ts
 */

export function isPermissionDeniedError(err: any): boolean {
  if (!err) return false;
  // PostgreSQL 42501 = ERRCODE_INSUFFICIENT_PRIVILEGE
  if (err.code === '42501') return true;
  if (typeof err.message === 'string' && err.message.toLowerCase().includes('permission denied')) return true;
  return false;
}

export function sanitizeErrorMessage(msg: string): string {
  if (!msg) return '';
  return msg
    .replace(/postgres(ql)?:\/\/[^@\s]+@[^\s]+/gi, 'postgresql://<REDACTED>@<HOST>/<DB>')
    .replace(/password(=|:|\s+)[^\s;,]+/gi, 'password=<REDACTED>');
}

export async function main() {
  const connectionString = process.env.PG_RO_URL;
  
  if (!connectionString) {
    console.error('FATAL: PG_RO_URL environment variable is missing.');
    console.error('Usage: PG_RO_URL="<connection_string>" npx tsx scripts/dr/test-ro-visibility.ts');
    process.exit(1);
    return;
  }

  // Prevent accidental fallback to or reuse of write-capable connection strings
  if (process.env.DATABASE_URL && process.env.DATABASE_URL === connectionString) {
    console.error('FATAL: PG_RO_URL matches DATABASE_URL. The verifier connection must be isolated from write-capable application credentials.');
    process.exit(1);
    return;
  }
  if (process.env.HYPERDRIVE_URL && process.env.HYPERDRIVE_URL === connectionString) {
    console.error('FATAL: PG_RO_URL matches HYPERDRIVE_URL. The verifier connection must be isolated from Hyperdrive credentials.');
    process.exit(1);
    return;
  }

  try {
    const url = new URL(connectionString);
    if (url.username !== 'txtli_read_only') {
      console.error(`FATAL: The provided connection string authenticates as '${url.username}' instead of 'txtli_read_only'.`);
      console.error('This script must be executed strictly using the txtli_read_only credentials.');
      process.exit(1);
      return;
    }
  } catch (e) {
    console.error('FATAL: PG_RO_URL must be a valid PostgreSQL connection URL.');
    process.exit(1);
    return;
  }

  const client = new Client({ connectionString });

  try {
    console.log('Connecting to PostgreSQL using dedicated read-only verifier credentials...');
    await client.connect();

    console.log('Connected. Verifying identity...');
    const userRes = await client.query('SELECT current_user');
    const roleName = userRes.rows[0]?.current_user;
    
    if (roleName !== 'txtli_read_only') {
      console.error(`FATAL: Authenticated as '${roleName}', but expected 'txtli_read_only'.`);
      process.exit(1);
      return;
    }

    const rlsRes = await client.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1', [roleName]);
    const hasSuperuser = rlsRes.rows[0]?.rolsuper || false;
    const hasBypassRls = rlsRes.rows[0]?.rolbypassrls || false;
    
    if (hasSuperuser || hasBypassRls) {
      console.error(`FATAL: Authenticated role '${roleName}' has superuser (${hasSuperuser}) or BYPASSRLS (${hasBypassRls}). This is a critical security violation.`);
      process.exit(1);
      return;
    }
    
    console.log(`Identity verified: ${roleName} (Superuser: false, BYPASSRLS: false)`);
    console.log('Querying synchronization metadata counts...');
    
    const pastesRes = await client.query('SELECT count(*) FROM pastes_metadata_vw');
    const systemStateRes = await client.query('SELECT count(*) FROM system_state');
    const tombstonesRes = await client.query('SELECT count(*) FROM sync_tombstones');

    const pastesCount = parseInt(pastesRes.rows[0]?.count || '0', 10);
    const systemStateCount = parseInt(systemStateRes.rows[0]?.count || '0', 10);
    const tombstonesCount = parseInt(tombstonesRes.rows[0]?.count || '0', 10);

    console.log('\n--- Row Visibility Results ---');
    console.log(`Role:               ${roleName}`);
    console.log(`pastes_metadata_vw: ${pastesCount}`);
    console.log(`sync_tombstones:    ${tombstonesCount}`);
    console.log(`system_state:       ${systemStateCount}`);
    console.log('------------------------------\n');

    if (pastesCount === 0) {
      console.warn('NOTICE: `pastes_metadata_vw` contains 0 rows (empty database). Proceeding with schema field assertions.');
    } else {
      console.log('SUCCESS: Read-only verifier can view metadata rows.');
    }

    // Verify exact metadata view schema
    console.log('Verifying metadata view 5-column schema access...');
    const metaRes = await client.query('SELECT id, version, views_remaining, expires_at, has_password FROM pastes_metadata_vw LIMIT 1');
    const fieldNames = metaRes.fields?.map((f: any) => f.name) || [];
    const expectedFields = ['id', 'version', 'views_remaining', 'expires_at', 'has_password'];
    if (fieldNames.length !== 5 || !expectedFields.every((f, i) => fieldNames[i] === f)) {
      console.error(`FATAL: Metadata view schema mismatch. Expected: [${expectedFields.join(', ')}], Received: [${fieldNames.join(', ')}]`);
      process.exit(1);
      return;
    }
    console.log('SUCCESS: Verified SELECT on all 5 metadata fields (id, version, views_remaining, expires_at, has_password).');

    // Verify required synchronization metadata columns
    console.log('Verifying synchronization metadata tables schema access...');
    const syncRes = await client.query('SELECT id, version FROM sync_tombstones LIMIT 1');
    const syncFields = syncRes.fields?.map((f: any) => f.name) || [];
    if (!['id', 'version'].every(f => syncFields.includes(f))) {
      console.error(`FATAL: sync_tombstones schema mismatch. Required columns: id, version. Received: [${syncFields.join(', ')}]`);
      process.exit(1);
      return;
    }

    const stateRes = await client.query('SELECT id, epoch, primary_db, status FROM system_state LIMIT 1');
    const stateFields = stateRes.fields?.map((f: any) => f.name) || [];
    if (!['id', 'epoch', 'primary_db', 'status'].every(f => stateFields.includes(f))) {
      console.error(`FATAL: system_state schema mismatch. Required columns: id, epoch, primary_db, status. Received: [${stateFields.join(', ')}]`);
      process.exit(1);
      return;
    }
    console.log('SUCCESS: Verified synchronization table access on sync_tombstones and system_state.');

    console.log('\n--- Negative Access Testing (Asserting Permission Denied) ---');
    try {
      await client.query('SELECT id FROM pastes LIMIT 1');
      console.error('FATAL EXPOSURE: The read-only role successfully queried `pastes` directly. Direct table access is NOT revoked!');
      process.exit(1);
      return;
    } catch (e: any) {
      if (isPermissionDeniedError(e)) {
        console.log('SUCCESS: Direct table SELECT access on `pastes` was correctly denied by the database.');
      } else {
        console.error('UNEXPECTED ERROR during negative testing (direct pastes access):', sanitizeErrorMessage(e.message));
        process.exit(1);
        return;
      }
    }

    try {
      await client.query('SELECT content FROM pastes LIMIT 1');
      console.error('FATAL EXPOSURE: The read-only role successfully queried `content` from `pastes`. The database is vulnerable!');
      process.exit(1);
      return;
    } catch (e: any) {
      if (isPermissionDeniedError(e)) {
        console.log('SUCCESS: Direct access to `content` was correctly denied by the database.');
      } else {
        console.error('UNEXPECTED ERROR during negative testing (content):', sanitizeErrorMessage(e.message));
        process.exit(1);
        return;
      }
    }

    try {
      await client.query('SELECT password_hash FROM pastes LIMIT 1');
      console.error('FATAL EXPOSURE: The read-only role successfully queried `password_hash` from `pastes`. The database is vulnerable!');
      process.exit(1);
      return;
    } catch (e: any) {
      if (isPermissionDeniedError(e)) {
        console.log('SUCCESS: Direct access to `password_hash` was correctly denied by the database.');
      } else {
        console.error('UNEXPECTED ERROR during negative testing (password_hash):', sanitizeErrorMessage(e.message));
        process.exit(1);
        return;
      }
    }

    try {
      await client.query('SELECT password_salt FROM pastes LIMIT 1');
      console.error('FATAL EXPOSURE: The read-only role successfully queried `password_salt` from `pastes`. The database is vulnerable!');
      process.exit(1);
      return;
    } catch (e: any) {
      if (isPermissionDeniedError(e)) {
        console.log('SUCCESS: Direct access to `password_salt` was correctly denied by the database.');
      } else {
        console.error('UNEXPECTED ERROR during negative testing (password_salt):', sanitizeErrorMessage(e.message));
        process.exit(1);
        return;
      }
    }

    console.log('\nAll security assertions PASSED.');

  } catch (err: any) {
    console.error('Database connection or query failed:', sanitizeErrorMessage(err.message));
    process.exit(1);
    return;
  } finally {
    await client.end();
  }
}

import { fileURLToPath } from 'url';

if (import.meta.url.startsWith('file:')) {
  const scriptPath = fileURLToPath(import.meta.url);
  if (process.argv[1] === scriptPath) {
    main().catch((err) => {
      console.error(sanitizeErrorMessage(err.message));
      process.exit(1);
    });
  }
}
