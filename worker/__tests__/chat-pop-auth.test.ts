import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PrivateChatRoom } from '../chat/durable-object';
import {
  WS_TICKET_HEADER,
  WS_TICKET_TTL_MS,
  WS_CHALLENGE_TTL_MS,
  WS_RESERVATION_TTL_MS,
  POP_PROTOCOL_TAG,
  TXTLI_CHAT_SUBPROTOCOL
} from '../chat/types';
import type {
  PrivateRoomMeta,
  ParticipantRecord,
  WsTicketRecord,
  PendingAttemptRecord,
  WebSocketAttachment,
  ChallengeFrame,
  AuthenticatedFrame
} from '../chat/types';
import {
  hashToken,
  generateRandomToken,
  validateClientPublicKeyJwk,
  computePublicKeyFingerprint,
  buildCanonicalPopPayload,
  verifyEcdsaPopSignature
} from '../chat/crypto';
import {
  generateEcdsaKeypair,
  signPopPayload
} from '../../src/chat/crypto/e2ee';

/**
 * Mock WebSocket implementation supporting Cloudflare Workers Durable Objects
 * WebSocket Hibernation attachment APIs (serializeAttachment / deserializeAttachment).
 */
class MockServerWebSocket {
  sentFrames: string[] = [];
  closedCode?: number;
  closedReason?: string;
  isOpen = true;
  attachment: any = null;

  send(data: string) {
    if (!this.isOpen) throw new Error('WebSocket is already closed');
    this.sentFrames.push(data);
  }

  close(code?: number, reason?: string) {
    this.isOpen = false;
    this.closedCode = code;
    this.closedReason = reason;
  }

  serializeAttachment(attachment: any) {
    this.attachment = JSON.parse(JSON.stringify(attachment));
  }

  deserializeAttachment() {
    return this.attachment ? JSON.parse(JSON.stringify(this.attachment)) : null;
  }
}

class MockWebSocketPair {
  0: any;
  1: MockServerWebSocket;

  constructor() {
    this[0] = {};
    this[1] = new MockServerWebSocket();
    this['0'] = this[0];
    this['1'] = this[1];
  }
}

const OriginalResponse = globalThis.Response;

class MockResponse {
  status: number;
  headers: Headers;
  webSocket?: any;
  body: any;
  constructor(body?: any, init?: any) {
    this.body = body;
    this.status = init?.status !== undefined ? init.status : 200;
    this.headers = new Headers(init?.headers);
    this.webSocket = init?.webSocket;
  }
  async json() {
    return typeof this.body === 'string' ? JSON.parse(this.body) : this.body;
  }
  async text() {
    return typeof this.body === 'string' ? this.body : JSON.stringify(this.body);
  }
}

