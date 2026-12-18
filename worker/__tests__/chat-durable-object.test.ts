/**
 * Vitest Suite: Durable Object Chat Room (PrivateChatRoom)
 * 
 * Tests:
 * 1. Room initialization and storage setup
 * 2. Direct-join atomic admission
 * 3. Approval mode request enqueue and resolution
 * 4. Capacity enforcement and race condition elimination
 * 5. Brute-force rate limiting and backoff lockout
 * 6. Display name collision and sanitization
 * 7. Outbox monotonic sequencing and message storage
 * 8. Fail-closed outbox backpressure
 * 9. Cryptographic rekey bundle validation on participant ejection
 * 10. Inline expiry lockdown on all routes
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PrivateChatRoom, MAX_OUTBOX_MESSAGES } from '../chat/durable-object';
import { hashPasswordVerifier, hashToken } from '../chat/crypto';
import type { Env } from '../types';

function createMockDurableObjectState() {
  const store = new Map<string, any>();
  const sockets: any[] = [];
  let alarmTimestamp: number | null = null;

  const storage = {
    get: vi.fn(async (key: string) => store.get(key)),
    put: vi.fn(async (key: string, val: any) => { store.set(key, val); }),
    delete: vi.fn(async (key: string) => { store.delete(key); }),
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
    transaction: vi.fn(async (fn: (txn: any) => Promise<any>) => {
      return fn({
        list: async ({prefix}: {prefix: string}) => new Map([...store].filter(([key]) => key.startsWith(prefix))),
        get: async (k: string) => store.get(k),
        put: (k: string, v: any) => store.set(k, v),
        delete: (k: string) => store.delete(k)
      });
    }),
    setAlarm: vi.fn(async (t: number) => { alarmTimestamp = t; }),
    getAlarm: vi.fn(async () => alarmTimestamp)
  };

  const state = {
    storage,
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

  return { state, store, sockets };
}

function createMockWebSocket() {
  return {
    readyState: 1, // OPEN
    tags: [] as string[],
    sent: [] as string[],
    closeCode: null as number | null,
    closeReason: null as string | null,
    send: vi.fn(function (this: any, data: string) {
      this.sent.push(data);
    }),
    close: vi.fn(function (this: any, code: number, reason: string) {
      this.readyState = 3; // CLOSED
      this.closeCode = code;
      this.closeReason = reason;
    })
  };
}

describe('PrivateChatRoom Durable Object', () => {
  let mockEnv: Env;
  const passwordVerifierHex = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const saltHex = '0123456789abcdef0123456789abcdef';
  let passwordVerifierHash: string;

  beforeEach(async () => {
    mockEnv = {
      DB: {} as any,
      ASSETS: {} as any,
      VOICE_BUCKET: {
        put: vi.fn(async () => {}),
        get: vi.fn(async () => null),
        delete: vi.fn(async () => {})
      } as any
    };
    passwordVerifierHash = await hashPasswordVerifier(passwordVerifierHex, saltHex);
  });

  it('1. Initializes room metadata, wrapped key, and sets expiration alarm', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);

    const now = Date.now();
    const expiresAt = now + 10 * 60 * 1000;
    const creatorToken = 'creator-secret-token';
    const creatorTokenHash = await hashToken(creatorToken);
    const creatorRecoverySecret = 'txtli-creator-recovery-key';
    const creatorRecoveryHash = await hashToken(creatorRecoverySecret);

    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom01',
          creatorTokenHash,
          creatorRecoveryHash,
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap-salt-01',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        wrappedKey: {
          ciphertext: 'enc-wrapped-room-key',
          iv: 'iv-wrap-96',
          saltWrap: 'wrap-salt-01'
        },
        creatorParticipant: {
          id: 'creator-uuid',
          roomId: 'testroom01',
          displayName: 'Creator',
          role: 'CREATOR',
          sessionTokenHash: creatorTokenHash,
          joinedAt: now,
          status: 'ACTIVE'
        }
      })
    });

    const res = await room.fetch(initReq);
    expect(res.status).toBe(200);

    // Verify stored metadata and alarm
    expect(store.get('meta')).toBeDefined();
    expect(store.get('wrapped_key')).toBeDefined();
    expect(store.get('participant:creator-uuid')).toBeDefined();
    expect(state.storage.setAlarm).toHaveBeenCalledWith(expiresAt);
  });

  it('2. Admits valid direct-join participants atomically', async () => {
    const { state } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);

    const now = Date.now();
    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom02',
          creatorTokenHash: 'h',
          creatorRecoveryHash: 'r',
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap-salt',
          joinMode: 'DIRECT',
          maxCapacity: 3,
          expiresAt: now + 300000,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        wrappedKey: { ciphertext: 'c-wrap', iv: 'iv-wrap', saltWrap: 'wrap-salt' },
        creatorParticipant: { id: 'c1', roomId: 'testroom02', displayName: 'Creator', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    const joinReq = new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passwordVerifier: passwordVerifierHex,
        displayName: 'Alice'
      })
    });

    const joinRes = await room.fetch(joinReq);
    expect(joinRes.status).toBe(200);
    const data = await joinRes.json() as any;

    expect(data.status).toBe('ADMITTED');
    expect(data.role).toBe('GUEST');
    expect(data.wrappedRoomKey).toBe('c-wrap');
    expect(data.participantId).toBeDefined();
    expect(data.sessionToken).toBeDefined();
  });

  it.each(['approve', 'reject', 'capacity', 'name', 'expired'])('binds a pending approval to its guest: %s', async scenario => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as unknown as DurableObjectState, mockEnv);
    const post = (path: string, body: unknown) => room.fetch(new Request('https://do/internal/'+path, {method:'POST', body:JSON.stringify(body)}));
    await post('create', {meta:{roomId:'fixture', passwordSalt:saltHex, passwordVerifierHash, joinMode:'APPROVAL',
      expiresAt:Date.now()+300000, status:'ACTIVE', keyEpoch:1, maxCapacity:2},
      creatorParticipant:{id:'host', displayName:'Host', status:'ACTIVE', role:'CREATOR'}});
    const request = async (name: string) => (await post('join', {displayName:name, passwordVerifier:passwordVerifierHex, ecdhPublicKey:'fixture-public'})).json() as Promise<{requestId:string;claimSecret:string}>;
    const [first, second] = await Promise.all([request('Guest'), request('Other')]);
    expect((await post('claim', {...first, claimSecret:second.claimSecret})).status).toBe(403);
    const host = createMockWebSocket();
    state.acceptWebSocket(host, ['participantId:host','role:creator']);
    const decide = (decision:string) => room.webSocketMessage(host as unknown as WebSocket, JSON.stringify({
      type:'RESOLVE_REQUEST', requestId:first.requestId, decision, epoch:1,
      encryptedKeyEnvelope:JSON.stringify({ciphertext:'fixture',iv:'fixture',ephemeralPublicKey:'fixture'})
    }));
    await decide(scenario === 'reject' ? 'REJECT' : 'APPROVE');
    await decide(scenario === 'reject' ? 'APPROVE' : 'REJECT');
    expect([...store.keys()].filter(k=>k.startsWith('participant:'))).toHaveLength(1);
    if (scenario === 'capacity' || scenario === 'name') {
      store.get('meta').maxCapacity = scenario === 'name' ? 5 : 2;
      store.set('participant:other', {status:'ACTIVE', displayName:scenario === 'name' ? 'gUeSt' : 'Someone'});
    }
    if (scenario === 'expired') store.get('pending_request:'+first.requestId).createdAt -= 121000;
    const result = await post('claim', first);
    expect(result.status).toBe(({approve:200, reject:403, capacity:409, name:409, expired:410})[scenario]);
    if (scenario === 'approve') {
      const body = await result.json() as {participantId:string};
      expect(await (await post('claim',first)).json()).toMatchObject({ participantId:body.participantId });
      expect(store.get('participant:'+body.participantId).sessionTokenHash).toBe(await hashToken(first.claimSecret));
    }
    expect((await post('claim',second)).status).toBe(202);
  });

  it('3. Rejects invalid room password and enforces brute-force backoff', async () => {
    const { state } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const now = Date.now();

    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom03',
          creatorTokenHash: 'h',
          creatorRecoveryHash: 'r',
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt: now + 300000,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        creatorParticipant: { id: 'c1', roomId: 'testroom03', displayName: 'C', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    // 4 failed attempts from same IP
    for (let i = 0; i < 4; i++) {
      const res = await room.fetch(new Request('https://do/internal/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
        body: JSON.stringify({ passwordVerifier: 'wrong-verifier', displayName: 'Attacker' })
      }));
      expect(res.status).toBe(401);
    }

    // 5th failed attempt triggers 60s lockout
    const res5 = await room.fetch(new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify({ passwordVerifier: 'wrong-verifier', displayName: 'Attacker' })
    }));
    expect(res5.status).toBe(401);

    // 6th attempt is blocked immediately with 429 Too Many Requests
    const res6 = await room.fetch(new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify({ passwordVerifier: passwordVerifierHex, displayName: 'Attacker' })
    }));
    expect(res6.status).toBe(429);
  });

  it('4. Enforces capacity limit and rejects over-capacity joins', async () => {
    const { state } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const now = Date.now();

    // Max capacity 2 (1 creator + 1 guest)
    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom04',
          creatorTokenHash: 'h',
          creatorRecoveryHash: 'r',
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap',
          joinMode: 'DIRECT',
          maxCapacity: 2,
          expiresAt: now + 300000,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        creatorParticipant: { id: 'c1', roomId: 'testroom04', displayName: 'Creator', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    // 1st guest joins -> accepted
    const res1 = await room.fetch(new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passwordVerifier: passwordVerifierHex, displayName: 'Guest1' })
    }));
    expect(res1.status).toBe(200);

    // 2nd guest joins -> rejected with 409 Room Full
    const res2 = await room.fetch(new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passwordVerifier: passwordVerifierHex, displayName: 'Guest2' })
    }));
    expect(res2.status).toBe(409);
    const err = await res2.json() as any;
    expect(err.error).toMatch(/maximum participant capacity/);
  });

  it('5. Rejects duplicate display names (case-insensitive)', async () => {
    const { state } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const now = Date.now();

    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom05',
          creatorTokenHash: 'h',
          creatorRecoveryHash: 'r',
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt: now + 300000,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        creatorParticipant: { id: 'c1', roomId: 'testroom05', displayName: 'Alice', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    // Join with name 'alice' (different case)
    const res = await room.fetch(new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passwordVerifier: passwordVerifierHex, displayName: '  aLiCe  ' })
    }));
    expect(res.status).toBe(409);
    const err = await res.json() as any;
    expect(err.error).toMatch(/already taken/);
  });

  it('6. Enforces inline expiry across routes when expired', async () => {
    const { state } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const now = Date.now();

    // Expired 1 second ago
    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom06',
          creatorTokenHash: 'h',
          creatorRecoveryHash: 'r',
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt: now - 1000,
          createdAt: now - 60000,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        creatorParticipant: { id: 'c1', roomId: 'testroom06', displayName: 'C', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    // Attempt join -> 410 Gone
    const res = await room.fetch(new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passwordVerifier: passwordVerifierHex, displayName: 'LateGuest' })
    }));
    expect(res.status).toBe(410);
  });

  it('7. Commits messages to durable outbox and enforces backpressure limit', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const now = Date.now();

    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom07',
          creatorTokenHash: 'h',
          creatorRecoveryHash: 'r',
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt: now + 300000,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        creatorParticipant: { id: 'creator-1', roomId: 'testroom07', displayName: 'Creator', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    const mockWs = createMockWebSocket();
    mockWs.tags = ['participantId:creator-1', 'role:creator'];

    // Send valid message
    await room.webSocketMessage(mockWs as any, JSON.stringify({
      type: 'SEND_MESSAGE',
      encryptedPayload: 'msg-ciphertext-1',
      nonce: 'nonce-12',
      keyEpoch: 1
    }));

    expect(store.get('msg_seq')).toBe(1);
    expect(store.get('outbox:msg:0000000001')).toBeDefined();
    expect(store.get('outbox:msg:0000000001').encryptedPayload).toBe('msg-ciphertext-1');

    // Simulate backlog reaching MAX_OUTBOX_MESSAGES
    (room as any).msgSeq = MAX_OUTBOX_MESSAGES;
    (room as any).lastSyncedSeq = 0;

    await room.webSocketMessage(mockWs as any, JSON.stringify({
      type: 'SEND_MESSAGE',
      encryptedPayload: 'msg-ciphertext-overflow',
      nonce: 'nonce-12',
      keyEpoch: 1
    }));

    const lastSent = JSON.parse(mockWs.sent[mockWs.sent.length - 1]);
    expect(lastSent.type).toBe('ERROR');
    expect(lastSent.code).toBe('STORAGE_BACKPRESSURE');
  });

  it('8. Validates participant removal and rekey bundle', async () => {
    const { state, store } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);
    const now = Date.now();

    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom08',
          creatorTokenHash: 'h',
          creatorRecoveryHash: 'r',
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt: now + 300000,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        wrappedKey: { ciphertext: 'wrap-c', iv: 'wrap-iv', saltWrap: 'wrap' },
        creatorParticipant: { id: 'c1', roomId: 'testroom08', displayName: 'Creator', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    // Add Guest 1 (to be ejected) and Guest 2 (to remain)
    const g1Res = await room.fetch(new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passwordVerifier: passwordVerifierHex, displayName: 'BadActor' })
    }));
    const g1Data = await g1Res.json() as any;

    const g2Res = await room.fetch(new Request('https://do/internal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passwordVerifier: passwordVerifierHex, displayName: 'GoodGuest' })
    }));
    const g2Data = await g2Res.json() as any;

    const creatorWs = createMockWebSocket();
    creatorWs.tags = ['participantId:c1', 'role:creator'];

    const targetWs = createMockWebSocket();
    targetWs.tags = [`participantId:${g1Data.participantId}`, 'role:guest'];
    state.acceptWebSocket(targetWs as any, targetWs.tags);

    // Eject and rekey
    await room.webSocketMessage(creatorWs as any, JSON.stringify({
      type: 'EJECT_AND_REKEY',
      targetParticipantId: g1Data.participantId,
      expectedCurrentEpoch: 1,
      nextEpoch: 2,
      rekeyedEnvelopes: {
        [g2Data.participantId]: {
          ephemeralPublicKey: 'fixture-sender-public',
          ciphertext: 'enc-epoch-2-for-g2',
          iv: '123456789012'
        }
      }
    }));

    // Target socket was severed with code 4003
    expect(targetWs.closeCode).toBe(4003);

    // Target status marked REMOVED
    const targetRec = store.get(`participant:${g1Data.participantId}`);
    expect(targetRec.status).toBe('REMOVED');

    // Wrapped key deleted and mode escalated to APPROVAL
    expect(store.get('wrapped_key')).toBeUndefined();
    const updatedMeta = store.get('meta');
    expect(updatedMeta.joinMode).toBe('APPROVAL');
    expect(updatedMeta.keyEpoch).toBe(2);

    // Rekey envelope stored for remaining guest
    expect(store.get(`key_envelope:2:${g2Data.participantId}`)).toBeDefined();
  });

  it('9. Returns public room info, authentic salts, and active participant counts', async () => {
    const { state } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);

    const now = Date.now();
    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom09',
          creatorTokenHash: 'h',
          creatorRecoveryHash: 'r',
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap-salt-09',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt: now + 300000,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        creatorParticipant: { id: 'c1', roomId: 'testroom09', displayName: 'Creator', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    const infoRes = await room.fetch(new Request('https://do/internal/public-info', { method: 'GET' }));
    expect(infoRes.status).toBe(200);
    const data = await infoRes.json() as any;

    expect(data.roomId).toBe('testroom09');
    expect(data.joinMode).toBe('DIRECT');
    expect(data.maxCapacity).toBe(5);
    expect(data.activeCount).toBe(1);
    expect(data.passwordSalt).toBe(saltHex);
    expect(data.clientSaltWrap).toBe('wrap-salt-09');
    expect(data.status).toBe('ACTIVE');
  });

  it('10. Correctly orders double-digit sequence numbers and replays without skipping', async () => {
    const { state } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);

    const now = Date.now();
    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom10',
          creatorTokenHash: 'h',
          creatorRecoveryHash: 'r',
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap-salt-10',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt: now + 300000,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        creatorParticipant: { id: 'c1', roomId: 'testroom10', displayName: 'Creator', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    const ws = createMockWebSocket();
    ws.tags = ['participantId:c1', 'role:creator'];

    // Send 15 messages (spanning 1-9 and 10-15)
    for (let i = 1; i <= 15; i++) {
      await room.webSocketMessage(ws as any, JSON.stringify({
        type: 'SEND_MESSAGE',
        encryptedPayload: `msg-payload-${i}`,
        nonce: `nonce-${i}`,
        keyEpoch: 1
      }));
    }

    // A reconnecting socket that last saw seq 8
    const reconnectWs = createMockWebSocket();
    reconnectWs.tags = ['participantId:c1', 'role:creator'];

    await room.webSocketMessage(reconnectWs as any, JSON.stringify({
      type: 'RECONNECT',
      lastSeenSeq: 8,
      currentEpoch: 1
    }));

    // Expect exactly messages 9, 10, 11, 12, 13, 14, 15 in strict monotonic order
    expect(reconnectWs.sent.length).toBe(7);
    const parsedReplayed = reconnectWs.sent.map(s => JSON.parse(s));
    expect(parsedReplayed.map(m => m.seq)).toEqual([9, 10, 11, 12, 13, 14, 15]);
  });

  it('11. Returns wrapped room key upon authority reclaim when direct-join key exists', async () => {
    const { state } = createMockDurableObjectState();
    const room = new PrivateChatRoom(state as any, mockEnv);

    const now = Date.now();
    const recoverySecret = 'txtli-creator-recovery-secret-11';
    const creatorRecoveryHash = await hashToken(recoverySecret);

    await room.fetch(new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId: 'testroom11',
          creatorTokenHash: 'h',
          creatorRecoveryHash,
          passwordVerifierHash,
          passwordSalt: saltHex,
          clientSaltWrap: 'wrap-salt-11',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt: now + 300000,
          createdAt: now,
          status: 'ACTIVE',
          keyEpoch: 1
        },
        wrappedKey: {
          ciphertext: 'enc-wrapped-key-11',
          iv: 'iv-wrap-11',
          saltWrap: 'wrap-salt-11'
        },
        creatorParticipant: { id: 'c1', roomId: 'testroom11', displayName: 'Creator', role: 'CREATOR', sessionTokenHash: 'h', joinedAt: now, status: 'ACTIVE' }
      })
    }));

    const reclaimReq = new Request('https://do/internal/reclaim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recoverySecret, displayName: 'Creator' })
    });

    const reclaimRes = await room.fetch(reclaimReq);
    expect(reclaimRes.status).toBe(200);
    const data = await reclaimRes.json() as any;

    expect(data.role).toBe('CREATOR');
    expect(data.newCreatorToken).toBeDefined();
    expect(data.wrappedRoomKey).toBe('enc-wrapped-key-11');
    expect(data.wrappedKeyIv).toBe('iv-wrap-11');
    expect(data.saltWrap).toBe('wrap-salt-11');
  });
});
