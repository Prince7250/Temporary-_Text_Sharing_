// Run only against an ephemeral, loopback-only Stage 58 PostgreSQL cluster.
import assert from 'node:assert/strict';
import { Client } from 'pg';

const port = Number(process.env.STAGE58_LOCAL_PG_PORT);
if (process.env.STAGE58_LOCAL_SQL !== '1' || !Number.isInteger(port) || port < 1024) {
  throw new Error('Explicit isolated-local SQL opt-in and port required');
}

const config = { host: '127.0.0.1', port, database: 'postgres', ssl: false };
const roomId = 'stage58-local';
const participantId = '00000000-0000-4000-8000-000000000058';
const voiceId = '00000000-0000-4000-8000-000000000059';
const insert = async client => {
  await client.query(`INSERT INTO public.private_rooms
    (id, creator_token_hash, creator_recovery_hash, password_verifier_hash,
     password_salt, client_salt_wrap, join_mode, max_participants, expires_at, status)
    VALUES ($1, repeat('a', 64), repeat('b', 64), repeat('c', 64),
            repeat('d', 32), repeat('e', 32), 'DIRECT', 2, NOW() - INTERVAL '1 hour', 'EXPIRED')`, [roomId]);
  await client.query(`INSERT INTO public.private_participants
    (id, room_id, session_token_hash, display_name, role, joined_at, status)
    VALUES ($1, $2, repeat('f', 64), 'Synthetic', 'CREATOR', NOW(), 'ACTIVE')`, [participantId, roomId]);
  await client.query(`INSERT INTO public.private_voice_notes
    (id, room_id, sender_id, r2_object_key, nonce, duration_seconds, size_bytes)
    VALUES ($1, $2, $3, 'stage58-object', repeat('g', 24), 1, 1)`, [voiceId, roomId, participantId]);
};

const rejectsWith = async (client, sql, code) => {
  await client.query('SAVEPOINT expected_failure');
  let actual;
  try {
    await client.query(sql);
  } catch (error) {
    actual = error.code;
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT expected_failure');
    await client.query('RELEASE SAVEPOINT expected_failure');
  }
  assert.equal(actual, code);
};

const admin = new Client({ ...config, user: 'postgres' });
await admin.connect();
try {
  const identity = await admin.query(`SELECT current_database() AS db, inet_server_addr()::text AS host,
    inet_server_port() AS port, current_setting('data_directory') AS data_dir`);
  assert.equal(identity.rows[0].db, 'postgres');
  assert.match(identity.rows[0].host, /^127\.0\.0\.1(?:\/32)?$/);
  assert.equal(identity.rows[0].port, port);
  assert.match(identity.rows[0].data_dir, /[\\/]stage58-pg-[^\\/]+[\\/]data$/i);

  const trigger = await admin.query(`SELECT tgenabled FROM pg_trigger
    WHERE tgname = 'private_voice_notes_reject_direct_mutation'`);
  assert.equal(trigger.rows[0]?.tgenabled, 'A');

  await admin.query('BEGIN');
  try {
    await insert(admin);
    await rejectsWith(admin, `UPDATE public.private_voice_notes SET r2_object_key = 'changed' WHERE id = '${voiceId}'`, '23514');
    await rejectsWith(admin, `UPDATE public.private_voice_notes SET nonce = repeat('z', 24) WHERE id = '${voiceId}'`, '23514');
    await rejectsWith(admin, `DELETE FROM public.private_voice_notes WHERE id = '${voiceId}'`, '23514');
    // A future child-table writer with no parent SELECT visibility must not
    // bypass the guard by making an existing parent appear absent under RLS.
    await admin.query('CREATE ROLE stage58_limited NOLOGIN BYPASSRLS');
    await admin.query('GRANT SELECT (id), DELETE ON public.private_voice_notes TO stage58_limited');
    await admin.query('SET LOCAL ROLE stage58_limited');
    try {
      await rejectsWith(admin, `DELETE FROM public.private_voice_notes WHERE id = '${voiceId}'`, '23514');
    } finally {
      await admin.query('RESET ROLE');
    }
    const deleted = await admin.query('DELETE FROM public.private_rooms WHERE id = $1', [roomId]);
    assert.equal(deleted.rowCount, 1);
    const remaining = await admin.query('SELECT id FROM public.private_voice_notes WHERE id = $1', [voiceId]);
    assert.equal(remaining.rowCount, 0);
    console.log('admin: immutable metadata, direct-delete denial across RLS roles, parent cascade PASS');
  } finally {
    await admin.query('ROLLBACK');
  }
} finally {
  await admin.end();
}

const app = new Client({ ...config, user: 'txtli_chat_app' });
await app.connect();
try {
  const privileges = await app.query(`SELECT
    has_table_privilege(current_user, 'public.private_voice_notes', 'INSERT') AS ins,
    has_table_privilege(current_user, 'public.private_voice_notes', 'UPDATE') AS upd,
    has_table_privilege(current_user, 'public.private_voice_notes', 'DELETE') AS del`);
  assert.deepEqual(privileges.rows[0], { ins: true, upd: false, del: false });
  await app.query('BEGIN');
  try {
    await insert(app);
    await rejectsWith(app, `UPDATE public.private_voice_notes SET r2_object_key = 'changed' WHERE id = '${voiceId}'`, '42501');
    await rejectsWith(app, `DELETE FROM public.private_voice_notes WHERE id = '${voiceId}'`, '42501');
    const deleted = await app.query('DELETE FROM public.private_rooms WHERE id = $1', [roomId]);
    assert.equal(deleted.rowCount, 1);
    console.log('app role: insertion, no UPDATE/DELETE grants, parent cascade PASS');
  } finally {
    await app.query('ROLLBACK');
  }
} finally {
  await app.end();
}

// Verify the real FK check waits behind cleanup's parent FOR UPDATE lock.
const locker = new Client({ ...config, user: 'postgres' });
const inserter = new Client({ ...config, user: 'txtli_chat_app' });
await locker.connect();
await inserter.connect();
try {
  await locker.query('BEGIN');
  await insert(locker);
  await locker.query('COMMIT');
  await locker.query('BEGIN');
  await locker.query('SELECT id FROM public.private_rooms WHERE id = $1 FOR UPDATE', [roomId]);
  await inserter.query('BEGIN');
  await inserter.query("SET LOCAL statement_timeout = '250ms'");
  let insertCode;
  try {
    await inserter.query(`INSERT INTO public.private_voice_notes
      (id, room_id, sender_id, r2_object_key, nonce, duration_seconds, size_bytes)
      VALUES ('00000000-0000-4000-8000-000000000060', $1, $2,
              'stage58-new-object', repeat('h', 24), 1, 1)`, [roomId, participantId]);
  } catch (error) {
    insertCode = error.code;
  }
  assert.equal(insertCode, '57014');
  await inserter.query('ROLLBACK');
  await locker.query('ROLLBACK');
  console.log('FK insertion waits behind parent FOR UPDATE PASS');
} finally {
  await inserter.query('ROLLBACK').catch(() => {});
  await locker.query('ROLLBACK').catch(() => {});
  await locker.query('DELETE FROM public.private_rooms WHERE id = $1', [roomId]);
  await inserter.end();
  await locker.end();
}