describe('Stage 30I — Proof-of-Possession (PoP) Authentication Implementation', () => {
  let activeTimers: any[] = [];

  beforeEach(() => {
    (globalThis as any).WebSocketPair = MockWebSocketPair;
    (globalThis as any).Response = MockResponse;
  });

  afterEach(() => {
    globalThis.Response = OriginalResponse;
    for (const t of activeTimers) clearTimeout(t);
    activeTimers = [];
  });

  function createTransactionalStorage() {
    const data = new Map<string, any>();
    let txQueue = Promise.resolve();

    const listFn = vi.fn(async (opts?: { prefix?: string }) => {
      const result = new Map<string, any>();
      const prefix = opts?.prefix || '';
      for (const [k, v] of data.entries()) {
        if (k.startsWith(prefix)) {
          result.set(k, v);
        }
      }
      return result;
    });

    const transactionFn = vi.fn(async (cb: (tx: any) => Promise<any>) => {
      const currentTx = txQueue.then(async () => {
        const stagedPuts = new Map<string, any>();
        const stagedDeletes = new Set<string>();
        const txOps = {
          get: async (k: string) => {
            if (stagedDeletes.has(k)) return undefined;
            if (stagedPuts.has(k)) return stagedPuts.get(k);
            return data.get(k);
          },
          put: async (k: string, v: any) => {
            stagedDeletes.delete(k);
            stagedPuts.set(k, v);
          },
          delete: async (k: string) => {
            stagedPuts.delete(k);
            stagedDeletes.add(k);
          }
        };
        const result = await cb(txOps);
        for (const k of stagedDeletes) data.delete(k);
        for (const [k, v] of stagedPuts) data.set(k, v);
        return result;
      });
      txQueue = currentTx.then(() => {}, () => {});
      return currentTx;
    });

    const mockStorageOps = {
      get: vi.fn(async (key: string) => data.get(key)),
      put: vi.fn(async (key: string, val: any) => { data.set(key, val); }),
      delete: vi.fn(async (key: string) => { data.delete(key); }),
      deleteAll: vi.fn(async () => { data.clear(); }),
      list: listFn,
      deleteAlarm: vi.fn(async () => {}),
      setAlarm: vi.fn(async () => {}),
      transaction: transactionFn
    };

    return { data, storage: mockStorageOps };
  }

  async function setupTestRoom(options: { isExpired?: boolean; isEnded?: boolean } = {}) {
    const { data: storageData, storage: mockStorageOps } = createTransactionalStorage();
    const acceptedSockets: Array<{ ws: MockServerWebSocket; tags: string[] }> = [];

    const mockCtx: any = {
      storage: mockStorageOps,
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => fn()),
      acceptWebSocket: vi.fn((server: MockServerWebSocket, tags: string[]) => {
        acceptedSockets.push({ ws: server, tags });
      }),
      getWebSockets: vi.fn((tagFilter?: string) => {
        if (!tagFilter) return acceptedSockets.map(s => s.ws);
        return acceptedSockets.filter(s => s.tags.includes(tagFilter)).map(s => s.ws);
      }),
      getTags: vi.fn((ws: MockServerWebSocket) => {
        const found = acceptedSockets.find(s => s.ws === ws);
        return found ? found.tags : [];
      })
    };

    const roomId = 'room-stage-30i-pop';
    const rawCreatorToken = generateRandomToken(32);
    const creatorTokenHash = await hashToken(rawCreatorToken);

    const rawGuestToken = generateRandomToken(32);
    const guestTokenHash = await hashToken(rawGuestToken);

    const room: any = new PrivateChatRoom(mockCtx, {} as any);

    const now = Date.now();
    const meta: PrivateRoomMeta = {
      roomId,
      creatorTokenHash,
      creatorRecoveryHash: 'mock-recovery-30i',
      passwordVerifierHash: 'mock-pw-30i',
      passwordSalt: 'mock-salt-30i',
      clientSaltWrap: 'mock-wrap-30i',
      joinMode: 'DIRECT',
      maxCapacity: 5,
      expiresAt: options.isExpired ? now - 10000 : now + 600000,
      createdAt: options.isExpired ? now - 20000 : now,
      status: options.isEnded ? 'ENDED' : (options.isExpired ? 'EXPIRED' : 'ACTIVE'),
      keyEpoch: 1
    };

    const creatorParticipant: ParticipantRecord = {
      id: 'creator-30i',
      roomId,
      displayName: 'CreatorHost30I',
      role: 'CREATOR',
      sessionTokenHash: creatorTokenHash,
      joinedAt: now,
      status: 'ACTIVE'
    };

    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meta, creatorParticipant })
    });
    await room.fetch(initReq);

    const guestParticipant: ParticipantRecord = {
      id: 'guest-30i',
      roomId,
      displayName: 'GuestUser30I',
      role: 'GUEST',
      sessionTokenHash: guestTokenHash,
      joinedAt: now,
      status: 'ACTIVE'
    };
    room.participants.set(guestParticipant.id, guestParticipant);
    await mockCtx.storage.put(`participant:${guestParticipant.id}`, guestParticipant);

    return {
      room,
      roomId,
      rawCreatorToken,
      rawGuestToken,
      creatorParticipant,
      guestParticipant,
      storageData,
      mockStorageOps,
      mockCtx,
      acceptedSockets
    };
  }

  describe('Stage 30J1 admission boundaries', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    function signal() {
      let release!: () => void;
      const promise = new Promise<void>(resolve => { release = resolve; });
      return { promise, release };
    }

    async function issueBoundTicket() {
      const fixture = await setupTestRoom();
      const { room, rawGuestToken, guestParticipant, storageData } = fixture;
      const keypair = await generateEcdsaKeypair();
      const response = await room.fetch(new Request('https://do/internal/ws-ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
      }));
      expect(response.status).toBe(200);
      const { ticket } = await response.json();
      const ticketHash = await hashToken(ticket);
      const ticketKey = `ticket:${ticketHash}`;
      const attemptKey = `pending_attempt:${ticketHash}`;
      const activeKey = `active_ticket:${guestParticipant.id}`;
      const ticketExpiry = (storageData.get(ticketKey) as WsTicketRecord).expiresAt;
      const upgrade = () => room.fetch(new Request('https://do/internal/ws', {
        headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
      }));
      return { ...fixture, keypair, ticketHash, ticketKey, attemptKey, activeKey, ticketExpiry, upgrade };
    }

    async function prepareProof(fixture: Awaited<ReturnType<typeof issueBoundTicket>>) {
      expect((await fixture.upgrade()).status).toBe(101);
      const socket = fixture.acceptedSockets[0].ws;
      const challenge = JSON.parse(socket.sentFrames[0]) as ChallengeFrame;
      const payload = buildCanonicalPopPayload({
        protocol: POP_PROTOCOL_TAG,
        roomId: fixture.roomId,
        participantId: fixture.guestParticipant.id,
        role: fixture.guestParticipant.role,
        ticketHash: fixture.ticketHash,
        attemptId: challenge.attemptId,
        challengeNonce: challenge.nonce,
        expiresAt: challenge.expiresAt
      });
      const signature = await signPopPayload(fixture.keypair.privateKey, payload);
      const submit = () => fixture.room.webSocketMessage(socket, JSON.stringify({ type: 'PROOF', signature }));
      return { socket, challenge, submit };
    }

    it('revokes creator tickets and pending proof on reclaim and preserves the successor ticket', async () => {
      const f = await setupTestRoom();
      const recoverySecret = generateRandomToken(32);
      f.room.meta.creatorRecoveryHash = await hashToken(recoverySecret);
      const keys = await generateEcdsaKeypair();
      const post = (path: string, body: unknown) => f.room.fetch(new Request('https://do/internal/'+path, {method:'POST',body:JSON.stringify(body)}));
      const issue = (sessionToken: string) => post('ws-ticket', {sessionToken,clientPublicKey:keys.publicKeyJwk});
      const {ticket} = await (await issue(f.rawCreatorToken)).json();
      const hash = await hashToken(ticket);
      await f.room.fetch(new Request('https://do/internal/ws', {headers:{Upgrade:'websocket',[WS_TICKET_HEADER]:ticket}}));
      const old = f.acceptedSockets[0].ws;
      const attempt = old.deserializeAttachment().attemptId;
      const reclaimed = await Promise.all([post('reclaim',{recoverySecret}),post('reclaim',{recoverySecret})]);
      expect(reclaimed.map(r=>r.status)).toEqual([200,200]);
      expect(f.storageData.has('ticket:'+hash)).toBe(false);
      expect(f.storageData.has('pending_attempt:'+hash)).toBe(false);
      expect((await issue(f.rawCreatorToken)).status).toBe(401);
      const issued = await Promise.all(reclaimed.map(async r=>issue((await r.json()).newCreatorToken)));
      expect(issued.map(r=>r.status).sort()).toEqual([200,401]);
      const successor = await issued.find(r=>r.status===200).json();
      await f.room.handleChallengeTimeout(old,attempt,hash);
      expect(f.storageData.has('ticket:'+await hashToken(successor.ticket))).toBe(true);
    });

    it('returns 429 to an overlapping upgrade before either socket is accepted', async () => {
      const { mockStorageOps, storageData, attemptKey, upgrade, acceptedSockets } = await issueBoundTicket();
      const committed = signal();
      const resume = signal();
      const transact = mockStorageOps.transaction.getMockImplementation()!;
      mockStorageOps.transaction.mockImplementationOnce(async callback => {
        const result = await transact(callback);
        committed.release();
        await resume.promise;
        return result;
      });
      const first = upgrade();
      let attempt: PendingAttemptRecord;
      try {
        await committed.promise;
        attempt = storageData.get(attemptKey);
        expect(attempt).toBeDefined();
        expect((await upgrade()).status).toBe(429);
        expect(acceptedSockets).toHaveLength(0);
        expect(storageData.get(attemptKey)).toEqual(attempt);
      } finally {
        resume.release();
      }
      expect((await first).status).toBe(101);
      expect(acceptedSockets).toHaveLength(1);
      expect(acceptedSockets[0].ws.deserializeAttachment()).toMatchObject({
        state: 'PENDING_PROOF', attemptId: attempt.attemptId
      });
    });

    it('rejects a new PoP reservation at ticket expiry', async () => {
      const f = await issueBoundTicket();
      vi.setSystemTime(f.ticketExpiry);
      expect((await f.upgrade()).status).toBe(403);
      expect(f.storageData.has(f.attemptKey)).toBe(false);
      expect(f.acceptedSockets).toHaveLength(0);
    });

    it('preserves immediate single-use admission for a legacy ticket without a public key', async () => {
      const { room, rawGuestToken, guestParticipant, acceptedSockets, storageData } = await setupTestRoom();
      const issued = await room.fetch(new Request('https://do/internal/ws-ticket', {
        method: 'POST', body: JSON.stringify({ sessionToken: rawGuestToken })
      }));
      expect(issued.status).toBe(200);
      const { ticket } = await issued.json();
      const ticketHash = await hashToken(ticket);
      const upgrade = () => room.fetch(new Request('https://do/internal/ws', {
        headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
      }));
      expect((await upgrade()).status).toBe(101);
      const socket = acceptedSockets[0].ws;
      expect(socket.deserializeAttachment()).toMatchObject({ state: 'AUTHENTICATED', attemptId: 'legacy' });
      expect(socket.sentFrames.map(frame => JSON.parse(frame).type)).not.toContain('CHALLENGE');
      expect(storageData.has(`ticket:${ticketHash}`)).toBe(false);
      expect(storageData.has(`active_ticket:${guestParticipant.id}`)).toBe(false);
      expect(storageData.has(`pending_attempt:${ticketHash}`)).toBe(false);
      expect((await upgrade()).status).toBe(403);
      expect(acceptedSockets).toHaveLength(1);
    });

    it('honors a live reservation after the original ticket expires', async () => {
      const f = await issueBoundTicket();
      vi.setSystemTime(f.ticketExpiry - 1);
      const { socket, submit } = await prepareProof(f);
      expect(f.storageData.get(f.attemptKey).expiresAt).toBe(f.ticketExpiry - 1 + WS_RESERVATION_TTL_MS);
      vi.setSystemTime(f.ticketExpiry + 1);
      await submit();
      expect(socket.deserializeAttachment().state).toBe('AUTHENTICATED');
      for (const key of [f.ticketKey, f.activeKey, f.attemptKey]) expect(f.storageData.has(key)).toBe(false);
    });

    it('rejects proof received exactly at the challenge deadline', async () => {
      const f = await issueBoundTicket();
      const { socket, challenge, submit } = await prepareProof(f);
      vi.setSystemTime(challenge.expiresAt);
      await submit();
      expect(socket.closedCode).toBe(4408);
      expect(f.storageData.has(f.ticketKey)).toBe(true);
    });

    it.each([
      ['participant removed', 4003],
      ['room ended', 4003],
      ['reservation expired', 4408],
      ['reservation replaced', 4003],
      ['challenge deadline passed after receipt', undefined]
    ] as const)('revalidates after asynchronous verification: %s', async (change, closeCode) => {
      const f = await issueBoundTicket();
      const { socket, submit, challenge } = await prepareProof(f);
      const entered = signal();
      const resume = signal();
      const verify = crypto.subtle.verify.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, 'verify').mockImplementationOnce(async (...args) => {
        entered.release();
        await resume.promise;
        return verify(...args);
      });
      const transactionsBeforeProof = f.mockStorageOps.transaction.mock.calls.length;
      const submitted = submit();
      try {
        await entered.promise;
        expect(socket.deserializeAttachment().state).toBe('VERIFYING');
        expect(f.mockStorageOps.transaction).toHaveBeenCalledTimes(transactionsBeforeProof);
        if (change === 'participant removed') {
          await f.mockStorageOps.put(`participant:${f.guestParticipant.id}`, { ...f.guestParticipant, status: 'REMOVED' });
        } else if (change === 'room ended') {
          await f.mockStorageOps.put('meta', { ...f.storageData.get('meta'), status: 'ENDED' });
        } else if (change === 'reservation expired') {
          vi.setSystemTime(f.storageData.get(f.attemptKey).expiresAt);
        } else if (change === 'reservation replaced') {
          vi.setSystemTime(f.storageData.get(f.attemptKey).expiresAt);
          expect((await f.upgrade()).status).toBe(101);
        } else {
          vi.setSystemTime(challenge.expiresAt + 1);
        }
      } finally {
        resume.release();
        await submitted;
      }
      expect(socket.closedCode).toBe(closeCode);
      const authenticated = socket.deserializeAttachment().state === 'AUTHENTICATED';
      expect(authenticated).toBe(closeCode === undefined);
      expect(socket.sentFrames.some(frame => JSON.parse(frame).type === 'AUTHENTICATED')).toBe(authenticated);
      expect(f.storageData.has(f.ticketKey)).toBe(!authenticated);
      expect(f.storageData.has(f.activeKey)).toBe(!authenticated);
      if (change === 'reservation replaced') {
        expect(socket.closedReason).toBe('Pending attempt mismatched or superseded');
        expect(f.storageData.get(f.attemptKey).attemptId).toBe(f.acceptedSockets[1].ws.deserializeAttachment().attemptId);
      }
    });

    it('keeps the ticket and active pointer when final consumption rolls back', async () => {
      const f = await issueBoundTicket();
      const { socket, submit } = await prepareProof(f);
      const transact = f.mockStorageOps.transaction.getMockImplementation()!;
      const failure = new Error('simulated storage failure');
      f.mockStorageOps.transaction.mockImplementationOnce(callback => transact(async tx => {
        await callback(tx);
        for (const key of [f.ticketKey, f.activeKey, f.attemptKey]) expect(await tx.get(key)).toBeUndefined();
        throw failure;
      }));
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      await submit();
      expect(log).toHaveBeenCalledTimes(1);
      const diagnostic = JSON.parse(log.mock.calls[0][0]);
      expect(diagnostic).toMatchObject({
        component: 'private-chat', event: 'proof_storage_transaction_failed', error_category: 'storage_error'
      });
      expect(Object.keys(diagnostic).sort()).toEqual(['component', 'error_category', 'event', 'timestamp']);
      expect(JSON.stringify(log.mock.calls)).not.toContain(failure.message);
      expect(socket.closedCode).toBe(1011);
      expect(socket.sentFrames.map(frame => JSON.parse(frame).type)).toEqual(['CHALLENGE']);
      expect(f.storageData.has(f.ticketKey)).toBe(true);
      expect(f.storageData.get(f.activeKey)).toBe(f.ticketHash);
    });
  });

  // --- Suite 1: Full End-to-End Proof-of-Possession Handshake ---

  it('1. Full E2E PoP Handshake: Ticket issuance with JWK -> 101 with CHALLENGE -> PROOF verification -> AUTHENTICATED', async () => {
    const { room, roomId, rawGuestToken, guestParticipant, storageData, acceptedSockets } = await setupTestRoom();

    // 1. Generate client ECDSA P-256 ephemeral keypair
    const keypair = await generateEcdsaKeypair();
    expect(keypair.publicKeyJwk.crv).toBe('P-256');
    expect(keypair.privateKey.extractable).toBe(false);

    // 2. Request short-lived single-use ticket with client public key
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionToken: rawGuestToken,
        clientPublicKey: keypair.publicKeyJwk
      })
    });

    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;
    expect(ticket).toMatch(/^[0-9a-f]{64}$/);

    const ticketHash = await hashToken(ticket);
    const storedTicket = storageData.get(`ticket:${ticketHash}`) as WsTicketRecord;
    expect(storedTicket).toBeDefined();
    expect(storedTicket.publicKeyJwk).toEqual(keypair.publicKeyJwk);
    expect(storedTicket.publicKeyFingerprint).toMatch(/^[0-9a-f]{64}$/);

    // 3. Initiate WebSocket Upgrade
    const wsUpgradeReq = new Request('https://do/internal/ws', {
      headers: {
        Upgrade: 'websocket',
        [WS_TICKET_HEADER]: ticket,
        'Sec-WebSocket-Protocol': 'txtli-chat'
      }
    });

    const upgradeRes = await room.fetch(wsUpgradeReq);
    expect(upgradeRes.status).toBe(101);
    expect(upgradeRes.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');

    // 4. Verify server emitted CHALLENGE frame
    expect(acceptedSockets.length).toBe(1);
    const serverWs = acceptedSockets[0].ws;
    expect(serverWs.sentFrames.length).toBe(1);
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;
    expect(challengeFrame.type).toBe('CHALLENGE');
    expect(challengeFrame.nonce).toBeDefined();
    expect(challengeFrame.attemptId).toBeDefined();
    expect(challengeFrame.expiresAt).toBeGreaterThan(Date.now());

    // Verify socket state is PENDING_PROOF
    const attachment = serverWs.deserializeAttachment() as WebSocketAttachment;
    expect(attachment.state).toBe('PENDING_PROOF');
    expect(attachment.attemptId).toBe(challengeFrame.attemptId);

    // 5. Client signs canonical CLP-POP-v1 payload and sends PROOF frame
    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challengeFrame.attemptId,
      challengeNonce: challengeFrame.nonce,
      expiresAt: challengeFrame.expiresAt
    });

    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);
    const proofMessage = JSON.stringify({
      type: 'PROOF',
      signature
    });

    await room.webSocketMessage(serverWs, proofMessage);

    // 6. Verify server promoted socket to AUTHENTICATED
    expect(serverWs.sentFrames.length).toBe(3);
    const authFrame = JSON.parse(serverWs.sentFrames[1]) as AuthenticatedFrame;
    expect(authFrame.type).toBe('AUTHENTICATED');
    expect(authFrame.participantId).toBe(guestParticipant.id);
    expect(authFrame.role).toBe('GUEST');

    const joinedFrame = JSON.parse(serverWs.sentFrames[2]);
    expect(joinedFrame.type).toBe('PARTICIPANT_JOINED');
    expect(joinedFrame.participantId).toBe(guestParticipant.id);

    const updatedAttachment = serverWs.deserializeAttachment() as WebSocketAttachment;
    expect(updatedAttachment.state).toBe('AUTHENTICATED');

    // 7. Verify atomic consumption: ticket and pending_attempt deleted from storage
    expect(storageData.get(`ticket:${ticketHash}`)).toBeUndefined();
    expect(storageData.get(`active_ticket:${guestParticipant.id}`)).toBeUndefined();
    expect(storageData.get(`pending_attempt:${ticketHash}`)).toBeUndefined();
  });

  // --- Suite 2: Broadcast Quarantine & Zero Information Leakage ---

  it('2. Broadcast Quarantine: Socket in PENDING_PROOF receives zero room broadcasts', async () => {
    const { room, rawGuestToken } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pendingWs = room.pendingSockets.values().next().value.ws as MockServerWebSocket;
    expect(pendingWs.sentFrames.length).toBe(1); // CHALLENGE frame only

    // Broadcast messages to the room
    room.broadcast({
      type: 'MESSAGE',
      id: 'msg-1',
      seq: 1,
      senderId: 'creator-30i',
      displayName: 'Creator',
      encryptedPayload: 'ciphertext',
      nonce: 'nonce12345678',
      keyEpoch: 1,
      createdAt: new Date().toISOString()
    });

    room.broadcast({
      type: 'PARTICIPANT_JOINED',
      participantId: 'other-p',
      displayName: 'Other',
      role: 'GUEST',
      activeCount: 2
    });

    // Verify pending socket received ZERO leaked messages
    expect(pendingWs.sentFrames.length).toBe(1);
    expect(JSON.parse(pendingWs.sentFrames[0]).type).toBe('CHALLENGE');
  });

  // --- Suite 3: Cryptographic Integrity & Signature Verification ---

  it('3. Invalid Signature: Malformed signature bytes close socket with code 4003', async () => {
    const { room, rawGuestToken } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;

    // Send malformed 64-byte signature
    const corruptSignature = btoa('x'.repeat(64));
    await room.webSocketMessage(serverWs, JSON.stringify({
      type: 'PROOF',
      signature: corruptSignature
    }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4003);
    expect(serverWs.closedReason).toBe('Invalid proof signature');
  });

  it('4. Wrong Private Key: Signature signed with a different keypair closes socket with code 4003', async () => {
    const { room, roomId, rawGuestToken, guestParticipant } = await setupTestRoom();
    const genuineKeypair = await generateEcdsaKeypair();
    const rogueKeypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: genuineKeypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Sign with rogue keypair
    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challengeFrame.attemptId,
      challengeNonce: challengeFrame.nonce,
      expiresAt: challengeFrame.expiresAt
    });
    const rogueSignature = await signPopPayload(rogueKeypair.privateKey, canonicalPayload);

    await room.webSocketMessage(serverWs, JSON.stringify({
      type: 'PROOF',
      signature: rogueSignature
    }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4003);
    expect(serverWs.closedReason).toBe('Invalid proof signature');
  });

  it('5. Delimiter Injection / Canonical Payload Tampering: Mismatched participantId rejects with 4003', async () => {
    const { room, roomId, rawGuestToken, guestParticipant } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Tamper with participantId in payload
    const tamperedPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: 'tampered-participant-id',
      role: guestParticipant.role,
      ticketHash,
      attemptId: challengeFrame.attemptId,
      challengeNonce: challengeFrame.nonce,
      expiresAt: challengeFrame.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, tamperedPayload);

    await room.webSocketMessage(serverWs, JSON.stringify({
      type: 'PROOF',
      signature
    }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4003);
  });

  it('6. Delimiter Injection / Canonical Payload Tampering: Mismatched roomId rejects with 4003', async () => {
    const { room, rawGuestToken, guestParticipant } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Tamper with roomId
    const tamperedPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId: 'tampered-room-id',
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challengeFrame.attemptId,
      challengeNonce: challengeFrame.nonce,
      expiresAt: challengeFrame.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, tamperedPayload);

    await room.webSocketMessage(serverWs, JSON.stringify({
      type: 'PROOF',
      signature
    }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4003);
  });

  it('7. Delimiter Injection / Canonical Payload Tampering: Mismatched attemptId rejects with 4003', async () => {
    const { room, roomId, rawGuestToken, guestParticipant } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Tamper with attemptId
    const tamperedPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: 'fake-attempt-id-1234',
      challengeNonce: challengeFrame.nonce,
      expiresAt: challengeFrame.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, tamperedPayload);

    await room.webSocketMessage(serverWs, JSON.stringify({
      type: 'PROOF',
      signature
    }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4003);
  });

  it('8. Delimiter Injection / Canonical Payload Tampering: Mismatched challengeNonce rejects with 4003', async () => {
    const { room, roomId, rawGuestToken, guestParticipant } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Tamper with challengeNonce
    const tamperedPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challengeFrame.attemptId,
      challengeNonce: 'altered-nonce-value-9999',
      expiresAt: challengeFrame.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, tamperedPayload);

    await room.webSocketMessage(serverWs, JSON.stringify({
      type: 'PROOF',
      signature
    }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4003);
  });

  // --- Suite 4: Timing, Timeouts & Replay Protection ---

  it('9. Challenge Timeout: Lack of PROOF within 1.5s triggers timeout closing socket with 4408 and clearing reservation', async () => {
    const { room, rawGuestToken, storageData } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;

    // Manually trigger challenge timeout callback
    await room.handleChallengeTimeout(serverWs, pending.attemptId, ticketHash);

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4408);
    expect(serverWs.closedReason).toBe('Challenge timeout');

    // Storage reservation must be cleared
    expect(storageData.get(`pending_attempt:${ticketHash}`)).toBeUndefined();
  });

  it('10. Expired Challenge Timestamp: PROOF submitted after challengeExpiresAt closes socket with 4408', async () => {
    const { room, roomId, rawGuestToken, guestParticipant } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Artificially age the challenge attachment past expiration
    const attachment = serverWs.deserializeAttachment() as WebSocketAttachment;
    attachment.challengeExpiresAt = Date.now() - 500;
    serverWs.serializeAttachment(attachment);

    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challengeFrame.attemptId,
      challengeNonce: challengeFrame.nonce,
      expiresAt: challengeFrame.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);

    await room.webSocketMessage(serverWs, JSON.stringify({
      type: 'PROOF',
      signature
    }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4408);
    expect(serverWs.closedReason).toBe('Challenge expired');
  });

  it('11. Replay of Past Proof Frame: Presenting stale signature on a new handshake fails verification (code 4003)', async () => {
    const { room, roomId, rawGuestToken, guestParticipant } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    // First Handshake
    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending1 = room.pendingSockets.values().next().value;
    const challengeFrame1 = JSON.parse(pending1.ws.sentFrames[0]) as ChallengeFrame;

    // Create signature for attempt 1
    const payload1 = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challengeFrame1.attemptId,
      challengeNonce: challengeFrame1.nonce,
      expiresAt: challengeFrame1.expiresAt
    });
    const capturedSignature1 = await signPopPayload(keypair.privateKey, payload1);

    // Timeout or abort attempt 1
    await room.handleChallengeTimeout(pending1.ws, pending1.attemptId, ticketHash);

    // Re-connect attempt 2 using the same ticket
    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending2 = room.pendingSockets.values().next().value;
    const serverWs2 = pending2.ws as MockServerWebSocket;

    // Attacker replays capturedSignature1 on attempt 2
    await room.webSocketMessage(serverWs2, JSON.stringify({
      type: 'PROOF',
      signature: capturedSignature1
    }));

    expect(serverWs2.isOpen).toBe(false);
    expect(serverWs2.closedCode).toBe(4003);
    expect(serverWs2.closedReason).toBe('Invalid proof signature');
  });

  it('12. Duplicate Proof Frame Handling: Duplicate message while VERIFYING is dropped gracefully without crash', async () => {
    const { room, roomId, rawGuestToken, guestParticipant } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challengeFrame.attemptId,
      challengeNonce: challengeFrame.nonce,
      expiresAt: challengeFrame.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);
    const proofMessage = JSON.stringify({ type: 'PROOF', signature });

    // Simulate duplicate frame while VERIFYING
    const attachment = serverWs.deserializeAttachment() as WebSocketAttachment;
    attachment.state = 'VERIFYING';
    serverWs.serializeAttachment(attachment);

    // Should return immediately without modifying or throwing
    await room.webSocketMessage(serverWs, proofMessage);
    expect(serverWs.sentFrames.length).toBe(1); // Still only the challenge frame
  });

  // --- Suite 5: Protocol Conformance During Challenge Window ---

  it('13. Unexpected Frame Type: Sending SEND_MESSAGE during PENDING_PROOF terminates socket with 4003', async () => {
    const { room, rawGuestToken } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;

    await room.webSocketMessage(serverWs, JSON.stringify({
      type: 'SEND_MESSAGE',
      encryptedPayload: 'payload',
      nonce: 'nonce',
      keyEpoch: 1
    }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4003);
    expect(serverWs.closedReason).toBe('Expected PROOF frame');
  });

  it('14. Malformed JSON Frame: Non-JSON frame during PENDING_PROOF terminates socket with 4003', async () => {
    const { room, rawGuestToken } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;

    await room.webSocketMessage(serverWs, 'not valid json garbage text');

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4003);
    expect(serverWs.closedReason).toBe('Malformed JSON frame');
  });

  // --- Suite 6: Concurrency, Non-Preemption & Bounded Reservation ---

  it('15. Concurrent Admission Rejection (HTTP 429): Second handshake attempt while attempt is pending is rejected non-preemptively', async () => {
    const { room, rawGuestToken } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;

    // Handshake 1 (Legitimate client or early arrival)
    const res1 = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    expect(res1.status).toBe(101);

    // Handshake 2 (Adversary or concurrent race) presenting the SAME ticket
    const res2 = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    expect(res2.status).toBe(429);
    const text2 = await res2.text();
    expect(text2).toContain('Connection attempt in progress for this ticket');

    // Handshake 1 is NOT preempted or closed
    const pending = room.pendingSockets.values().next().value;
    expect(pending.ws.isOpen).toBe(true);
  });

  it('16. Reservation TTL Expiration: Subsequent handshake accepted after 2.0s bounded reservation TTL expires', async () => {
    const { room, rawGuestToken, storageData } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    // Handshake 1
    const res1 = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    expect(res1.status).toBe(101);

    // Artificially age the storage reservation past WS_RESERVATION_TTL_MS (2.0s)
    const reservation = storageData.get(`pending_attempt:${ticketHash}`) as PendingAttemptRecord;
    reservation.expiresAt = Date.now() - 100;
    storageData.set(`pending_attempt:${ticketHash}`, reservation);

    // Handshake 2 with the same valid ticket
    const res2 = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    expect(res2.status).toBe(101);
  });

  // --- Suite 7: Session Token Recovery & Invalidation ---

  it('17. Authoritative Recovery (Commit-Then-Terminate, Code 4010): Re-issuing ticket via sessionToken closes pending socket with 4010', async () => {
    const { room, rawGuestToken, storageData } = await setupTestRoom();
    const keypair1 = await generateEcdsaKeypair();
    const keypair2 = await generateEcdsaKeypair();

    // 1. Issue Ticket 1 and open WebSocket
    const ticketRes1 = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair1.publicKeyJwk })
    }));
    const { ticket: ticket1 } = await ticketRes1.json() as any;
    const ticket1Hash = await hashToken(ticket1);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket1 }
    }));

    const pending1 = room.pendingSockets.get(room.pendingSockets.keys().next().value);
    const serverWs1 = pending1.ws as MockServerWebSocket;
    expect(serverWs1.isOpen).toBe(true);

    // 2. Legitimate user requests a fresh Ticket 2 via authentic sessionToken
    const ticketRes2 = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair2.publicKeyJwk })
    }));
    expect(ticketRes2.status).toBe(200);
    const { ticket: ticket2 } = await ticketRes2.json() as any;

    // 3. Verify server immediately terminated pending socket 1 with code 4010
    expect(serverWs1.isOpen).toBe(false);
    expect(serverWs1.closedCode).toBe(4010);
    expect(serverWs1.closedReason).toBe('Superseded by New Ticket');

    // Storage of Ticket 1 must be wiped
    expect(storageData.get(`ticket:${ticket1Hash}`)).toBeUndefined();
    expect(storageData.get(`pending_attempt:${ticket1Hash}`)).toBeUndefined();

    // 4. Ticket 2 can now upgrade cleanly
    const res2 = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket2 }
    }));
    expect(res2.status).toBe(101);
  });

  it('18. Post-Replacement Proof Rejection: Proof submitted on superseded ticket is rejected with code 4010', async () => {
    const { room, roomId, rawGuestToken, guestParticipant, storageData } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes1 = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket: ticket1 } = await ticketRes1.json() as any;
    const ticket1Hash = await hashToken(ticket1);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket1 }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Replace ticket in storage via new issuance (or manual active pointer overwrite)
    const newTicketHash = await hashToken('new-dummy-ticket');
    storageData.set(`active_ticket:${guestParticipant.id}`, newTicketHash);

    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash: ticket1Hash,
      attemptId: challengeFrame.attemptId,
      challengeNonce: challengeFrame.nonce,
      expiresAt: challengeFrame.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);

    // Reopen socket for message test if closed
    serverWs.isOpen = true;
    await room.webSocketMessage(serverWs, JSON.stringify({
      type: 'PROOF',
      signature
    }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4010);
    expect(serverWs.closedReason).toBe('Ticket superseded by new ticket');
  });

  // --- Suite 8: Atomic Single-Use Consumption & Public Key Validation ---

  it('19. Single-Use Replay Prevention: Attempting to connect again with an already-consumed ticket returns HTTP 403', async () => {
    const { room, roomId, rawGuestToken, guestParticipant } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    // First Connection -> 101
    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challengeFrame = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Submit valid proof -> consumes ticket
    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challengeFrame.attemptId,
      challengeNonce: challengeFrame.nonce,
      expiresAt: challengeFrame.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);

    await room.webSocketMessage(serverWs, JSON.stringify({ type: 'PROOF', signature }));
    expect(serverWs.deserializeAttachment().state).toBe('AUTHENTICATED');

    // Attempt second upgrade with the exact same ticket
    const secondUpgrade = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    expect(secondUpgrade.status).toBe(403);
    const errText = await secondUpgrade.text();
    expect(errText).toContain('Invalid or already consumed ticket');
  });

  it('20. Public Key Validation & Fingerprint Calculation: Valid JWK succeeds; invalid JWK formats reject with HTTP 400', async () => {
    const { room, rawGuestToken } = await setupTestRoom();

    // 1. Invalid crv
    const badCrvReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionToken: rawGuestToken,
        clientPublicKey: { kty: 'EC', crv: 'P-384', x: 'abc', y: 'def' }
      })
    });
    const resBadCrv = await room.fetch(badCrvReq);
    expect(resBadCrv.status).toBe(400);
    expect(await resBadCrv.text()).toContain('Invalid clientPublicKey');

    // 2. Missing coordinate
    const badCoordReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionToken: rawGuestToken,
        clientPublicKey: { kty: 'EC', crv: 'P-256', x: 'abc' }
      })
    });
    const resBadCoord = await room.fetch(badCoordReq);
    expect(resBadCoord.status).toBe(400);

    // 3. Valid JWK fingerprint calculation
    const keypair = await generateEcdsaKeypair();
    const fingerprint = await computePublicKeyFingerprint(keypair.publicKeyJwk);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const validReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionToken: rawGuestToken,
        clientPublicKey: keypair.publicKeyJwk
      })
    });
    const validRes = await room.fetch(validReq);
    expect(validRes.status).toBe(200);
  });

});

