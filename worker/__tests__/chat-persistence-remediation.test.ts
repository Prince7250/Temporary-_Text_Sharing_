/**
 * Vitest Suite: Private Chat Persistence Remediation (Stage 2 Verification)
 * 
 * Validates:
 * 1. Self-healing parent upserts (missing room and missing guest participant)
 * 2. Non-regressing status and forward secrecy state transitions
 * 3. Non-regressing participant ejection (REMOVED is irreversible)
 * 4. Complete 8-field conflict verification and side-effect-free deduplication
 * 5. Conflict quarantine and pointer preservation on payload/sender collision
 * 6. Early teardown (/internal/end) tombstone retention and outbox purge
 * 7. Degraded outage retention with zero automated data destruction
 * 8. Constructor isolate restart and recovery of alarms
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PrivateChatRoom } from '../chat/durable-object';
import { hashPasswordVerifier, hashToken } from '../chat/crypto';
import type { Env } from '../types';
import type { MessageRecord, ParticipantRecord, PrivateRoomMeta } from '../chat/types';

// Mock pg Client
const mockQuery = vi.fn();
const mockConnect = vi.fn();
const mockEnd = vi.fn();

vi.mock('pg', () => {
  return {
    Client: vi.fn().mockImplementation(() => ({
      connect: mockConnect,
      query: mockQuery,
      end: mockEnd
    }))
  };
});

function createMockDurableObjectState() {
  const store = new Map<string, any>();
  const sockets: any[] = [];
  let alarmTimestamp: number | null = null;

  const storage = {
    get: vi.fn(async (key: string) => store.get(key)),
    put: vi.fn(async (keyOrObj: any, val?: any) => {
      if (typeof keyOrObj === 'string') {
        store.set(keyOrObj, val);
      } else {
        for (const [k, v] of Object.entries(keyOrObj)) {
          store.set(k, v);
        }
      }
    }),
    delete: vi.fn(async (keys: string | string[]) => {
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) store.delete(k);
    }),
    deleteAll: vi.fn(async () => { store.clear(); }),
    list: vi.fn(async (opts?: { prefix?: string; start?: string; limit?: number }) => {
      const res = new Map<string, any>();
      for (const [k, v] of store.entries()) {
        if (opts?.prefix && !k.startsWith(opts.prefix)) continue;
        if (opts?.start && k < opts.start) continue;
        res.set(k, v);
        if (opts?.limit && res.size >= opts.limit) break;
      }
      return res;
    }),
    setAlarm: vi.fn(async (t: number) => { alarmTimestamp = t; }),
    getAlarm: vi.fn(async () => alarmTimestamp),
    deleteAlarm: vi.fn(async () => { alarmTimestamp = null; })
  };

  const state = {
    storage: { ...storage, transaction: async <T>(fn: (tx: typeof storage) => Promise<T>) => fn(storage) },
    blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => fn()),
    acceptWebSocket: vi.fn((ws: any, tags: string[]) => {
      ws.tags = tags;
      sockets.push(ws);
    }),
    getWebSockets: vi.fn((tagFilter?: string) => {
      if (!tagFilter) return sockets.filter(s => s.readyState !== 3);
      return sockets.filter(s => s.readyState !== 3 && s.tags?.includes(tagFilter));
    }),
    getTags: vi.fn((ws: any) => ws.tags || [])
  };

  return { state, store, storage, sockets };
}

function createMockWebSocket() {
  return {
    readyState: 1, // OPEN
    sent: [] as string[],
    tags: [] as string[],
    closedCode: null as number | null,
    closedReason: null as string | null,
    send(data: string) {
      this.sent.push(data);
    },
    close(code?: number, reason?: string) {
      this.readyState = 3;
      this.closedCode = code || 1000;
      this.closedReason = reason || '';
    }
  };
}

describe('Stage 2 Persistence Remediation Suite', () => {
  let mockEnv: Env;
  const passwordVerifierHex = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const saltHex = '0123456789abcdef0123456789abcdef';

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    mockEnd.mockResolvedValue(undefined);

    mockEnv = {
      DB: {} as any,
      ASSETS: {} as any,
      HYPERDRIVE: {
        connectionString: 'postgresql://do-not-use-paste-hyperdrive:5432/postgres'
      } as any,
      CHAT_HYPERDRIVE: {
        connectionString: 'postgresql://user:pass@pooler:6543/postgres'
      } as any
    };
  });

  async function initializeRoom(room: PrivateChatRoom, creatorToken: string, capacity = 5) {
    const creatorTokenHash = await hashToken(creatorToken);
    const verifierHash = await hashPasswordVerifier(passwordVerifierHex, saltHex);

    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'test-room-remed',
          creatorTokenHash,
          creatorRecoveryHash: 'mock-rec-hash',
          passwordVerifierHash: verifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap-salt-01',
          joinMode: 'DIRECT',
          maxCapacity: capacity,
          expiresAt: Date.now() + 600000,
          createdAt: Date.now(),
          status: 'ACTIVE',
          keyEpoch: 1
        },
        wrappedKey: {
          ciphertext: 'mock-wrapped-key',
          iv: 'mock-iv',
          saltWrap: 'wrap-salt-01'
        },
        creatorParticipant: {
          id: 'creator-uuid-1',
          roomId: 'test-room-remed',
          displayName: 'Creator',
          role: 'CREATOR',
          sessionTokenHash: creatorTokenHash,
          joinedAt: Date.now(),
          status: 'ACTIVE'
        }
      })
    });

    const res = await room.fetch(initReq);
    expect(res.status).toBe(200);
  }

  it.each(['end', 'expire'])('archives every record across batches, restart and retry on %s', async mode => {
    const { state, store } = createMockDurableObjectState();
    let room = new PrivateChatRoom(state as unknown as DurableObjectState, mockEnv);
    const token = 'terminal-fixture';
    await initializeRoom(room, token);
    const ids = Array.from({length: 108}, (_, i) => i + 1);
    const createdAt = new Date().toISOString();
    const messageKey = (seq: number) => `outbox:msg:${String(seq).padStart(10, '0')}`;
    for (const seq of ids) {
      const common = { roomId: 'test-room-remed', senderId: 'creator-uuid-1', createdAt, nonce: 'fixture' };
      store.set(messageKey(seq), { ...common, id: 'm'+seq, seq, encryptedPayload: 'encrypted'+seq, keyEpoch: 1 });
      store.set('outbox:voice:'+seq, { ...common, id: 'v'+seq, r2ObjectKey: 'v'+seq, durationSeconds: 1, sizeBytes: 10 });
    }
    const committed = new Set<string>();
    let batch: string[] = [];
    let voiceRows: Record<string, unknown>[] = [];
    let fail = false;
    mockQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms'))
        return { rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'mock-wrapped-key' }] };
      if (sql.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE'))
        return { rows: [{ status: 'ACTIVE' }] };
      if (sql.includes('SELECT room_id, status FROM public.private_participants'))
        return { rows: [{ room_id: 'test-room-remed', status: 'ACTIVE' }] };
      if (sql === 'BEGIN') { batch = []; voiceRows = []; }
      if (sql.includes('FROM public.private_messages')) expect(sql).not.toMatch(/FOR (KEY SHARE|UPDATE)/);
      if (/INSERT INTO public.private_(messages|voice_notes)/.test(sql)) {
        for (let i = 0; i < params.length; i += 8) batch.push(String(params[i]));
      }
      if (sql.includes('INSERT INTO public.private_voice_notes')) {
        for (let i = 0; i < params.length; i += 8) {
          voiceRows.push({ id: params[i], room_id: params[i + 1], sender_id: params[i + 2],
            r2_object_key: params[i + 3], nonce: params[i + 4], duration_seconds: params[i + 5],
            size_bytes: params[i + 6], created_at: params[i + 7] });
        }
      }
      if (sql.includes('FROM public.private_voice_notes')) return { rows: voiceRows };
      if (sql === 'COMMIT') {
        if (fail) throw new Error('simulated commit failure');
        for (const id of batch) { expect(committed.has(id)).toBe(false); committed.add(id); }
      }
      return {rows: []};
    });
    if (mode === 'end') {
      const res = await room.fetch(new Request('https://do/internal/end', { method:'POST', headers:{ Authorization:'Bearer '+token } }));
      expect(await res.json()).toMatchObject({archived:false});
    } else {
      store.get('meta').expiresAt = Date.now()-1;
      await room.alarm();
    }
    expect(committed.size).toBe(100);
    fail = true;
    await room.alarm();
    for (const seq of ids.slice(50)) {
      expect(store.has(messageKey(seq))).toBe(true);
      expect(store.has('outbox:voice:'+seq)).toBe(true);
    }
    fail = false;
    room = new PrivateChatRoom(state as unknown as DurableObjectState, mockEnv);
    await state.blockConcurrencyWhile.mock.results.at(-1)?.value;
    await room.alarm();
    await room.alarm();
    for (const seq of ids) {
      expect(committed.has('m'+seq)).toBe(true);
      expect(committed.has('v'+seq)).toBe(true);
      expect(store.has(messageKey(seq))).toBe(false);
      expect(store.has('outbox:voice:'+seq)).toBe(false);
    }
    if (mode === 'expire') expect(store.size).toBe(0);
  });

  it('resumes an already committed message after a checkpoint write failure', async () => {
    const {state,store} = createMockDurableObjectState();
    let room = new PrivateChatRoom(state as unknown as DurableObjectState, mockEnv);
    await initializeRoom(room, 'local-fixture');
    const createdAt = new Date().toISOString();
    const record = {id:'m1', roomId:'test-room-remed', senderId:'creator-uuid-1', seq:1, nonce:'nonce', encryptedPayload:'cipher', keyEpoch:1, createdAt};
    store.set('outbox:msg:0000000001',record);
    const archived: unknown[][] = [];
    mockQuery.mockImplementation(async (sql:string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO public.private_messages')) archived.push(params);
      if (sql.includes('FROM public.private_messages') && archived.length) return { rows:[{
        id:record.id, room_id:record.roomId, sender_id:record.senderId, seq:1, nonce:record.nonce,
        encrypted_payload:record.encryptedPayload, key_epoch:1, created_at:createdAt
      }] };
      return {rows:[]};
    });
    state.storage.put.mockRejectedValueOnce(new Error('simulated checkpoint failure'));
    expect(await room['drainOutboxToPostgres']()).toBe(false);
    expect(store.get('last_synced_seq')).toBe(0);
    room = new PrivateChatRoom(state as unknown as DurableObjectState, mockEnv);
    await state.blockConcurrencyWhile.mock.results.at(-1)?.value;
    expect(await room['drainOutboxToPostgres']()).toBe(true);
    expect(archived).toEqual([[record.id,record.roomId,record.senderId,1,record.encryptedPayload,record.nonce,1,createdAt]]);
    expect(store.get('last_synced_seq')).toBe(1);
    expect(store.get('outbox:msg:0000000001')).toEqual(record);
  });

  it.each(['identical', 'id', 'room_id', 'sender_id', 'r2_object_key', 'nonce',
    'duration_seconds', 'size_bytes', 'created_at', 'missing', 'read_failure'])(
    'verifies voice retry metadata and preserves batch state for %s', async difference => {
      const { state, store } = createMockDurableObjectState();
      const room = new PrivateChatRoom(state as any, mockEnv);
      await initializeRoom(room, 'voice-retry-fixture');
      const createdAt = new Date().toISOString();
      const voice = { id: 'voice-1', roomId: 'test-room-remed', senderId: 'creator-uuid-1',
        r2ObjectKey: 'voice/fixture.enc', nonce: 'nonce', durationSeconds: 10, sizeBytes: 1024, createdAt };
      const message = { id: 'message-1', roomId: voice.roomId, senderId: voice.senderId,
        seq: 1, encryptedPayload: 'ciphertext', nonce: 'nonce', keyEpoch: 1, createdAt };
      store.set('outbox:voice:voice-1', voice);
      store.set('outbox:msg:0000000001', message);
      const existing: Record<string, unknown> = { id: voice.id, room_id: voice.roomId,
        sender_id: voice.senderId, r2_object_key: voice.r2ObjectKey, nonce: voice.nonce,
        duration_seconds: voice.durationSeconds, size_bytes: voice.sizeBytes, created_at: new Date(createdAt) };
      if (difference === 'created_at') existing.created_at = new Date(Date.parse(createdAt) + 1);
      else if (difference === 'duration_seconds' || difference === 'size_bytes') existing[difference] = 99;
      else if (!['identical', 'missing', 'read_failure'].includes(difference)) existing[difference] = 'different';
      mockQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM public.private_voice_notes')) {
          expect(sql).not.toMatch(/FOR (KEY SHARE|UPDATE)/);
          expect(params).toEqual([[voice.id]]);
          if (difference === 'read_failure') throw new Error('injected voice verification read failure');
          return { rows: difference === 'missing' ? [] : [existing] };
        }
        return { rows: [] };
      });
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      const success = await room['drainOutboxToPostgres']();
      const diagnostic = errorLog.mock.calls.map(([record]) => JSON.parse(String(record)))
        .filter((record: any) => record?.event === 'outbox_voice_conflict');
      errorLog.mockRestore();
      if (!['identical', 'read_failure'].includes(difference)) {
        expect(diagnostic).toEqual([expect.objectContaining({
          component: 'private-chat', event: 'outbox_voice_conflict', error_category: 'voice_conflict'
        })]);
        expect(Object.keys(diagnostic[0]).sort()).toEqual(['component', 'error_category', 'event', 'timestamp']);
        expect(JSON.stringify(diagnostic)).not.toMatch(/voice-1|creator-uuid-1|test-room-remed|voice\/fixture\.enc/);
      }
      const queries = mockQuery.mock.calls.map(call => call[0]);
      expect(queries.some(sql => sql.includes('INSERT INTO public.private_messages'))).toBe(true);
      expect(queries.some(sql => sql.includes('INSERT INTO public.private_voice_notes'))).toBe(true);
      if (difference === 'identical') {
        expect(success).toBe(true);
        expect(queries).toContain('COMMIT');
        expect(queries).not.toContain('ROLLBACK');
        expect(store.get('last_synced_seq')).toBe(1);
        expect(store.has('outbox:voice:voice-1')).toBe(false);
        expect(store.has('quarantine:voice:voice-1')).toBe(false);
      } else {
        expect(success).toBe(false);
        expect(queries).toContain('ROLLBACK');
        expect(queries).not.toContain('COMMIT');
        expect(store.get('last_synced_seq')).toBe(0);
        expect(store.get('outbox:voice:voice-1')).toEqual(voice);
        expect(store.get('outbox:msg:0000000001')).toEqual(message);
        if (difference !== 'read_failure') expect(store.get('quarantine:voice:voice-1')).toEqual(voice);
      }
    });

  it('1. Self-heals missing parent room and guest participant rows upon outbox drain', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const creatorToken = 'creator-token-abc';
    await initializeRoom(room, creatorToken);

    // Guest joins
    const joinReq = new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        displayName: 'GuestUser',
        passwordVerifier: passwordVerifierHex
      })
    });
    const joinRes = await room.fetch(joinReq);
    expect(joinRes.status).toBe(200);
    const joinData = await joinRes.json() as any;
    const guestId = joinData.participantId;

    // Guest sends a message via WebSocket
    const guestWs = createMockWebSocket();
    guestWs.tags = [`participantId:${guestId}`, 'role:guest'];
    state.acceptWebSocket(guestWs as any, guestWs.tags);

    await room.webSocketMessage(guestWs as any, JSON.stringify({
      type: 'SEND_MESSAGE',
      encryptedPayload: 'guest-encrypted-payload-01',
      nonce: 'nonce-111111111111',
      keyEpoch: 1
    }));

    // Setup SQL mock responses:
    // Query 1: BEGIN
    // Query 2: SELECT from private_rooms FOR UPDATE (0 rows returned -> missing parent)
    // Query 3: INSERT into private_rooms
    // Query 4: SELECT from private_participants FOR UPDATE (0 rows returned -> missing guest)
    // Query 5: INSERT into private_participants
    // Query 6: Plain SELECT on append-only messages (0 rows -> fresh)
    // Query 7: INSERT into private_messages
    // Query 8: COMMIT
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN') return { rows: [] };
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return { rows: [] }; // Room missing in PG
      }
      if (sql.includes('INSERT INTO public.private_rooms')) {
        return { rows: [] };
      }
      if (sql.includes('SELECT status FROM public.private_participants')) {
        return { rows: [] }; // Guest participant missing in PG
      }
      if (sql.includes('INSERT INTO public.private_participants')) {
        return { rows: [] };
      }
      if (sql.includes('SELECT id, room_id, seq, sender_id')) {
        return { rows: [] }; // No existing messages
      }
      if (sql.includes('INSERT INTO public.private_messages')) {
        return { rows: [] };
      }
      if (sql === 'COMMIT') return { rows: [] };
      return { rows: [] };
    });

    // Trigger drain
    const success = await (room as any).drainOutboxToPostgres();
    expect(success).toBe(true);

    // Verify SQL calls
    const executedSql = mockQuery.mock.calls.map((c: any) => c[0]);
    expect(executedSql).toContain('BEGIN');
    expect(executedSql.some((s: string) => s.includes('INSERT INTO public.private_rooms'))).toBe(true);
    expect(executedSql.some((s: string) => s.includes('INSERT INTO public.private_participants'))).toBe(true);
    expect(executedSql.some((s: string) => s.includes('INSERT INTO public.private_messages'))).toBe(true);
    expect(executedSql).toContain('COMMIT');

    // Verify DO advanced lastSyncedSeq
    expect(store.get('last_synced_seq')).toBe(1);
  });

  it('2. Prevents stale DO state from regressing terminal room status and avoids redundant updates', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'token-123');

    // Add an outbox message to trigger sync
    const msg: MessageRecord = {
      id: 'msg-1',
      roomId: 'test-room-remed',
      senderId: 'creator-uuid-1',
      seq: 1,
      encryptedPayload: 'payload-abc',
      nonce: 'nonce-123',
      keyEpoch: 1,
      createdAt: new Date().toISOString()
    };
    await state.storage.put('outbox:msg:0000000001', msg);

    let updatedRoomCalls = 0;
    let updatedRoomParams: any[] = [];

    // Case A: Mock PG having status 'ENDED', join_mode 'APPROVAL', wrapped_room_key null (already terminal)
    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return {
          rows: [{ status: 'ENDED', join_mode: 'APPROVAL', wrapped_room_key: null }]
        };
      }
      if (sql.includes('UPDATE public.private_rooms')) {
        updatedRoomCalls++;
        updatedRoomParams = params || [];
        return { rows: [] };
      }
      if (sql.includes('SELECT status FROM public.private_participants')) {
        return { rows: [{ status: 'ACTIVE' }] };
      }
      if (sql.includes('UPDATE public.private_participants')) return { rows: [] };
      if (sql.includes('SELECT id, room_id, seq, sender_id')) return { rows: [] };
      if (sql.includes('INSERT INTO public.private_messages')) return { rows: [] };
      return { rows: [] };
    });

    const successA = await (room as any).drainOutboxToPostgres();
    expect(successA).toBe(true);
    // Verifies no redundant UPDATE query was executed when values were already matching
    expect(updatedRoomCalls).toBe(0);

    // Case B: A batch keeps an ACTIVE room ineligible for cleanup until the
    // separate terminal projection, after all batches drain.
    (room as any).meta.status = 'ENDED';
    await state.storage.put('last_synced_seq', 0);
    (room as any).lastSyncedSeq = 0;
    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return {
          rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'active-key' }]
        };
      }
      if (sql.includes('UPDATE public.private_rooms')) {
        updatedRoomCalls++;
        updatedRoomParams = params || [];
        return { rows: [] };
      }
      if (sql.includes('SELECT status FROM public.private_participants')) {
        return { rows: [{ status: 'ACTIVE' }] };
      }
      if (sql.includes('UPDATE public.private_participants')) return { rows: [] };
      if (sql.includes('SELECT id, room_id, seq, sender_id')) return { rows: [] };
      if (sql.includes('INSERT INTO public.private_messages')) return { rows: [] };
      return { rows: [] };
    });

    const successB = await (room as any).drainOutboxToPostgres();
    expect(successB).toBe(true);
    expect(updatedRoomCalls).toBe(1);
    expect(updatedRoomParams[0]).toBe('ACTIVE');
  });

  it('3. Prevents resurrection of ejected (REMOVED) participants and avoids redundant updates', async () => {
    const { state } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'token-123');

    const msg: MessageRecord = {
      id: 'msg-1',
      roomId: 'test-room-remed',
      senderId: 'creator-uuid-1',
      seq: 1,
      encryptedPayload: 'payload-abc',
      nonce: 'nonce-123',
      keyEpoch: 1,
      createdAt: new Date().toISOString()
    };
    await state.storage.put('outbox:msg:0000000001', msg);

    let updatedParticipantCalls = 0;
    let updatedParticipantParams: any[] = [];

    // Case A: DB participant is REMOVED, DO participant is ACTIVE -> DB must remain REMOVED, 0 UPDATE queries
    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return { rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'key' }] };
      }
      if (sql.includes('UPDATE public.private_rooms')) return { rows: [] };
      if (sql.includes('SELECT status FROM public.private_participants')) {
        return { rows: [{ status: 'REMOVED' }] }; // Participant was marked REMOVED in DB
      }
      if (sql.includes('UPDATE public.private_participants')) {
        updatedParticipantCalls++;
        updatedParticipantParams = params || [];
        return { rows: [] };
      }
      if (sql.includes('SELECT id, room_id, seq, sender_id')) return { rows: [] };
      if (sql.includes('INSERT INTO public.private_messages')) return { rows: [] };
      return { rows: [] };
    });

    const successA = await (room as any).drainOutboxToPostgres();
    expect(successA).toBe(true);
    // Verifies no redundant UPDATE query was executed when participant was already REMOVED
    expect(updatedParticipantCalls).toBe(0);

    // Case B: DB participant is ACTIVE, DO participant is DISCONNECTED -> UPDATE must be called
    (room as any).participants.get('creator-uuid-1').status = 'DISCONNECTED';
    await state.storage.put('last_synced_seq', 0);
    (room as any).lastSyncedSeq = 0;
    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return { rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'key' }] };
      }
      if (sql.includes('UPDATE public.private_rooms')) return { rows: [] };
      if (sql.includes('SELECT status FROM public.private_participants')) {
        return { rows: [{ status: 'ACTIVE' }] };
      }
      if (sql.includes('UPDATE public.private_participants')) {
        updatedParticipantCalls++;
        updatedParticipantParams = params || [];
        return { rows: [] };
      }
      if (sql.includes('SELECT id, room_id, seq, sender_id')) return { rows: [] };
      if (sql.includes('INSERT INTO public.private_messages')) return { rows: [] };
      return { rows: [] };
    });

    const successB = await (room as any).drainOutboxToPostgres();
    expect(successB).toBe(true);
    expect(updatedParticipantCalls).toBe(1);
    expect(updatedParticipantParams[0]).toBe('DISCONNECTED');
  });

  it('4. Performs 8-field idempotent deduplication with zero mutation side effects', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'token-123');

    const createdAt = new Date().toISOString();
    const msg: MessageRecord = {
      id: 'msg-uuid-1',
      roomId: 'test-room-remed',
      senderId: 'creator-uuid-1',
      seq: 1,
      encryptedPayload: 'ciphertext-1',
      nonce: 'nonce-1',
      keyEpoch: 1,
      createdAt
    };
    await state.storage.put('outbox:msg:0000000001', msg);

    let insertMessagesCalled = false;

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return { rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'key' }] };
      }
      if (sql.includes('UPDATE public.private_rooms')) return { rows: [] };
      if (sql.includes('SELECT status FROM public.private_participants')) {
        return { rows: [{ status: 'ACTIVE' }] };
      }
      if (sql.includes('UPDATE public.private_participants')) return { rows: [] };
      if (sql.includes('SELECT id, room_id, seq, sender_id')) {
        // Return identical matching row across all 8 fields
        return {
          rows: [{
            id: 'msg-uuid-1',
            room_id: 'test-room-remed',
            seq: 1,
            sender_id: 'creator-uuid-1',
            nonce: 'nonce-1',
            key_epoch: 1,
            created_at: createdAt,
            encrypted_payload: 'ciphertext-1'
          }]
        };
      }
      if (sql.includes('INSERT INTO public.private_messages')) {
        insertMessagesCalled = true;
        return { rows: [] };
      }
      return { rows: [] };
    });

    const success = await (room as any).drainOutboxToPostgres();
    expect(success).toBe(true);
    // Message already matched 100%; skipped from insertion
    expect(insertMessagesCalled).toBe(false);
    expect(store.get('last_synced_seq')).toBe(1);
  });

  it('5. Quarantines message and aborts sequence advancement on payload/metadata conflict', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'token-123');

    const msg: MessageRecord = {
      id: 'msg-uuid-1',
      roomId: 'test-room-remed',
      senderId: 'creator-uuid-1',
      seq: 1,
      encryptedPayload: 'incoming-payload',
      nonce: 'nonce-1',
      keyEpoch: 1,
      createdAt: new Date().toISOString()
    };
    await state.storage.put('outbox:msg:0000000001', msg);

    let rollbackCalled = false;

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN') return { rows: [] };
      if (sql === 'ROLLBACK') {
        rollbackCalled = true;
        return { rows: [] };
      }
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return { rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'key' }] };
      }
      if (sql.includes('UPDATE public.private_rooms')) return { rows: [] };
      if (sql.includes('SELECT status FROM public.private_participants')) {
        return { rows: [{ status: 'ACTIVE' }] };
      }
      if (sql.includes('UPDATE public.private_participants')) return { rows: [] };
      if (sql.includes('SELECT id, room_id, seq, sender_id')) {
        // Conflicting row in DB at seq=1
        return {
          rows: [{
            id: 'conflicting-msg-uuid',
            room_id: 'test-room-remed',
            seq: 1,
            sender_id: 'different-sender',
            nonce: 'nonce-diff',
            key_epoch: 1,
            created_at: new Date().toISOString(),
            encrypted_payload: 'existing-different-payload'
          }]
        };
      }
      return { rows: [] };
    });

    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const success = await (room as any).drainOutboxToPostgres();
    const diagnostic = errorLog.mock.calls.map(([record]) => JSON.parse(String(record)))
      .filter((record: any) => record?.event === 'outbox_message_conflict');
    errorLog.mockRestore();
    expect(diagnostic).toEqual([expect.objectContaining({
      component: 'private-chat', event: 'outbox_message_conflict', error_category: 'message_conflict'
    })]);
    expect(Object.keys(diagnostic[0]).sort()).toEqual(['component', 'error_category', 'event', 'timestamp']);
    expect(JSON.stringify(diagnostic)).not.toMatch(/msg-uuid-1|creator-uuid-1|test-room-remed|conflicting-msg-uuid/);
    expect(success).toBe(false);
    expect(rollbackCalled).toBe(true);

    // Sequence pointer must NOT advance
    expect(store.get('last_synced_seq')).toBe(0);
    // Message must be quarantined in storage
    expect(store.has('quarantine:msg:1')).toBe(true);
  });

  it('6. Early teardown (/internal/end) retains tombstone, flushes outbox, and answers HTTP 410', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const creatorToken = 'creator-end-token-99';
    await initializeRoom(room, creatorToken);

    // Existing parent is required for a terminal-only projection.
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE'))
        return { rows: [{ status: 'ACTIVE' }] };
      if (sql.includes('SELECT room_id, status FROM public.private_participants'))
        return { rows: [{ room_id: 'test-room-remed', status: 'ACTIVE' }] };
      return { rows: [] };
    });

    const endReq = new Request('https://do/internal/end', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${creatorToken}`
      }
    });

    const endRes = await room.fetch(endReq);
    expect(endRes.status).toBe(200);
    const endData = await endRes.json() as any;
    expect(endData.success).toBe(true);
    expect(endData.archived).toBe(true);

    // Verify metadata was marked ENDED and retained
    const meta = store.get('meta');
    expect(meta.status).toBe('ENDED');
    expect(store.get('outbox_drained')).toBe(true);
    expect(store.has('tombstone_deadline')).toBe(true);

    // Subsequent room query must return HTTP 410 Gone
    const infoReq = new Request('https://do/internal/public-info', { method: 'GET' });
    const infoRes = await room.fetch(infoReq);
    expect(infoRes.status).toBe(410);
    const infoData = await infoRes.json() as any;
    expect(infoData.error).toContain('Room ended by creator');
  });

  it('projects an empty terminal room and every participant before reporting archived', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const token = 'empty-room-token';
    await initializeRoom(room, token);
    store.set('participant:silent-guest', {
      id: 'silent-guest', roomId: 'test-room-remed', sessionTokenHash: 'guest-hash',
      displayName: 'Silent', role: 'GUEST', joinedAt: Date.now(), status: 'REMOVED'
    });
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    mockQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      if (sql.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE'))
        return { rows: [{ status: 'ACTIVE' }] };
      if (sql.includes('SELECT room_id, status FROM public.private_participants')) return { rows: [] };
      return { rows: [] };
    });
    const response = await room.fetch(new Request('https://do/internal/end', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }
    }));
    expect((await response.json() as any).archived).toBe(true);
    expect(statements.some(({ sql, params }) => sql.includes('UPDATE public.private_rooms SET status') && params[0] === 'ENDED')).toBe(true);
    expect(statements.some(({ sql, params }) => sql.includes('INSERT INTO public.private_participants') && params[0] === 'silent-guest' && params[7] === 'REMOVED')).toBe(true);
    expect(statements.findIndex(({ sql }) => sql === 'COMMIT')).toBeGreaterThan(statements.findIndex(({ sql }) => sql.includes('INSERT INTO public.private_participants')));
    expect(store.get('terminal_projection_committed')).toBe(true);
    expect(store.get('outbox_drained')).toBe(true);
  });

  it('projects empty natural expiry as EXPIRED before clearing durable state', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'expiry-token');
    (room as any).meta.expiresAt = Date.now() - 1;
    store.get('meta').expiresAt = (room as any).meta.expiresAt;
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE'))
        return { rows: [{ status: 'ACTIVE' }] };
      if (sql.includes('SELECT room_id, status FROM public.private_participants')) return { rows: [] };
      return { rows: [] };
    });
    await room.alarm();
    expect(mockQuery.mock.calls.some(([sql, params]) =>
      String(sql).includes('UPDATE public.private_rooms SET status') && params?.[0] === 'EXPIRED')).toBe(true);
    expect(store.size).toBe(0);
  });

  it('fails closed when a terminal parent is absent and never recreates it', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const token = 'missing-parent-token';
    await initializeRoom(room, token);
    mockQuery.mockResolvedValue({ rows: [] });
    const response = await room.fetch(new Request('https://do/internal/end', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }
    }));
    expect((await response.json() as any).archived).toBe(false);
    expect(store.get('outbox_drained')).toBe(false);
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO public.private_rooms'))).toBe(false);
    expect(state.storage.setAlarm).toHaveBeenCalled();
  });

  it('retries an ambiguous terminal COMMIT and a failed durable checkpoint', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'commit-token');
    (room as any).meta.status = 'EXPIRED_PENDING_SYNC';
    store.set('outbox_drained', false);
    let commits = 0;
    let failCommit = true;
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE'))
        return { rows: [{ status: 'ACTIVE' }] };
      if (sql.includes('SELECT room_id, status FROM public.private_participants')) return { rows: [] };
      if (sql === 'COMMIT') { commits++; if (failCommit) throw new Error('PRIVATE_COMMIT_ERROR'); }
      return { rows: [] };
    });
    const rollbackBefore = mockQuery.mock.calls.filter(([sql]) => sql === 'ROLLBACK').length;
    expect(await (room as any).finishTerminalBatch()).toBe('failed');
    expect(mockQuery.mock.calls.filter(([sql]) => sql === 'ROLLBACK')).toHaveLength(rollbackBefore);
    expect(store.get('terminal_projection_committed')).toBeUndefined();
    expect(store.get('outbox_drained')).not.toBe(true);
    failCommit = false;
    state.storage.put.mockImplementationOnce(async (key: string) => {
      if (key === 'archive_data_drained') store.set(key, true);
    });
    state.storage.put.mockImplementationOnce(async () => { throw new Error('PRIVATE_CHECKPOINT_ERROR'); });
    expect(await (room as any).finishTerminalBatch()).toBe('failed');
    expect(store.get('outbox_drained')).not.toBe(true);
    expect(await (room as any).finishTerminalBatch()).toBe('complete');
    expect(commits).toBe(3);
    expect(mockQuery.mock.calls.some(([sql, params]) =>
      String(sql).includes('UPDATE public.private_rooms SET status') && params?.[0] === 'EXPIRED')).toBe(true);
    expect(store.get('terminal_projection_committed')).toBe(true);
    expect(store.get('outbox_drained')).toBe(true);
  });

  it.each(['connect', 'begin', 'apply'])('retains terminal retry state after PostgreSQL %s failure', async stage => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'failure-token');
    (room as any).meta.status = 'ENDED';
    store.set('outbox_drained', false);
    let failing = true;
    if (stage === 'connect') mockConnect.mockImplementation(async () => { if (failing) throw new Error('PRIVATE_CONNECT'); });
    mockQuery.mockImplementation(async (sql: string) => {
      if (failing && stage === 'begin' && sql === 'BEGIN') throw new Error('PRIVATE_BEGIN');
      if (failing && stage === 'apply' && sql.includes('UPDATE public.private_rooms')) throw new Error('PRIVATE_APPLY');
      if (sql.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE'))
        return { rows: [{ status: 'ACTIVE' }] };
      if (sql.includes('SELECT room_id, status FROM public.private_participants')) return { rows: [] };
      return { rows: [] };
    });
    expect(await (room as any).finishTerminalBatch()).toBe('failed');
    expect(store.get('outbox_drained')).toBe(false);
    expect(store.get('terminal_projection_committed')).toBeUndefined();
    failing = false;
    expect(await (room as any).finishTerminalBatch()).toBe('complete');
    expect(store.get('outbox_drained')).toBe(true);
  });

  it('does not reverse an already removed participant or overwrite immutable fields', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'removed-token');
    (room as any).meta.status = 'ENDED';
    const participant = store.get('participant:creator-uuid-1');
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE'))
        return { rows: [{ status: 'ACTIVE' }] };
      if (sql.includes('FROM public.private_participants WHERE id = $1 FOR UPDATE'))
        return { rows: [{ room_id: participant.roomId, session_token_hash: participant.sessionTokenHash,
          display_name: participant.displayName, role: participant.role,
          ecdh_public_key: participant.ecdhPublicKey || null, joined_at: new Date(participant.joinedAt),
          status: 'REMOVED' }] };
      return { rows: [] };
    });
    expect(await (room as any).projectTerminalState()).toBe(true);
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes('UPDATE public.private_participants'))).toBe(false);
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO public.private_participants'))).toBe(false);
  });

  it.each([
    ['room_id', 'PRIVATE_ROOM'],
    ['session_token_hash', 'PRIVATE_HASH'],
    ['display_name', 'PRIVATE_NAME'],
    ['role', 'GUEST'],
    ['ecdh_public_key', 'PRIVATE_KEY'],
    ['joined_at', 'later']
  ])('rejects a terminal participant with conflicting %s and retries after correction', async (field, value) => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'participant-conflict-token');
    (room as any).meta.status = 'ENDED';
    store.set('outbox_drained', false);
    const participant = store.get('participant:creator-uuid-1');
    const matching = {
      room_id: participant.roomId, session_token_hash: participant.sessionTokenHash,
      display_name: participant.displayName, role: participant.role,
      ecdh_public_key: participant.ecdhPublicKey || null,
      joined_at: new Date(participant.joinedAt), status: 'ACTIVE'
    };
    const existing: Record<string, unknown> = { ...matching,
      [field]: field === 'joined_at' ? new Date(participant.joinedAt + 1) : value };
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE'))
        return { rows: [{ status: 'ACTIVE' }] };
      if (sql.includes('FROM public.private_participants WHERE id = $1 FOR UPDATE'))
        return { rows: [{ ...existing }] };
      return { rows: [] };
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await (room as any).projectTerminalState()).toBe(false);
      expect(store.get('terminal_projection_committed')).toBeUndefined();
      expect(store.get('outbox_drained')).toBe(false);
      expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes('UPDATE public.private_participants'))).toBe(false);
      expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO public.private_participants'))).toBe(false);
      expect(mockQuery.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE_ROOM|PRIVATE_HASH|PRIVATE_NAME|PRIVATE_KEY|participant-conflict-token|creator-uuid-1/);
      Object.assign(existing, matching);
      expect(await (room as any).projectTerminalState()).toBe(true);
      expect(store.get('terminal_projection_committed')).toBe(true);
    } finally { log.mockRestore(); }
  });

  it('permits a matching participant and updates only mutable status', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'status-only-token');
    (room as any).meta.status = 'ENDED';
    const participant = store.get('participant:creator-uuid-1');
    participant.status = 'DISCONNECTED';
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE'))
        return { rows: [{ status: 'ACTIVE' }] };
      if (sql.includes('FROM public.private_participants WHERE id = $1 FOR UPDATE'))
        return { rows: [{ room_id: participant.roomId,
          session_token_hash: participant.sessionTokenHash, display_name: participant.displayName,
          role: participant.role, ecdh_public_key: participant.ecdhPublicKey || null,
          joined_at: new Date(participant.joinedAt), status: 'ACTIVE' }] };
      return { rows: [] };
    });
    expect(await (room as any).projectTerminalState()).toBe(true);
    const updates = mockQuery.mock.calls.filter(([sql]) => String(sql).includes('UPDATE public.private_participants'));
    expect(updates).toHaveLength(1);
    expect(String(updates[0][0])).toMatch(/^UPDATE public\.private_participants SET status = \$1 WHERE id = \$2$/);
    expect(updates[0][1][0]).toBe('DISCONNECTED');
  });

  it('7. Degraded outage retention: never deletes uncommitted outbox data on DB failure', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'creator-token');

    // Add uncommitted message
    const msg: MessageRecord = {
      id: 'msg-1',
      roomId: 'test-room-remed',
      senderId: 'creator-uuid-1',
      seq: 1,
      encryptedPayload: 'msg-payload',
      nonce: 'nonce',
      keyEpoch: 1,
      createdAt: new Date().toISOString()
    };
    await state.storage.put('outbox:msg:0000000001', msg);

    // Force DB connection failure
    mockConnect.mockRejectedValue(new Error('Connection refused'));

    // Trigger room expiry alarm
    const meta = store.get('meta');
    meta.expiresAt = Date.now() - 1000;
    store.set('meta', meta);

    await room.alarm();

    // Verify room transitioned to EXPIRED_PENDING_SYNC
    const updatedMeta = store.get('meta');
    expect(updatedMeta.status).toBe('EXPIRED_PENDING_SYNC');

    // Verify data was NOT deleted
    expect(store.has('outbox:msg:0000000001')).toBe(true);
    // Verify retry alarm was armed
    const alarm = await state.storage.getAlarm();
    expect(alarm).toBeGreaterThan(Date.now());

    // Verify query returns HTTP 410
    const infoReq = new Request('https://do/internal/public-info', { method: 'GET' });
    const infoRes = await room.fetch(infoReq);
    expect(infoRes.status).toBe(410);
  });

  it('8. Constructor recovery: detects pending sync on restart and re-arms retry alarm', async () => {
    const { state, store } = createMockDurableObjectState();

    // Setup stored state simulating an isolate crash during EXPIRED_PENDING_SYNC
    store.set('meta', {
      roomId: 'crashed-room',
      status: 'EXPIRED_PENDING_SYNC',
      expiresAt: Date.now() - 50000,
      createdAt: Date.now() - 100000
    });
    store.set('last_synced_seq', 0);
    store.set('outbox_drained', false);
    store.set('outbox:msg:0000000001', {
      id: 'msg-uncommitted',
      seq: 1
    });

    // Instantiate new DO isolate (simulating restart)
    const restartedRoom = new PrivateChatRoom(state as any, mockEnv);

    // Await the asynchronous constructor blockConcurrencyWhile task
    await (state.blockConcurrencyWhile as any).mock.results[0].value;

    const alarm = await state.storage.getAlarm();
    expect(typeof alarm).toBe('number');
    expect(alarm).toBeGreaterThan(Date.now());
  });

  it('9. Enforces strict <= 1ms timestamp round-trip identity rule on deduplication', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    await initializeRoom(room, 'token-123');

    const baseTime = Date.now();
    const msgCreatedAt = new Date(baseTime).toISOString();

    const msg: MessageRecord = {
      id: 'msg-time-test',
      roomId: 'test-room-remed',
      senderId: 'creator-uuid-1',
      seq: 1,
      encryptedPayload: 'ciphertext-payload',
      nonce: 'nonce-exact',
      keyEpoch: 1,
      createdAt: msgCreatedAt
    };
    await state.storage.put('outbox:msg:0000000001', msg);

    // Sub-case A: 1ms discrepancy (database microsecond rounding) -> accepted as deduplication match
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [] };
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return { rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'key' }] };
      }
      if (sql.includes('UPDATE public.private_rooms')) return { rows: [] };
      if (sql.includes('SELECT status FROM public.private_participants')) {
        return { rows: [{ status: 'ACTIVE' }] };
      }
      if (sql.includes('UPDATE public.private_participants')) return { rows: [] };
      if (sql.includes('SELECT id, room_id, seq, sender_id')) {
        return {
          rows: [{
            id: 'msg-time-test',
            room_id: 'test-room-remed',
            seq: 1,
            sender_id: 'creator-uuid-1',
            nonce: 'nonce-exact',
            key_epoch: 1,
            created_at: new Date(baseTime + 1).toISOString(), // 1ms difference
            encrypted_payload: 'ciphertext-payload'
          }]
        };
      }
      return { rows: [] };
    });

    const successA = await (room as any).drainOutboxToPostgres();
    expect(successA).toBe(true);
    expect(store.get('last_synced_seq')).toBe(1);

    // Reset lastSyncedSeq for Sub-case B
    await state.storage.put('last_synced_seq', 0);
    (room as any).lastSyncedSeq = 0;

    // Sub-case B: 50ms discrepancy -> rejected as conflicting message, triggers ROLLBACK & quarantine
    let rollbackTriggered = false;
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN') return { rows: [] };
      if (sql === 'ROLLBACK') {
        rollbackTriggered = true;
        return { rows: [] };
      }
      if (sql.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return { rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'key' }] };
      }
      if (sql.includes('UPDATE public.private_rooms')) return { rows: [] };
      if (sql.includes('SELECT status FROM public.private_participants')) {
        return { rows: [{ status: 'ACTIVE' }] };
      }
      if (sql.includes('UPDATE public.private_participants')) return { rows: [] };
      if (sql.includes('SELECT id, room_id, seq, sender_id')) {
        return {
          rows: [{
            id: 'msg-time-test',
            room_id: 'test-room-remed',
            seq: 1,
            sender_id: 'creator-uuid-1',
            nonce: 'nonce-exact',
            key_epoch: 1,
            created_at: new Date(baseTime + 50).toISOString(), // 50ms difference exceeds <= 1ms
            encrypted_payload: 'ciphertext-payload'
          }]
        };
      }
      return { rows: [] };
    });

    const successB = await (room as any).drainOutboxToPostgres();
    expect(successB).toBe(false);
    expect(rollbackTriggered).toBe(true);
    expect(store.has('quarantine:msg:1')).toBe(true);
  });

  it('10. Constructor recovery: delegates post-tombstone cleanup to alarm() without direct deleteAll()', async () => {
    const { state, store } = createMockDurableObjectState();

    // Stored state: ENDED room, outbox drained, tombstone deadline in past
    store.set('meta', {
      roomId: 'ended-room',
      status: 'ENDED',
      expiresAt: Date.now() - 500000,
      createdAt: Date.now() - 600000
    });
    store.set('last_synced_seq', 5);
    store.set('outbox_drained', true);
    store.set('tombstone_deadline', Date.now() - 10000); // 10s in past

    // Instantiate restarted DO isolate
    const restartedRoom = new PrivateChatRoom(state as any, mockEnv);

    // Await constructor initialization
    await (state.blockConcurrencyWhile as any).mock.results[0].value;

    // Verify constructor did NOT delete data directly
    expect(store.has('meta')).toBe(true);

    // Verify constructor scheduled an immediate alarm for cleanup delegation
    const scheduledAlarm = await state.storage.getAlarm();
    expect(typeof scheduledAlarm).toBe('number');
    expect(scheduledAlarm).toBeLessThanOrEqual(Date.now() + 100);

    // Run alarm handler -> now guarded deletion executes
    await restartedRoom.alarm();
    expect(store.has('meta')).toBe(false);
  });
});
