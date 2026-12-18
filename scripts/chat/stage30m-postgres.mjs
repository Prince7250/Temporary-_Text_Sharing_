import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Explicit opt-in. This harness writes only to the approved disposable database.
const mode = process.argv[2];
assert.ok(['baseline-voice', 'verify'].includes(mode), 'Specify baseline-voice or verify');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(root, 'package.json'));
const { build } = require('esbuild');
const { Client } = require('pg');
const output = path.join(process.env.LOCALAPPDATA, 'TxtliPostgres', 'stage30m');
await mkdir(output, { recursive: true });
const runId = randomUUID().slice(0, 8);
const evidence = { runId, mode, started: new Date().toISOString(), scenarios: [], rooms: [], events: [] };
const save = () => writeFile(path.join(output, `${mode}-${runId}.json`), JSON.stringify(evidence, null, 2));
const target = { host: '127.0.0.1', port: 55432, database: 'txtli_chat_stage30m', user: 'txtli_chat_app', password: undefined };
// Never let inherited connection settings or an alternate password file override the target.
for (const key of Object.keys(process.env)) if (key.startsWith('PG')) delete process.env[key];
process.env.PGPASSFILE = path.join(process.env.APPDATA, 'postgresql', 'pgpass.conf');
const connectionString = 'postgresql://txtli_chat_app@127.0.0.1:55432/txtli_chat_stage30m';
const realConnect = Client.prototype.connect;
const realQuery = Client.prototype.query;
let failBeforeCommit = false;
let commits = 0;
Client.prototype.connect = async function () {
  const p = this.connectionParameters;
  assert.equal(p.host, target.host); assert.equal(Number(p.port), target.port);
  assert.equal(p.database, target.database); assert.equal(p.user, target.user);
  await realConnect.call(this);
  const { rows: [identity] } = await realQuery.call(this, 'SELECT host(inet_server_addr()) AS address, inet_server_port() AS port, current_database() AS database, session_user, current_user');
  assert.deepEqual(identity, { address: target.host, port: target.port, database: target.database, session_user: target.user, current_user: target.user });
};
Client.prototype.query = async function (sql, ...args) {
  if (sql === 'COMMIT' && failBeforeCommit) {
    failBeforeCommit = false;
    evidence.events.push({ event: 'injected-before-commit' });
    throw new Error('Stage30M controlled failure before COMMIT');
  }
  const result = await realQuery.call(this, sql, ...args);
  if (sql === 'COMMIT') { commits++; evidence.events.push({ event: 'commit-completed', number: commits }); }
  return result;
};
const bundle = path.join(output, `implementation-${runId}.cjs`);
await build({ stdin: { contents: "export { PrivateChatRoom } from './worker/chat/durable-object'; export { cleanupExpiredChatRooms } from './worker/chat/cleanup';", resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: bundle, plugins: [{ name: 'real-pg', setup(b) { b.onResolve({ filter: /^pg$/ }, () => ({ path: require.resolve('pg'), external: true })); } }] });
const { PrivateChatRoom, cleanupExpiredChatRooms } = require(bundle);
const db = new Client(target);
await db.connect();
const tables = ['private_rooms', 'private_participants', 'private_messages', 'private_voice_notes'];
async function counts(roomId) {
  const values = {};
  for (const table of tables) {
    const column = table === 'private_rooms' ? 'id' : 'room_id';
    const result = await db.query(`SELECT count(*)::int AS n FROM public.${table}${roomId ? ` WHERE ${column}=$1` : ''}`, roomId ? [roomId] : []);
    values[table] = result.rows[0].n;
  }
  return values;
}
evidence.initial = await counts();
assert.deepEqual(Object.values(evidence.initial), [0, 0, 0, 0], 'Initial fixture tables must be empty');
const objects = new Set();
let failR2 = false;
const bucket = { async delete(keys) { if (failR2) { failR2 = false; throw new Error('Stage30M controlled local R2 failure'); } for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key); } };
const env = { CHAT_HYPERDRIVE: { connectionString }, VOICE_BUCKET: bucket };
const clone = value => value === undefined ? undefined : structuredClone(value);
const msgKey = seq => `outbox:msg:${String(seq).padStart(10, '0')}`;
function durableState() {
  const store = new Map();
  let alarm = null;
  let checkpointFailure = false;
  let checkpointObserver = null;
  let ready = Promise.resolve();
  const storage = {
    async get(key) { return clone(store.get(key)); },
    async put(key, value) {
      if (key === 'last_synced_seq' && checkpointFailure) {
        checkpointFailure = false;
        await checkpointObserver();
        evidence.events.push({ event: 'checkpoint-write-failed-after-commit', commits });
        throw new Error('Stage30M controlled checkpoint persistence failure');
      }
      if (typeof key === 'string') store.set(key, clone(value));
      else for (const [k, v] of Object.entries(key)) store.set(k, clone(v));
    },
    async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key); },
    async deleteAll() { store.clear(); },
    async list(options = {}) { return new Map([...store].sort(([a], [b]) => a.localeCompare(b)).filter(([key]) => (!options.prefix || key.startsWith(options.prefix)) && (!options.start || key >= options.start)).slice(0, options.limit ?? Infinity).map(([k, v]) => [k, clone(v)])); },
    async getAlarm() { return alarm; }, async setAlarm(value) { alarm = value; }, async deleteAlarm() { alarm = null; },
    async transaction(callback) { const prior = clone([...store]); try { return await callback(storage); } catch (error) { store.clear(); for (const entry of prior) store.set(...entry); throw error; } }
  };
  const state = { storage, blockConcurrencyWhile(callback) { ready = callback(); return ready; }, getWebSockets() { return []; } };
  return { state, store, ready: () => ready, failCheckpoint(observer) { checkpointFailure = true; checkpointObserver = observer; } };
}
async function fixture(label, count = 1, lifetime = -1000) {
  const d = durableState();
  const id = `m${runId}${String(evidence.rooms.length).padStart(3, '0')}`;
  const sender = randomUUID();
  const token = randomUUID();
  const hash = createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  const meta = { roomId: id, creatorTokenHash: hash, creatorRecoveryHash: 'a'.repeat(64), passwordVerifierHash: 'b'.repeat(64), passwordSalt: 'c'.repeat(32), clientSaltWrap: 'd'.repeat(32), joinMode: 'DIRECT', maxCapacity: 5, expiresAt: now + lifetime, createdAt: now - 60000, status: 'ACTIVE', keyEpoch: 1 };
  const participant = { id: sender, roomId: id, sessionTokenHash: hash, displayName: 'Creator', role: 'CREATOR', joinedAt: now - 60000, status: 'ACTIVE' };
  let room = new PrivateChatRoom(d.state, env); await d.ready();
  assert.equal((await room.fetch(new Request('https://fixture/internal/create', { method: 'POST', body: JSON.stringify({ meta, creatorParticipant: participant, wrappedKey: { ciphertext: 'fixture-wrapped', iv: 'fixture', saltWrap: meta.clientSaltWrap } }) }))).status, 200);
  const messages = []; const voices = [];
  for (let seq = 1; seq <= count; seq++) {
    const common = { roomId: id, senderId: sender, nonce: 'fixture-nonce', createdAt: new Date(now - 1000).toISOString() };
    const message = { ...common, id: randomUUID(), seq, encryptedPayload: `fixture-cipher-${seq}`, keyEpoch: 1 };
    const voice = { ...common, id: randomUUID(), r2ObjectKey: `${id}/voice-${seq}`, durationSeconds: 1, sizeBytes: 16 };
    messages.push(message); voices.push(voice); d.store.set(msgKey(seq), clone(message));
    d.store.set(`outbox:voice:${voice.id}`, clone(voice)); d.store.set(`voice:${voice.id}`, clone(voice)); objects.add(voice.r2ObjectKey);
  }
  d.store.set('msg_seq', count); d.store.set('outbox_drained', false);
  evidence.rooms.push({ id, label, messageIds: messages.map(x => x.id), voiceIds: voices.map(x => x.id), sender, expiresAt: meta.expiresAt }); await save();
  return { ...d, id, token, meta, participant, messages, voices, get room() { return room; }, async restart() { room = new PrivateChatRoom(d.state, env); await d.ready(); }, async drain() { return room.drainOutboxToPostgres(); } };
}
function stateCounts(f) { const checkpoint = f.store.get('last_synced_seq') ?? 0; return { checkpoint, textBacklog: [...f.store].filter(([k, v]) => k.startsWith('outbox:msg:') && v.seq > checkpoint).length, voiceBacklog: [...f.store.keys()].filter(k => k.startsWith('outbox:voice:')).length }; }
async function verifyPersisted(f) {
  const messages = (await db.query('SELECT * FROM public.private_messages WHERE room_id=$1 ORDER BY seq', [f.id])).rows;
  assert.equal(messages.length, f.messages.length);
  for (const [i, row] of messages.entries()) {
    const m = f.messages[i]; assert.deepEqual([row.id, row.room_id, row.sender_id, row.seq, row.encrypted_payload, row.nonce, row.key_epoch, row.created_at.toISOString()], [m.id, m.roomId, m.senderId, m.seq, m.encryptedPayload, m.nonce, m.keyEpoch, m.createdAt]);
  }
  const voices = (await db.query('SELECT * FROM public.private_voice_notes WHERE room_id=$1', [f.id])).rows;
  assert.equal(voices.length, f.voices.length);
  for (const row of voices) { const v = f.voices.find(x => x.id === row.id); assert.ok(v); assert.deepEqual([row.id, row.room_id, row.sender_id, row.r2_object_key, row.nonce, row.duration_seconds, row.size_bytes, row.created_at.toISOString()], [v.id, v.roomId, v.senderId, v.r2ObjectKey, v.nonce, v.durationSeconds, v.sizeBytes, v.createdAt]); }
}
async function record(name, details) { evidence.scenarios.push({ name, ...details }); await save(); console.log(`PASS ${name}`); }
async function voiceCases(baseline) {
  for (const field of ['identical', 'roomId', 'senderId', 'r2ObjectKey', 'nonce', 'durationSeconds', 'sizeBytes', 'createdAt']) {
    const f = await fixture(`voice-${field}`); assert.equal(await f.drain(), true);
    const original = f.voices[0]; const retry = clone(original);
    if (field === 'roomId') { const other = await fixture('voice-other-room'); assert.equal(await other.drain(), true); retry.roomId = other.id; }
    else if (field === 'senderId') { const other = await fixture('voice-other-sender'); assert.equal(await other.drain(), true); retry.senderId = other.participant.id; f.store.set(`participant:${retry.senderId}`, clone(other.participant)); await f.restart(); }
    else if (field === 'durationSeconds' || field === 'sizeBytes') retry[field]++;
    else if (field === 'createdAt') retry.createdAt = new Date(Date.parse(retry.createdAt) + 1000).toISOString();
    else if (field !== 'identical') retry[field] += '-changed';
    f.store.set(`outbox:voice:${retry.id}`, retry);
    const before = await counts(f.id); const checkpoint = f.store.get('last_synced_seq');
    // A fresh text insert preceding a rejected voice must roll back with the voice batch.
    const freshMessage = !baseline && field !== 'identical'
      ? { ...clone(f.messages[0]), id: randomUUID(), seq: 2, encryptedPayload: 'must-rollback' }
      : null;
    if (freshMessage) f.store.set(msgKey(2), freshMessage);
    const result = await f.drain();
    const expected = baseline || field === 'identical'; assert.equal(result, expected, `Voice ${field}`);
    assert.deepEqual(await counts(f.id), before); assert.equal(f.store.get('last_synced_seq'), checkpoint);
    await verifyPersisted(f);
    if (!expected) {
      assert.ok(f.store.has(`outbox:voice:${retry.id}`));
      assert.ok(f.store.has(`quarantine:voice:${retry.id}`));
      assert.ok(f.store.has(msgKey(2)));
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.private_messages WHERE id=$1', [freshMessage.id])).rows[0].n, 0);
    }
    await record(`voice-${field}`, { returnedSuccess: result, silentlyIgnoredConflict: baseline && field !== 'identical', mixedBatchRolledBack: Boolean(freshMessage), checkpoint, counts: before });
  }
}
async function permission(sql, params, allowed) {
  await db.query('BEGIN');
  let code = null; let rows = null;
  try { const result = await db.query(sql, params); rows = result.rowCount; } catch (error) { code = error.code; }
  await db.query('ROLLBACK');
  if (allowed) { assert.equal(code, null); assert.equal(rows, 1); } else assert.ok(['42501', 'P0001'].includes(code), `Expected permission refusal, got ${code}`);
  return { code, rows };
}
async function cleanup() {
  const actual = (await db.query('SELECT id FROM public.private_rooms')).rows.map(x => x.id);
  assert.ok(actual.every(id => evidence.rooms.some(f => f.id === id)), 'Unrelated room appeared; cleanup refused');
  evidence.beforeCleanup = await counts(); await save();
  const removed = await db.query('DELETE FROM public.private_rooms WHERE id=ANY($1::varchar[]) RETURNING id', [evidence.rooms.map(x => x.id)]);
  evidence.cleanup = { deletedRoomIds: removed.rows.map(x => x.id), count: removed.rowCount, final: await counts(), localR2RemainingBeforeExplicitFixtureRemoval: objects.size };
  for (const room of evidence.rooms) for (const key of [...objects]) if (key.startsWith(`${room.id}/`)) objects.delete(key);
  evidence.cleanup.localR2Remaining = objects.size;
  assert.deepEqual(Object.values(evidence.cleanup.final), [0, 0, 0, 0]); assert.equal(objects.size, 0);
  await save();
}
try {
  if (mode === 'baseline-voice') await voiceCases(true);
  else {
    const multi = await fixture('multi', 108); const batches = [];
    for (let i = 0; i < 3; i++) { assert.equal(await multi.drain(), true); batches.push({ counts: await counts(multi.id), ...stateCounts(multi) }); }
    assert.deepEqual(batches.map(x => x.checkpoint), [50, 100, 108]); await verifyPersisted(multi);
    assert.deepEqual(stateCounts(multi), { checkpoint: 108, textBacklog: 0, voiceBacklog: 0 }); await record('multi-batch', { input: 108, batches });
    const before = await fixture('before-commit'); failBeforeCommit = true;
    assert.equal(await before.drain(), false); assert.deepEqual(Object.values(await counts(before.id)), [0, 0, 0, 0]); assert.deepEqual(stateCounts(before), { checkpoint: 0, textBacklog: 1, voiceBacklog: 1 });
    assert.equal(await before.drain(), true); await verifyPersisted(before); await record('failure-before-commit', { retry: stateCounts(before) });
    const after = await fixture('after-commit'); const startCommits = commits;
    after.failCheckpoint(async () => { assert.equal(commits, startCommits + 1); assert.deepEqual(Object.values(await counts(after.id)), [1, 1, 1, 1]); });
    assert.equal(await after.drain(), false); const failureState = stateCounts(after); assert.equal(failureState.checkpoint, 0);
    await after.restart(); assert.equal(await after.drain(), true); await verifyPersisted(after); await record('commit-before-checkpoint', { failureState, recovered: stateCounts(after), counts: await counts(after.id) });
    for (const field of ['identical', 'encryptedPayload', 'nonce', 'senderId', 'keyEpoch']) {
      const f = await fixture(`text-${field}`); assert.equal(await f.drain(), true); const retry = clone(f.messages[0]);
      if (field === 'senderId') { retry.senderId = randomUUID(); f.store.set(`participant:${retry.senderId}`, { ...f.participant, id: retry.senderId, displayName: 'Other' }); }
      else if (field === 'keyEpoch') retry.keyEpoch++;
      else if (field !== 'identical') retry[field] += '-changed';
      f.store.set(msgKey(1), retry); f.store.set('last_synced_seq', 0); await f.restart();
      assert.equal(await f.drain(), field === 'identical'); await verifyPersisted(f);
      if (field !== 'identical') { assert.equal(f.store.get('last_synced_seq'), 0); assert.ok(f.store.has('quarantine:msg:1')); }
      await record(`text-${field}`, { counts: await counts(f.id), checkpoint: f.store.get('last_synced_seq') });
    }
    await voiceCases(false);
    for (const mode of ['close', 'expiry']) {
      const f = await fixture(`terminal-${mode}`, 108, 1500); const turns = [];
      if (mode === 'close') { const response = await f.room.fetch(new Request('https://fixture/internal/end', { method: 'POST', headers: { Authorization: `Bearer ${f.token}` } })); assert.equal(response.status, 200); turns.push({ counts: await counts(f.id), ...stateCounts(f) }); }
      await new Promise(resolve => setTimeout(resolve, Math.max(0, f.meta.expiresAt - Date.now() + 20)));
      failBeforeCommit = true; await f.room.alarm(); const failed = stateCounts(f); assert.ok(failed.textBacklog > 0);
      await f.restart();
      for (let i = 0; i < 5 && f.store.size; i++) { if (stateCounts(f).textBacklog <= 50) failR2 = true; await f.room.alarm(); turns.push({ counts: await counts(f.id), ...stateCounts(f), storeSize: f.store.size }); if (stateCounts(f).textBacklog === 0) break; }
      assert.ok(f.store.size > 0, 'Failed R2 cleanup must preserve retry state');
      await f.room.alarm(); assert.equal(f.store.size, 0); await verifyPersisted(f);
      assert.ok(![...objects].some(key => key.startsWith(`${f.id}/`))); await record(`terminal-${mode}`, { failed, turns, finalStoreSize: f.store.size });
    }
    const p = await fixture('permissions'); assert.equal(await p.drain(), true); const results = {};
    results.expiredRoomDelete = await permission('DELETE FROM public.private_rooms WHERE id=$1', [p.id], true);
    results.roomUpdate = await permission("UPDATE public.private_rooms SET status='ENDED' WHERE id=$1", [p.id], true);
    results.participantUpdate = await permission("UPDATE public.private_participants SET status='REMOVED' WHERE id=$1", [p.participant.id], true);
    results.messageUpdate = await permission("UPDATE public.private_messages SET encrypted_payload='changed' WHERE id=$1", [p.messages[0].id], false);
    results.messageDelete = await permission('DELETE FROM public.private_messages WHERE id=$1', [p.messages[0].id], false);
    results.voiceUpdate = await permission('UPDATE public.private_voice_notes SET size_bytes=17 WHERE id=$1', [p.voices[0].id], false);
    results.participantIdentity = await permission("UPDATE public.private_participants SET session_token_hash='changed' WHERE id=$1", [p.participant.id], false);
    results.roomExpiry = await permission('UPDATE public.private_rooms SET expires_at=NOW() WHERE id=$1', [p.id], false);
    results.schemaCreate = await permission(`CREATE TABLE public.stage30m_forbidden_${runId}(id int)`, [], false);
    results.roleElevation = await permission('SET ROLE txtli_local_admin', [], false);
    await db.query('BEGIN'); await db.query('SET LOCAL row_security=off');
    try { await db.query('SELECT * FROM public.private_rooms'); assert.fail('RLS bypass succeeded'); } catch(error) { assert.equal(error.code, '42501'); results.rlsBypass = error.code; } finally { await db.query('ROLLBACK'); }
    const other = new Client({ ...target, database: 'postgres' });
    // Use the real connection directly here to measure PostgreSQL HBA refusal.
    try { await realConnect.call(other); assert.fail('Unrelated DB connected'); } catch(error) { assert.equal(error.code, '28000'); results.otherDatabase = error.code; } finally { await other.end(); }
    await db.query('BEGIN');
    try {
      const activeId = `a${runId}`;
      await db.query(`INSERT INTO public.private_rooms
        (id,creator_token_hash,creator_recovery_hash,password_verifier_hash,password_salt,client_salt_wrap,wrapped_room_key,join_mode,max_participants,expires_at,created_at,status)
        SELECT $1,creator_token_hash,creator_recovery_hash,password_verifier_hash,password_salt,client_salt_wrap,wrapped_room_key,join_mode,max_participants,NOW()+INTERVAL '1 hour',created_at,status
        FROM public.private_rooms WHERE id=$2`, [activeId, p.id]);
      const deleted = await db.query('DELETE FROM public.private_rooms WHERE id=$1', [activeId]);
      assert.equal(deleted.rowCount, 0);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.private_rooms WHERE id=$1', [activeId])).rows[0].n, 1);
      results.activeRoomDelete = { fixtureId: activeId, deleted: 0, transactionRolledBack: true };
    } finally { await db.query('ROLLBACK'); }
    await record('permissions', results);
    const owned = evidence.rooms.map(room => room.id).sort();
    const actual = (await db.query('SELECT id FROM public.private_rooms ORDER BY id')).rows.map(row => row.id);
    assert.deepEqual(actual, owned, 'Sweeper requires every existing room to belong to this run');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM public.private_rooms WHERE expires_at >= NOW()')).rows[0].n, 0);
    const beforeSweep = await counts();
    failR2 = true;
    const failedSweep = await cleanupExpiredChatRooms(env);
    assert.deepEqual(failedSweep, { deletedRooms: 0, deletedAudioKeys: 0 });
    assert.deepEqual(await counts(), beforeSweep);
    const successfulSweep = await cleanupExpiredChatRooms(env);
    assert.equal(successfulSweep.deletedRooms, owned.length);
    assert.equal(successfulSweep.deletedAudioKeys, beforeSweep.private_voice_notes);
    assert.deepEqual(Object.values(await counts()), [0, 0, 0, 0]);
    assert.equal(objects.size, 0);
    evidence.sweeperCleanup = { exactRoomIds: owned, before: beforeSweep, failedSweep, successfulSweep, final: await counts(), localR2Remaining: objects.size };
    await record('sweeper-retry-and-expired-room-delete', evidence.sweeperCleanup);
  }
  await cleanup(); evidence.result = 'PASS';
} catch (error) {
  evidence.result = 'FAIL'; evidence.failure = { message: error.message, code: error.code, stack: error.stack };
  evidence.remaining = await counts(); await save(); process.exitCode = 1;
  console.error(`FAIL ${error.message}`);
} finally { evidence.finished = new Date().toISOString(); await save(); await db.end(); }
console.log(`Evidence ${path.join(output, `${mode}-${runId}.json`)}`);