describe('Stage 30I.1 — Reservation Lifecycle & Deadline Coordination', () => {
  let activeTimers: any[] = [];

  beforeEach(() => {
    (globalThis as any).WebSocketPair = MockWebSocketPair;
    (globalThis as any).Response = MockResponse;
  });

  afterEach(() => {
    globalThis.Response = OriginalResponse;
    for (const t of activeTimers) clearTimeout(t);
    activeTimers = [];
  });

  function createTransactionalStorage() {
    const data = new Map<string, any>();
    let txQueue = Promise.resolve();

    const listFn = vi.fn(async (opts?: { prefix?: string }) => {
      const result = new Map<string, any>();
      const prefix = opts?.prefix || '';
      for (const [k, v] of data.entries()) {
        if (k.startsWith(prefix)) {
          result.set(k, v);
        }
      }
      return result;
    });

    const transactionFn = vi.fn(async (cb: (tx: any) => Promise<any>) => {
      const currentTx = txQueue.then(async () => {
        const stagedPuts = new Map<string, any>();
        const stagedDeletes = new Set<string>();
        const txOps = {
          get: async (k: string) => {
            if (stagedDeletes.has(k)) return undefined;
            if (stagedPuts.has(k)) return stagedPuts.get(k);
            return data.get(k);
          },
          put: async (k: string, v: any) => {
            stagedDeletes.delete(k);
            stagedPuts.set(k, v);
          },
          delete: async (k: string) => {
            stagedPuts.delete(k);
            stagedDeletes.add(k);
          }
        };
        const result = await cb(txOps);
        for (const k of stagedDeletes) data.delete(k);
        for (const [k, v] of stagedPuts) data.set(k, v);
        return result;
      });
      txQueue = currentTx.then(() => {}, () => {});
      return currentTx;
    });

    const mockStorageOps = {
      get: vi.fn(async (key: string) => data.get(key)),
      put: vi.fn(async (key: string, val: any) => { data.set(key, val); }),
      delete: vi.fn(async (key: string) => { data.delete(key); }),
      deleteAll: vi.fn(async () => { data.clear(); }),
      list: listFn,
      deleteAlarm: vi.fn(async () => {}),
      setAlarm: vi.fn(async () => {}),
      transaction: transactionFn
    };

    return { data, storage: mockStorageOps };
  }

  async function setupTestRoom(options: { isExpired?: boolean; isEnded?: boolean } = {}) {
    const { data: storageData, storage: mockStorageOps } = createTransactionalStorage();
    const acceptedSockets: Array<{ ws: MockServerWebSocket; tags: string[] }> = [];

    const mockCtx: any = {
      storage: mockStorageOps,
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => fn()),
      acceptWebSocket: vi.fn((server: MockServerWebSocket, tags: string[]) => {
        acceptedSockets.push({ ws: server, tags });
      }),
      getWebSockets: vi.fn((tagFilter?: string) => {
        if (!tagFilter) return acceptedSockets.map(s => s.ws);
        return acceptedSockets.filter(s => s.tags.includes(tagFilter)).map(s => s.ws);
      }),
      getTags: vi.fn((ws: MockServerWebSocket) => {
        const found = acceptedSockets.find(s => s.ws === ws);
        return found ? found.tags : [];
      })
    };

    const roomId = 'room-stage-30i1-lifecycle';
    const rawCreatorToken = generateRandomToken(32);
    const creatorTokenHash = await hashToken(rawCreatorToken);

    const rawGuestToken = generateRandomToken(32);
    const guestTokenHash = await hashToken(rawGuestToken);

    const room: any = new PrivateChatRoom(mockCtx, {} as any);

    const now = Date.now();
    const meta: PrivateRoomMeta = {
      roomId,
      creatorTokenHash,
      creatorRecoveryHash: 'mock-recovery-30i1',
      passwordVerifierHash: 'mock-pw-30i1',
      passwordSalt: 'mock-salt-30i1',
      clientSaltWrap: 'mock-wrap-30i1',
      joinMode: 'DIRECT',
      maxCapacity: 5,
      expiresAt: options.isExpired ? now - 10000 : now + 600000,
      createdAt: options.isExpired ? now - 20000 : now,
      status: options.isEnded ? 'ENDED' : (options.isExpired ? 'EXPIRED' : 'ACTIVE'),
      keyEpoch: 1
    };

    const creatorParticipant: ParticipantRecord = {
      id: 'creator-30i1',
      roomId,
      displayName: 'CreatorHost30I1',
      role: 'CREATOR',
      sessionTokenHash: creatorTokenHash,
      joinedAt: now,
      status: 'ACTIVE'
    };

    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meta, creatorParticipant })
    });
    await room.fetch(initReq);

    const guestParticipant: ParticipantRecord = {
      id: 'guest-30i1',
      roomId,
      displayName: 'GuestUser30I1',
      role: 'GUEST',
      sessionTokenHash: guestTokenHash,
      joinedAt: now,
      status: 'ACTIVE'
    };
    room.participants.set(guestParticipant.id, guestParticipant);
    await mockCtx.storage.put(`participant:${guestParticipant.id}`, guestParticipant);

    return {
      room,
      roomId,
      rawCreatorToken,
      rawGuestToken,
      creatorParticipant,
      guestParticipant,
      storageData,
      mockStorageOps,
      mockCtx,
      acceptedSockets
    };
  }

  it('1. WebSocket upgrade delayed close to the reservation deadline clamps challenge window to remaining time and authenticates', async () => {
    const { room, roomId, rawGuestToken, guestParticipant, storageData, mockStorageOps } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    const t0 = 1700000000000;
    let currentTime = t0;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);

    // Simulate 1700ms delay occurring right after Transaction 2 commits
    const origTx = mockStorageOps.transaction;
    mockStorageOps.transaction = vi.fn(async (cb: any) => {
      const res = await origTx(cb);
      currentTime = t0 + 1700;
      return res;
    });

    const upgradeRes = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    expect(upgradeRes.status).toBe(101);

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challenge = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Challenge expiry must be clamped to the overall attempt deadline (t0 + 2000), giving exactly 300ms window
    expect(challenge.expiresAt).toBe(t0 + 2000);

    // Client signs and submits PROOF within the 300ms window (at t0 + 1800ms)
    currentTime = t0 + 1800;
    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challenge.attemptId,
      challengeNonce: challenge.nonce,
      expiresAt: challenge.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);

    await room.webSocketMessage(serverWs, JSON.stringify({ type: 'PROOF', signature }));

    // Successfully promoted to AUTHENTICATED
    const attachment = serverWs.deserializeAttachment() as WebSocketAttachment;
    expect(attachment.state).toBe('AUTHENTICATED');
    expect(storageData.get(`ticket:${ticketHash}`)).toBeUndefined();

    dateSpy.mockRestore();
  });

  it('2. Upgrade delayed beyond the attempt deadline fails admission with HTTP 408 and clears reservation', async () => {
    const { room, rawGuestToken, storageData, mockStorageOps } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    const t0 = 1700000000000;
    let currentTime = t0;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);

    // Simulate 2100ms delay occurring right after Transaction 2 commits
    const origTx = mockStorageOps.transaction;
    mockStorageOps.transaction = vi.fn(async (cb: any) => {
      const res = await origTx(cb);
      currentTime = t0 + 2100;
      return res;
    });

    const upgradeRes = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    // Must reject with HTTP 408
    expect(upgradeRes.status).toBe(408);
    expect(await upgradeRes.text()).toContain('Upgrade delayed beyond attempt deadline');

    // Storage reservation must be cleaned up
    expect(storageData.get(`pending_attempt:${ticketHash}`)).toBeUndefined();
    expect(room.pendingSockets.size).toBe(0);

    dateSpy.mockRestore();
  });

  it('3. Challenge deadline overlapping reservation expiry is clamped and rejects late proof (code 4408)', async () => {
    const { room, roomId, rawGuestToken, guestParticipant, mockStorageOps } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    const t0 = 1700000000000;
    let currentTime = t0;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);

    // Upgrade completes with 800ms elapsed
    const origTx = mockStorageOps.transaction;
    mockStorageOps.transaction = vi.fn(async (cb: any) => {
      const res = await origTx(cb);
      currentTime = t0 + 800;
      return res;
    });

    const upgradeRes = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    expect(upgradeRes.status).toBe(101);

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challenge = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Challenge expiry cannot extend to t0 + 800 + 1500 = t0 + 2300; it must be clamped to t0 + 2000
    expect(challenge.expiresAt).toBe(t0 + 2000);

    // Client signs valid payload
    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challenge.attemptId,
      challengeNonce: challenge.nonce,
      expiresAt: challenge.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);

    // Proof submitted at t0 + 2050ms (after attempt deadline)
    currentTime = t0 + 2050;
    await room.webSocketMessage(serverWs, JSON.stringify({ type: 'PROOF', signature }));

    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4408);
    expect(serverWs.closedReason).toBe('Challenge expired');

    dateSpy.mockRestore();
  });

  it('4. Old socket still open after durable attempt invalidation cannot authenticate in Transaction 3', async () => {
    const { room, roomId, rawGuestToken, guestParticipant, storageData } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    const t0 = 1700000000000;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    // Handshake 1 connects
    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    const pending1 = room.pendingSockets.values().next().value;
    const serverWs1 = pending1.ws as MockServerWebSocket;
    const challenge1 = JSON.parse(serverWs1.sentFrames[0]) as ChallengeFrame;

    // Advance time past Attempt 1 deadline (t0 + 2500ms)
    dateSpy.mockReturnValue(t0 + 2500);

    // Handshake 2 connects, replacing Attempt 1 in storage with attemptId2
    const res2 = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    expect(res2.status).toBe(101);

    // Verify Attempt 1 was invalidated in storage
    const currentAttempt = storageData.get(`pending_attempt:${ticketHash}`) as PendingAttemptRecord;
    expect(currentAttempt.attemptId).not.toBe(challenge1.attemptId);

    // Reopen old socket to simulate persistent TCP connection attempting late proof
    serverWs1.isOpen = true;
    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challenge1.attemptId,
      challengeNonce: challenge1.nonce,
      expiresAt: challenge1.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);

    await room.webSocketMessage(serverWs1, JSON.stringify({ type: 'PROOF', signature }));

    // Must be rejected in Transaction 3 (code 4003 or 4408), cannot authenticate
    expect(serverWs1.isOpen).toBe(false);
    expect([4003, 4408]).toContain(serverWs1.closedCode);

    dateSpy.mockRestore();
  });

  it('5. New attempt arriving during old-attempt cleanup is preserved: stale cleanup cannot delete newer attempt', async () => {
    const { room, rawGuestToken, storageData } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    const t0 = 1700000000000;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    // Handshake 1 connects
    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    const pending1 = room.pendingSockets.values().next().value;
    const attemptId1 = pending1.attemptId;

    // Advance time past Attempt 1 deadline
    dateSpy.mockReturnValue(t0 + 2500);

    // Handshake 2 connects and establishes Attempt 2
    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    const attemptRecord2 = storageData.get(`pending_attempt:${ticketHash}`) as PendingAttemptRecord;
    const attemptId2 = attemptRecord2.attemptId;
    expect(attemptId2).not.toBe(attemptId1);

    // Simulate stale cleanup invocation for Attempt 1
    await room.handleChallengeTimeout(pending1.ws, attemptId1, ticketHash);

    // Verify Attempt 2 reservation is STILL present in storage
    const storedAttempt = storageData.get(`pending_attempt:${ticketHash}`) as PendingAttemptRecord;
    expect(storedAttempt).toBeDefined();
    expect(storedAttempt.attemptId).toBe(attemptId2);

    dateSpy.mockRestore();
  });

  it('6. Stale timeout trying to clear a newer attempt is rejected by attemptId ownership check', async () => {
    const { room, rawGuestToken, storageData } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    // Attempt 1 created
    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    const pending1 = room.pendingSockets.values().next().value;
    // Keep the old socket locally pending while durable storage belongs to its successor.
    const attemptKey = `pending_attempt:${ticketHash}`;
    const successor = { ...storageData.get(attemptKey), attemptId: crypto.randomUUID() };
    storageData.set(attemptKey, successor);
    await room.handleChallengeTimeout(pending1.ws, pending1.attemptId, ticketHash);
    expect(pending1.ws.closedCode).toBe(4408);

    // The timeout completed its storage transaction before this assertion.
    const currentAttempt = storageData.get(`pending_attempt:${ticketHash}`) as PendingAttemptRecord;
    expect(currentAttempt).toBeDefined();
    expect(currentAttempt).toEqual(successor);
  });

  it('7. Proof submitted after overall attempt deadline fails closed in Transaction 3 with code 4408', async () => {
    const { room, roomId, rawGuestToken, guestParticipant, storageData } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    const t0 = 1700000000000;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challenge = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challenge.attemptId,
      challengeNonce: challenge.nonce,
      expiresAt: challenge.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);

    // Artificially simulate an expired durable attempt in storage (expiresAt = t0 + 1000)
    // while the client in-memory challenge is still unexpired (challenge.expiresAt = t0 + 1500)
    const attemptRecord = storageData.get(`pending_attempt:${ticketHash}`) as PendingAttemptRecord;
    attemptRecord.expiresAt = t0 + 1000;
    storageData.set(`pending_attempt:${ticketHash}`, attemptRecord);

    const attachment = serverWs.deserializeAttachment() as WebSocketAttachment;
    attachment.attemptExpiresAt = challenge.expiresAt;
    serverWs.serializeAttachment(attachment);

    // Message arrives at t0 + 1200ms: in-memory check passes (1200 < 1500), signature valid,
    // but Transaction 3 observes durable currentAttempt.expiresAt (t0 + 1000) has expired
    dateSpy.mockReturnValue(t0 + 1200);

    await room.webSocketMessage(serverWs, JSON.stringify({ type: 'PROOF', signature }));

    // Must be closed with 4408 (Attempt deadline expired)
    expect(serverWs.isOpen).toBe(false);
    expect(serverWs.closedCode).toBe(4408);
    expect(serverWs.closedReason).toBe('Attempt deadline expired');

    // Expired attempt deleted from storage, ticket preserved (not consumed)
    expect(storageData.get(`pending_attempt:${ticketHash}`)).toBeUndefined();
    expect(storageData.get(`ticket:${ticketHash}`)).toBeDefined();

    dateSpy.mockRestore();
  });

  it('8. Durable Object restart during pending attempt: Storage reservation protects attempt across restart', async () => {
    const { room, rawGuestToken } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;

    const t0 = 1700000000000;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    // Handshake 1 reserves slot
    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    // Simulate DO isolate crash/restart: volatile pendingSockets map is cleared
    room.pendingSockets.clear();

    // Connection attempt while still within 2.0s deadline (at t0 + 500ms)
    dateSpy.mockReturnValue(t0 + 500);
    const earlyRes = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    // Must be rejected with 429 because durable storage reservation is active
    expect(earlyRes.status).toBe(429);

    // Connection attempt after 2.0s deadline has passed (at t0 + 2100ms)
    dateSpy.mockReturnValue(t0 + 2100);
    const lateRes = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    // Expired reservation is replaced; upgrade succeeds (101)
    expect(lateRes.status).toBe(101);

    dateSpy.mockRestore();
  });

  it('9. WebSocket close failure during cleanup is safely caught and does not crash DO or abort storage cleanup', async () => {
    const { room, rawGuestToken, storageData } = await setupTestRoom();
    const keypair = await generateEcdsaKeypair();

    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;

    // Simulate close failure (e.g. underlying network reset / socket thrown error)
    serverWs.close = () => {
      throw new Error('Socket transport write reset error');
    };

    // Trigger cleanup - must NOT throw
    expect(() => {
      room.closePendingSocket(serverWs, pending.attemptId, ticketHash, 4408, 'Test failure');
    }).not.toThrow();

    // Storage cleanup must still be scheduled/executed
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(storageData.get(`pending_attempt:${ticketHash}`)).toBeUndefined();
  });

  it('10. Successful authentication within the permitted deadline (actual real-time wall-clock test)', async () => {
    const { room, roomId, rawGuestToken, guestParticipant, storageData } = await setupTestRoom();

    const startMs = Date.now();
    const keypair = await generateEcdsaKeypair();

    // 1. Issue ticket
    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken, clientPublicKey: keypair.publicKeyJwk })
    }));
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    // 2. Real-time WebSocket upgrade
    const wsRes = await room.fetch(new Request('https://do/internal/ws', {
      headers: { Upgrade: 'websocket', [WS_TICKET_HEADER]: ticket }
    }));
    expect(wsRes.status).toBe(101);

    const pending = room.pendingSockets.values().next().value;
    const serverWs = pending.ws as MockServerWebSocket;
    const challenge = JSON.parse(serverWs.sentFrames[0]) as ChallengeFrame;

    // Verify challenge expiresAt is in the future
    expect(challenge.expiresAt).toBeGreaterThan(Date.now());

    // 3. Real cryptographic signing and submission
    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId,
      participantId: guestParticipant.id,
      role: guestParticipant.role,
      ticketHash,
      attemptId: challenge.attemptId,
      challengeNonce: challenge.nonce,
      expiresAt: challenge.expiresAt
    });
    const signature = await signPopPayload(keypair.privateKey, canonicalPayload);

    await room.webSocketMessage(serverWs, JSON.stringify({ type: 'PROOF', signature }));

    const elapsedMs = Date.now() - startMs;
    // Entire handshake and cryptographic validation completed in realistic wall-clock time (< 500ms)
    expect(elapsedMs).toBeLessThan(500);

    // Verify authenticated state and atomic single-use consumption
    expect(serverWs.deserializeAttachment().state).toBe('AUTHENTICATED');
    expect(storageData.get(`ticket:${ticketHash}`)).toBeUndefined();
    expect(storageData.get(`pending_attempt:${ticketHash}`)).toBeUndefined();
  });

});
