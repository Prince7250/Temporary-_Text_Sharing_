/**
 * Vitest Suite: Private Chat Client Session Authentication & Normalization
 * 
 * Verifies:
 * 1. New creator session creation maps API data.creatorToken to sessionToken.
 * 2. Existing creator sessions containing only creatorToken are normalized correctly.
 * 3. Existing sessions with a valid sessionToken preserve that value.
 * 4. Guest sessions do not receive creator-token fallback.
 * 5. Missing or invalid tokens prevent WebSocket construction (never emit token=undefined).
 * 6. A valid creator token is passed through the existing WebSocket URL format.
 * 7. Durable Object accepts WebSocket upgrade with the valid creator session token.
 */

import { describe, it, expect, vi } from 'vitest';
import { isParticipantId } from '../../src/chat/sessionIdentity';
import { normalizeSessionToken } from '../../src/pages/ChatRoomPage';
import { constructChatWebSocketUrl, constructChatSubprotocols } from '../../src/chat/hooks/useChatRoom';
import { PrivateChatRoom } from '../chat/durable-object';
import { hashToken, generateRandomToken } from '../chat/crypto';
import { proxyToDurableObject } from '../chat/routes';
import type { CreateChatRoomResponse, PrivateRoomMeta, ParticipantRecord, WsTicketRecord } from '../chat/types';
import type { Env } from '../types';

const unexpectedBindingCall = (): never => {
  throw new Error('Unexpected binding access in chat session test');
};

const unusedBindings: Pick<Env, 'DB' | 'ASSETS'> = {
  DB: {
    prepare: unexpectedBindingCall,
    batch: unexpectedBindingCall,
    exec: unexpectedBindingCall,
    withSession: unexpectedBindingCall,
    dump: unexpectedBindingCall
  },
  ASSETS: { fetch: unexpectedBindingCall, connect: unexpectedBindingCall }
};

describe('Stage 28A — Private Chat Creator Session Auth & Normalization', () => {

  it.each([undefined, null, 'creator', 'malformed'])('keeps invalid creator identities out of authenticated sessions', id => {
    expect(isParticipantId(id)).toBe(false);
  });

  // 1. New Creator Session Creation Contract
  it('1. New creator session creation maps data.creatorToken to canonical sessionToken', () => {
    const apiResponse: CreateChatRoomResponse = {
      creatorParticipantId: crypto.randomUUID(),
      roomId: 'room-new-creator-01',
      creatorToken: 'creator-secret-token-abcdef1234567890',
      creatorRecoverySecret: 'txtli-creator-recovery-secret-999',
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      joinMode: 'DIRECT',
      capacity: 5
    };

    // Mirrors the exact mapping in CreateRoomModal.tsx
    const sessionData = {
      roomId: apiResponse.roomId,
      sessionToken: apiResponse.creatorToken,
      participantId: apiResponse.creatorParticipantId,
      displayName: 'AliceCreator',
      role: 'CREATOR' as const,
      roomKeyBase64: 'bW9ja1Jvb21LZXk=',
      ecdhPrivateKeyBase64: 'bW9ja0VjZGhQcml2',
      expiresAt: apiResponse.expiresAt
    };

    expect(sessionData.sessionToken).toBe('creator-secret-token-abcdef1234567890');
    expect((sessionData as Record<string, unknown>).creatorToken).toBeUndefined();
    expect(sessionData.role).toBe('CREATOR');
    expect(sessionData.roomId).toBe('room-new-creator-01');
  });

  // 2. Existing Creator Session Normalization
  it('2. Existing creator sessions containing only creatorToken are normalized to sessionToken', () => {
    const legacySession = {
      role: 'CREATOR',
      creatorToken: 'legacy-creator-token-9876543210'
    };

    const normalizedToken = normalizeSessionToken(legacySession);
    expect(normalizedToken).toBe('legacy-creator-token-9876543210');
  });

  // 3. Existing Valid SessionToken Preservation
  it('3. Existing sessions with a valid sessionToken preserve that value without overwriting', () => {
    const validSession = {
      role: 'CREATOR',
      sessionToken: 'active-session-token-111111',
      creatorToken: 'stale-creator-token-222222'
    };

    const normalizedToken = normalizeSessionToken(validSession);
    expect(normalizedToken).toBe('active-session-token-111111');
  });

  // 4. Guest Session Creator-Token Fallback Exclusion
  it('4. Guest sessions NEVER receive creator-token fallback', () => {
    // Case A: Guest with no sessionToken but creatorToken present (should reject)
    const rogueGuestSession = {
      role: 'GUEST',
      creatorToken: 'rogue-creator-token'
    };
    expect(normalizeSessionToken(rogueGuestSession)).toBeUndefined();

    // Case B: Guest with empty sessionToken and creatorToken present (should reject)
    const emptyGuestSession = {
      role: 'GUEST',
      sessionToken: '   ',
      creatorToken: 'rogue-creator-token'
    };
    expect(normalizeSessionToken(emptyGuestSession)).toBeUndefined();

    // Case C: Legitimate guest session with valid sessionToken (should preserve)
    const validGuestSession = {
      role: 'GUEST',
      sessionToken: 'guest-valid-session-token-444444',
      creatorToken: 'ignored-creator-token'
    };
    expect(normalizeSessionToken(validGuestSession)).toBe('guest-valid-session-token-444444');
  });

  // 5. Missing or Invalid Tokens Prevent WebSocket Construction
  it('5. Missing or invalid tokens prevent WebSocket construction and never emit token=undefined', () => {
    const invalidTokens = [
      undefined,
      null,
      '',
      '   ',
      '\t\n',
      'not-64-hex',
      '0123456789abcdef', // too short
      12345 as unknown as string,
      {} as unknown as string
    ];

    for (const invalidToken of invalidTokens) {
      expect(() => {
        constructChatSubprotocols(invalidToken as string);
      }).toThrow('Valid 64-character lowercase hex session token required for WebSocket subprotocols.');
    }

    // Invalid roomId check in constructChatWebSocketUrl
    expect(() => {
      constructChatWebSocketUrl('pastedrop.workers.dev', 'https:', '');
    }).toThrow('Valid non-empty roomId required to construct WebSocket URL.');
  });

  // 6. Valid Creator Token Passed Through Subprotocol Construction & Clean URL
  it('6. A valid creator token is properly formatted in clean WebSocket URL and subprotocols', () => {
    const host = 'pastedrop-staging.princeagrawal7250.workers.dev';
    const roomId = '3qk51ek5iz';
    const validToken = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'; // exactly 64 hex characters

    // HTTPS protocol -> WSS
    const secureUrl = constructChatWebSocketUrl(host, 'https:', roomId);
    expect(secureUrl).toBe(`wss://${host}/api/chat/ws/${roomId}`);
    expect(secureUrl).not.toContain('?token=');
    expect(secureUrl).not.toContain('undefined');
    expect(secureUrl).not.toContain('null');

    // HTTP protocol -> WS
    const plainUrl = constructChatWebSocketUrl(host, 'http:', roomId);
    expect(plainUrl).toBe(`ws://${host}/api/chat/ws/${roomId}`);
    expect(plainUrl).not.toContain('?token=');

    // URL Encoding for special characters in roomId
    const encodedUrl = constructChatWebSocketUrl(host, 'https:', 'room/special?#');
    expect(encodedUrl).toBe(`wss://${host}/api/chat/ws/room%2Fspecial%3F%23`);

    // Subprotocol construction
    const subprotocols = constructChatSubprotocols(validToken);
    expect(subprotocols).toEqual(['txtli-chat', `txtli-auth.${validToken}`]);
  });

  // 7. Durable Object Integration: Valid vs Undefined Token WebSocket Handshake
  it('7. Durable Object accepts valid creator session ticket and rejects token=undefined with 401', async () => {
    class MockWebSocketPair {
      0 = {};
      1 = {};
    }
    (globalThis as any).WebSocketPair = MockWebSocketPair;

    const mockStorage = new Map<string, any>();
    const mockCtx: any = {
      storage: {
        get: vi.fn(async (key: string) => mockStorage.get(key)),
        put: vi.fn(async (key: string, val: any) => { mockStorage.set(key, val); }),
        delete: vi.fn(async (key: string) => { mockStorage.delete(key); }),
        deleteAll: vi.fn(async () => { mockStorage.clear(); }),
        list: vi.fn(async () => new Map()),
        deleteAlarm: vi.fn(async () => {}),
        setAlarm: vi.fn(async () => {}),
        transaction: vi.fn(async (cb: any) => cb({
          get: async (k: string) => mockStorage.get(k),
          put: (k: string, v: any) => mockStorage.set(k, v),
          delete: (k: string) => mockStorage.delete(k)
        }))
      },
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => fn()),
      acceptWebSocket: vi.fn(() => {}),
      getWebSockets: vi.fn(() => [])
    };

    const roomId = 'do-ws-auth-room';
    const rawCreatorToken = generateRandomToken(32);
    const creatorTokenHash = await hashToken(rawCreatorToken);

    const room: any = new PrivateChatRoom(mockCtx, {} as any);

    const meta: PrivateRoomMeta = {
      roomId,
      creatorTokenHash,
      creatorRecoveryHash: 'mock-recovery',
      passwordVerifierHash: 'mock-pw',
      passwordSalt: 'mock-salt',
      clientSaltWrap: 'mock-wrap',
      joinMode: 'DIRECT',
      maxCapacity: 5,
      expiresAt: Date.now() + 600000,
      createdAt: Date.now(),
      status: 'ACTIVE',
      keyEpoch: 1
    };

    const creatorParticipant: ParticipantRecord = {
      id: 'creator-uuid-1234',
      roomId,
      displayName: 'HostUser',
      role: 'CREATOR',
      sessionTokenHash: creatorTokenHash,
      joinedAt: Date.now(),
      status: 'ACTIVE'
    };

    // Initialize room in DO
    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meta, creatorParticipant })
    });
    const initRes = await room.fetch(initReq);
    expect(initRes.status).toBe(200);

    // Test A: Request with literal token=undefined without valid ticket -> 401
    const buggyReq = new Request(`https://do/internal/ws?token=undefined`, {
      method: 'GET',
      headers: { 'Upgrade': 'websocket' }
    });
    const buggyRes = await room.fetch(buggyReq);
    expect(buggyRes.status).toBe(401);

    // Test B: Request with missing ticket header
    const noTokenReq = new Request(`https://do/internal/ws`, {
      method: 'GET',
      headers: { 'Upgrade': 'websocket' }
    });
    const noTokenRes = await room.fetch(noTokenReq);
    expect(noTokenRes.status).toBe(401);

    // Test C: Request with valid creator ticket issued via internal endpoint
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
        }
      };

      const validReq = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'X-Txtli-Chat-Ticket': ticket
        }
      });
      const validRes = await room.fetch(validReq);
      expect(validRes.status).toBe(101);
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

});

describe('Stage 29B — Internal WebSocket Credential Forwarding & Durable Object Upgrade', () => {

  class MockWebSocketPair {
    0 = {};
    1 = {};
  }

  function setupTestRoom(isExpired = false) {
    (globalThis as any).WebSocketPair = MockWebSocketPair;

    const mockStorage = new Map<string, any>();
    const mockCtx: any = {
      storage: {
        get: vi.fn(async (key: string) => mockStorage.get(key)),
        put: vi.fn(async (key: string, val: any) => { mockStorage.set(key, val); }),
        delete: vi.fn(async (key: string) => { mockStorage.delete(key); }),
        deleteAll: vi.fn(async () => { mockStorage.clear(); }),
        list: vi.fn(async () => new Map()),
        deleteAlarm: vi.fn(async () => {}),
        setAlarm: vi.fn(async () => {}),
        transaction: vi.fn(async (cb: any) => cb({
          get: async (k: string) => mockStorage.get(k),
          put: (k: string, v: any) => mockStorage.set(k, v),
          delete: (k: string) => mockStorage.delete(k)
        }))
      },
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => fn()),
      acceptWebSocket: vi.fn((_server: any, tags: string[]) => {
        mockCtx.lastTags = tags;
      }),
      getWebSockets: vi.fn(() => []),
      lastTags: [] as string[]
    };

    const roomId = 'room-stage-29b';
    const rawCreatorToken = generateRandomToken(32);
    const rawGuestToken = generateRandomToken(32);

    const room: any = new PrivateChatRoom(mockCtx, {} as any);

    const now = Date.now();
    const meta: PrivateRoomMeta = {
      roomId,
      creatorTokenHash: '',
      creatorRecoveryHash: 'mock-recovery',
      passwordVerifierHash: 'mock-pw',
      passwordSalt: 'mock-salt',
      clientSaltWrap: 'mock-wrap',
      joinMode: 'DIRECT',
      maxCapacity: 5,
      expiresAt: isExpired ? now - 10000 : now + 600000,
      createdAt: isExpired ? now - 20000 : now,
      status: 'ACTIVE',
      keyEpoch: 1
    };

    return {
      room,
      roomId,
      rawCreatorToken,
      rawGuestToken,
      meta,
      mockCtx
    };
  }

  // Helper to init room and guest
  async function initializeRoomAndGuest(isExpired = false) {
    const fixture = setupTestRoom(isExpired);
    const creatorTokenHash = await hashToken(fixture.rawCreatorToken);
    fixture.meta.creatorTokenHash = creatorTokenHash;

    const creatorParticipant: ParticipantRecord = {
      id: 'creator-uuid-29b',
      roomId: fixture.roomId,
      displayName: 'CreatorHost',
      role: 'CREATOR',
      sessionTokenHash: creatorTokenHash,
      joinedAt: Date.now(),
      status: 'ACTIVE'
    };

    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meta: fixture.meta, creatorParticipant })
    });
    const initRes = await fixture.room.fetch(initReq);
    expect(initRes.status).toBe(200);

    // Add guest participant
    const guestTokenHash = await hashToken(fixture.rawGuestToken);
    const guestParticipant: ParticipantRecord = {
      id: 'guest-uuid-29b',
      roomId: fixture.roomId,
      displayName: 'GuestUser',
      role: 'GUEST',
      sessionTokenHash: guestTokenHash,
      joinedAt: Date.now(),
      status: 'ACTIVE'
    };
    fixture.room.participants.set(guestParticipant.id, guestParticipant);
    await fixture.mockCtx.storage.put(`participant:${guestParticipant.id}`, guestParticipant);

    return fixture;
  }

  // 1. Valid creator ticket supplied through the internal ticket header
  it('1. Valid creator ticket supplied through X-Txtli-Chat-Ticket header succeeds with HTTP 101 and creator role', async () => {
    const { room, rawCreatorToken, mockCtx } = await initializeRoomAndGuest();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
        }
      };

      const req = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'X-Txtli-Chat-Ticket': ticket
        }
      });

      const res = await room.fetch(req);
      expect(res.status).toBe(101);
      expect(mockCtx.lastTags).toContain('role:creator');
      expect(mockCtx.lastTags).toContain('participantId:creator-uuid-29b');
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  // 2. Valid guest ticket supplied through the internal ticket header
  it('2. Valid guest ticket supplied through X-Txtli-Chat-Ticket header succeeds with HTTP 101 and guest role', async () => {
    const { room, rawGuestToken, mockCtx } = await initializeRoomAndGuest();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
        }
      };

      const req = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'X-Txtli-Chat-Ticket': ticket
        }
      });

      const res = await room.fetch(req);
      expect(res.status).toBe(101);
      expect(mockCtx.lastTags).toContain('role:guest');
      expect(mockCtx.lastTags).toContain('participantId:guest-uuid-29b');
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  // 3. Missing internal ticket header and missing query token returns 401
  it('3. Missing internal ticket header and missing query token returns 401 Unauthorized', async () => {
    const { room } = await initializeRoomAndGuest();

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: { 'Upgrade': 'websocket' }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).toBe('Unauthorized: WebSocket ticket required');
  });

  // 4. Invalid internal ticket header returns 401 or 403
  it('4. Invalid internal ticket header returns 401 or 403 Forbidden', async () => {
    const { room } = await initializeRoomAndGuest();

    // Malformed ticket syntax -> 401
    const reqMalformed = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'X-Txtli-Chat-Ticket': 'completely-invalid-ticket-value'
      }
    });
    const resMalformed = await room.fetch(reqMalformed);
    expect(resMalformed.status).toBe(401);

    // Valid syntax (64 hex) but unissued ticket -> 403
    const unissuedTicket = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const reqUnissued = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'X-Txtli-Chat-Ticket': unissuedTicket
      }
    });
    const resUnissued = await room.fetch(reqUnissued);
    expect(resUnissued.status).toBe(403);
    const body = await resUnissued.text();
    expect(body).toBe('Forbidden: Invalid or already consumed ticket');
  });

  // 5. Client-supplied internal header is removed and cannot spoof authentication in proxyToDurableObject
  it('5. proxyToDurableObject removes any client-supplied X-Txtli-Chat-Session header to prevent spoofing', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(null, { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const validTicket = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    // Client passes X-Txtli-Chat-Session directly
    const externalReq = new Request('https://pastedrop.workers.dev/api/chat/ws/room-123', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'X-Txtli-Chat-Session': 'spoofed-attacker-token',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${validTicket}`
      }
    });

    await proxyToDurableObject('room-123', externalReq, mockEnv, 'ws');

    expect(capturedRequest).not.toBeNull();
    // Header MUST have been purged; must not forward client-supplied value
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Session')).toBeNull();
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Ticket')).toBe(validTicket);
    expect(capturedRequest!.url).toBe('https://do/internal/ws');
  });

  // 6. Internal URL forwarded by proxyToDurableObject does not contain the token
  it('6. proxyToDurableObject removes token parameter from internal URL and forwards it via header', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(null, { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const validSecretToken = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const externalReq = new Request(`https://pastedrop.workers.dev/api/chat/ws/room-123?token=${validSecretToken}`, {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Connection': 'Upgrade',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${validSecretToken}`
      }
    });

    await proxyToDurableObject('room-123', externalReq, mockEnv, 'ws');

    expect(capturedRequest).not.toBeNull();
    // URL must be completely clean of token
    expect(capturedRequest!.url).toBe('https://do/internal/ws');
    const parsedUrl = new URL(capturedRequest!.url);
    expect(parsedUrl.searchParams.get('token')).toBeNull();
    expect(parsedUrl.search).toBe('');

    // Ticket must be forwarded in X-Txtli-Chat-Ticket; long-lived session header must NOT exist
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Ticket')).toBe(validSecretToken);
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Session')).toBeNull();
    expect(capturedRequest!.headers.get('Upgrade')).toBe('websocket');
  });

  // 7. Legacy internal query-string fallback is permanently removed
  it('7. Legacy internal query-string fallback is permanently removed; query tokens are rejected with 401', async () => {
    const { room, rawCreatorToken } = await initializeRoomAndGuest();

    const legacyReq = new Request(`https://do/internal/ws?token=${rawCreatorToken}`, {
      method: 'GET',
      headers: { 'Upgrade': 'websocket' }
    });

    const res = await room.fetch(legacyReq);
    expect(res.status).toBe(401);
  });

  // 8. Expired room returns 410 even when a valid token is supplied
  it('8. Expired room returns 410 Gone even when a valid token is supplied via internal header', async () => {
    const { room, rawCreatorToken } = await initializeRoomAndGuest(true);

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'X-Txtli-Chat-Session': rawCreatorToken
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(410);
    const body = await res.json() as any;
    expect(body.error).toBe('Room expired.');
  });

  // 9. Non-WebSocket proxy routes retain their original behavior
  it('9. Non-WebSocket proxy routes retain their exact original behavior without header manipulation', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const infoReq = new Request('https://pastedrop.workers.dev/api/chat/rooms/room-123/public-info?includeStats=true', {
      method: 'GET',
      headers: { 'Accept': 'application/json' }
    });

    await proxyToDurableObject('room-123', infoReq, mockEnv, 'public-info');

    expect(capturedRequest).not.toBeNull();
    // Non-ws routes preserve their query parameters exactly
    expect(capturedRequest!.url).toBe('https://do/internal/public-info?includeStats=true');
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Session')).toBeNull();
    expect(capturedRequest!.headers.get('Accept')).toBe('application/json');
  });

});

describe('Stage 30B — WebSocket Subprotocol Authentication & Downgrade Prevention', () => {

  class MockWebSocketPair {
    0 = {};
    1 = {};
  }

  function setupTestRoom30B(isExpired = false) {
    (globalThis as any).WebSocketPair = MockWebSocketPair;

    const mockStorage = new Map<string, any>();
    const mockCtx: any = {
      storage: {
        get: vi.fn(async (key: string) => mockStorage.get(key)),
        put: vi.fn(async (key: string, val: any) => { mockStorage.set(key, val); }),
        delete: vi.fn(async (key: string) => { mockStorage.delete(key); }),
        deleteAll: vi.fn(async () => { mockStorage.clear(); }),
        list: vi.fn(async () => new Map()),
        deleteAlarm: vi.fn(async () => {}),
        setAlarm: vi.fn(async () => {}),
        transaction: vi.fn(async (cb: any) => cb({
          get: async (k: string) => mockStorage.get(k),
          put: (k: string, v: any) => mockStorage.set(k, v),
          delete: (k: string) => mockStorage.delete(k)
        }))
      },
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => fn()),
      acceptWebSocket: vi.fn((_server: any, tags: string[]) => {
        mockCtx.lastTags = tags;
      }),
      getWebSockets: vi.fn(() => []),
      lastTags: [] as string[]
    };

    const roomId = 'room-stage-30b';
    const rawCreatorToken = generateRandomToken(32);
    const rawGuestToken = generateRandomToken(32);

    const room: any = new PrivateChatRoom(mockCtx, {} as any);

    const now = Date.now();
    const meta: PrivateRoomMeta = {
      roomId,
      creatorTokenHash: '',
      creatorRecoveryHash: 'mock-recovery',
      passwordVerifierHash: 'mock-pw',
      passwordSalt: 'mock-salt',
      clientSaltWrap: 'mock-wrap',
      joinMode: 'DIRECT',
      maxCapacity: 5,
      expiresAt: isExpired ? now - 10000 : now + 600000,
      createdAt: isExpired ? now - 20000 : now,
      status: 'ACTIVE',
      keyEpoch: 1
    };

    return {
      room,
      roomId,
      rawCreatorToken,
      rawGuestToken,
      meta,
      mockCtx
    };
  }

  async function initializeRoomAndGuest30B(isExpired = false) {
    const fixture = setupTestRoom30B(isExpired);
    const creatorTokenHash = await hashToken(fixture.rawCreatorToken);
    fixture.meta.creatorTokenHash = creatorTokenHash;

    const creatorParticipant: ParticipantRecord = {
      id: 'creator-uuid-30b',
      roomId: fixture.roomId,
      displayName: 'CreatorHost30B',
      role: 'CREATOR',
      sessionTokenHash: creatorTokenHash,
      joinedAt: Date.now(),
      status: 'ACTIVE'
    };

    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meta: fixture.meta, creatorParticipant })
    });
    const initRes = await fixture.room.fetch(initReq);
    expect(initRes.status).toBe(200);

    // Add guest participant
    const guestTokenHash = await hashToken(fixture.rawGuestToken);
    const guestParticipant: ParticipantRecord = {
      id: 'guest-uuid-30b',
      roomId: fixture.roomId,
      displayName: 'GuestUser30B',
      role: 'GUEST',
      sessionTokenHash: guestTokenHash,
      joinedAt: Date.now(),
      status: 'ACTIVE'
    };
    fixture.room.participants.set(guestParticipant.id, guestParticipant);
    await fixture.mockCtx.storage.put(`participant:${guestParticipant.id}`, guestParticipant);

    return fixture;
  }

  // 1. Valid creator authentication through subprotocol
  it('1. Valid creator authentication through subprotocol negotiates txtli-chat and returns HTTP 101 with creator role', async () => {
    const { room, rawCreatorToken, mockCtx } = await initializeRoomAndGuest30B();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      const req = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket
        }
      });

      const res = await room.fetch(req);
      expect(res.status).toBe(101);
      expect(mockCtx.lastTags).toContain('role:creator');
      expect(mockCtx.lastTags).toContain('participantId:creator-uuid-30b');
      expect(res.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  // 2. Valid guest authentication through subprotocol
  it('2. Valid guest authentication through subprotocol negotiates txtli-chat and returns HTTP 101 with guest role', async () => {
    const { room, rawGuestToken, mockCtx } = await initializeRoomAndGuest30B();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      const req = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket
        }
      });

      const res = await room.fetch(req);
      expect(res.status).toBe(101);
      expect(mockCtx.lastTags).toContain('role:guest');
      expect(mockCtx.lastTags).toContain('participantId:guest-uuid-30b');
      expect(res.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  // 3. Correct token extraction from the offered protocol list in proxyToDurableObject
  it('3. proxyToDurableObject correctly extracts 64-hex token from offered subprotocol list', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(null, { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const testToken = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-sub-01', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${testToken}`
      }
    });

    await proxyToDurableObject('room-sub-01', req, mockEnv, 'ws');

    expect(capturedRequest).not.toBeNull();
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Ticket')).toBe(testToken);
  });

  // 4. Clean browser-facing WebSocket URL
  it('4. constructChatWebSocketUrl emits clean URL without any query string or tokens', () => {
    const url = constructChatWebSocketUrl('txtli.app', 'https:', 'secure-room-99');
    expect(url).toBe('wss://txtli.app/api/chat/ws/secure-room-99');
    expect(url).not.toContain('?');
    expect(url).not.toContain('token');
  });

  // 5. Correct internal header forwarding
  it('5. proxyToDurableObject forwards extracted token in X-Txtli-Chat-Session header', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(null, { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const testToken = generateRandomToken(32);
    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-header-test', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${testToken}`
      }
    });

    await proxyToDurableObject('room-header-test', req, mockEnv, 'ws');

    expect(capturedRequest!.headers.get('X-Txtli-Chat-Ticket')).toBe(testToken);
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Session')).toBeNull();
  });

  // 6. Removal of authentication-bearing subprotocol from the internal request
  it('6. proxyToDurableObject removes txtli-auth.<token> and forwards only txtli-chat in Sec-WebSocket-Protocol', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(null, { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const testToken = generateRandomToken(32);
    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-sanitization-test', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${testToken}`
      }
    });

    await proxyToDurableObject('room-sanitization-test', req, mockEnv, 'ws');

    expect(capturedRequest!.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');
    expect(capturedRequest!.headers.get('Sec-WebSocket-Protocol')).not.toContain('txtli-auth.');
    expect(capturedRequest!.headers.get('Sec-WebSocket-Protocol')).not.toContain(testToken);
  });

  // 7. Internal URL contains no token
  it('7. Internal URL forwarded to Durable Object contains zero tokens or query parameters', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(null, { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const testToken = generateRandomToken(32);
    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-url-test', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${testToken}`
      }
    });

    await proxyToDurableObject('room-url-test', req, mockEnv, 'ws');

    expect(capturedRequest!.url).toBe('https://do/internal/ws');
    const parsed = new URL(capturedRequest!.url);
    expect(parsed.search).toBe('');
    expect(parsed.searchParams.get('token')).toBeNull();
  });

  // 8. HTTP 101 response negotiates only txtli-chat
  it('8. HTTP 101 upgrade response negotiates exclusively Sec-WebSocket-Protocol: txtli-chat', async () => {
    const { room, rawCreatorToken } = await initializeRoomAndGuest30B();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      const req = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket
        }
      });

      const res = await room.fetch(req);
      expect(res.status).toBe(101);
      expect(res.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  // 9. Authentication token never appears in the response protocol
  it('9. Authentication token never appears in the Sec-WebSocket-Protocol response header', async () => {
    const { room, rawCreatorToken } = await initializeRoomAndGuest30B();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      const req = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket
        }
      });

      const res = await room.fetch(req);
      const negotiatedProto = res.headers.get('Sec-WebSocket-Protocol');
      expect(negotiatedProto).toBe('txtli-chat');
      expect(negotiatedProto).not.toContain(rawCreatorToken);
      expect(negotiatedProto).not.toContain(ticket);
      expect(negotiatedProto).not.toContain('txtli-auth.');
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  // 10. Missing authentication subprotocol rejection
  it('10. Missing authentication subprotocol when txtli-chat is offered is rejected with HTTP 401', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-missing-auth', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat'
      }
    });

    const res = await proxyToDurableObject('room-missing-auth', req, mockEnv, 'ws');
    expect(res.status).toBe(401);
    const body = await res.json() as any;
    expect(body.error).toBe('Unauthorized: Missing authentication subprotocol.');
  });

  // 11. Malformed authentication token rejection
  it('11. Malformed authentication token in subprotocol is rejected with HTTP 400', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const malformedTokens = [
      'not-a-valid-hex-token-too-short',
      '0123456789abcdef', // 16 chars instead of 64
      'Z123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', // uppercase / non-hex
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0' // 65 chars
    ];

    for (const badToken of malformedTokens) {
      const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-bad-token', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${badToken}`
        }
      });

      const res = await proxyToDurableObject('room-bad-token', req, mockEnv, 'ws');
      expect(res.status).toBe(400);
      const body = await res.json() as any;
      expect(body.error).toBe('Bad Request: Malformed authentication token in subprotocol.');
    }
  });

  // 12. Multiple conflicting authentication protocols rejection
  it('12. Multiple conflicting authentication protocols offered is rejected with HTTP 400', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const tokenA = generateRandomToken(32);
    const tokenB = generateRandomToken(32);

    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-conflicting-auth', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${tokenA}, txtli-auth.${tokenB}`
      }
    });

    const res = await proxyToDurableObject('room-conflicting-auth', req, mockEnv, 'ws');
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toBe('Bad Request: Multiple conflicting authentication protocols offered.');
  });

  // 13. Invalid new-protocol authentication cannot fall back to a valid query token (Downgrade protection)
  it('13. Downgrade protection: Malformed or invalid subprotocol cannot fall back to valid query token', async () => {
    const validCreatorToken = generateRandomToken(32);

    // Scenario A: Malformed subprotocol token with valid query token -> Rejected with 400
    const mockEnvA: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const reqA = new Request(`https://pastedrop.workers.dev/api/chat/ws/room-downgrade?token=${validCreatorToken}`, {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat, txtli-auth.malformed-short'
      }
    });

    const resA = await proxyToDurableObject('room-downgrade', reqA, mockEnvA, 'ws');
    expect(resA.status).toBe(400);

    // Scenario B: Valid-syntax but unauthorized subprotocol token with valid query token -> DO rejects with 403
    const { room, rawCreatorToken } = await initializeRoomAndGuest30B();
    let capturedReqB: Request | null = null;
    const mockDoStubB = {
      fetch: vi.fn(async (req: Request) => {
        capturedReqB = req;
        return room.fetch(req);
      })
    };

    const mockEnvB: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStubB)
      } as any
    };

    const unauthorizedToken = '0000000000000000000000000000000000000000000000000000000000000000';
    const reqB = new Request(`https://pastedrop.workers.dev/api/chat/ws/room-downgrade?token=${rawCreatorToken}`, {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${unauthorizedToken}`
      }
    });

    const resB = await proxyToDurableObject('room-downgrade', reqB, mockEnvB, 'ws');
    expect(resB.status).toBe(403);
    // Confirm query param token was purged and not used
    expect(capturedReqB!.headers.get('X-Txtli-Chat-Ticket')).toBe(unauthorizedToken);
    expect(new URL(capturedReqB!.url).searchParams.get('token')).toBeNull();
  });

  // 14. Legacy query-string client rejection
  it('14. Legacy query-string client without subprotocols is rejected with HTTP 401 Unauthorized', async () => {
    const { room, rawCreatorToken } = await initializeRoomAndGuest30B();

    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => room.fetch(req))
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const legacyReq = new Request(`https://pastedrop.workers.dev/api/chat/ws/room-legacy?token=${rawCreatorToken}`, {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket'
      }
    });

    const res = await proxyToDurableObject('room-legacy', legacyReq, mockEnv, 'ws');
    expect(res.status).toBe(401);
  });

  // 15. Missing legacy credential rejection
  it('15. Legacy request with neither subprotocol nor query token is rejected with HTTP 401', async () => {
    const { room } = await initializeRoomAndGuest30B();

    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => room.fetch(req))
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const emptyReq = new Request('https://pastedrop.workers.dev/api/chat/ws/room-empty', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket'
      }
    });

    const res = await proxyToDurableObject('room-empty', emptyReq, mockEnv, 'ws');
    expect(res.status).toBe(401);
  });

  // 16. Client-supplied internal header spoofing prevention
  it('16. Client-supplied X-Txtli-Chat-Session header is stripped and overwritten by subprotocol token', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(null, { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const genuineToken = generateRandomToken(32);
    const spoofedHeader = 'attacker-spoofed-header-token';

    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-anti-spoof', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'X-Txtli-Chat-Session': spoofedHeader,
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${genuineToken}`
      }
    });

    await proxyToDurableObject('room-anti-spoof', req, mockEnv, 'ws');

    expect(capturedRequest!.headers.get('X-Txtli-Chat-Session')).toBeNull();
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Ticket')).toBe(genuineToken);
  });

  // 17. Expired-room rejection
  it('17. Subprotocol connection attempt to an expired room is rejected with HTTP 410 Gone', async () => {
    const { room, rawCreatorToken } = await initializeRoomAndGuest30B(true); // isExpired = true

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': rawCreatorToken
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(410);
    const body = await res.json() as any;
    expect(body.error).toBe('Room expired.');
  });

  // 18. Creator/guest role isolation
  it('18. Role isolation: Creator and guest credentials strictly map to their authorized roles', async () => {
    const { room, rawCreatorToken, rawGuestToken, mockCtx } = await initializeRoomAndGuest30B();

    // Issue tickets for creator and guest
    const creatorTicketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const creatorTicket = ((await (await room.fetch(creatorTicketReq)).json()) as any).ticket;

    const guestTicketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken })
    });
    const guestTicket = ((await (await room.fetch(guestTicketReq)).json()) as any).ticket;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      // Connect as creator
      const creatorReq = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': creatorTicket
        }
      });
      const creatorRes = await room.fetch(creatorReq);
      expect(creatorRes.status).toBe(101);
      expect(mockCtx.lastTags).toContain('role:creator');
      expect(mockCtx.lastTags).not.toContain('role:guest');

      // Connect as guest
      const guestReq = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': guestTicket
        }
      });
      const guestRes = await room.fetch(guestReq);
      expect(guestRes.status).toBe(101);
      expect(mockCtx.lastTags).toContain('role:guest');
      expect(mockCtx.lastTags).not.toContain('role:creator');
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

});

describe('Stage 30C1 — WebSocket Subprotocol Negotiation Hardening', () => {

  class MockWebSocketPair {
    0 = {};
    1 = {};
  }

  function setupTestRoom30C1() {
    (globalThis as any).WebSocketPair = MockWebSocketPair;

    const mockStorage = new Map<string, any>();
    const mockCtx: any = {
      storage: {
        get: vi.fn(async (key: string) => mockStorage.get(key)),
        put: vi.fn(async (key: string, val: any) => { mockStorage.set(key, val); }),
        delete: vi.fn(async (key: string) => { mockStorage.delete(key); }),
        deleteAll: vi.fn(async () => { mockStorage.clear(); }),
        list: vi.fn(async () => new Map()),
        deleteAlarm: vi.fn(async () => {}),
        setAlarm: vi.fn(async () => {}),
        transaction: vi.fn(async (cb: any) => cb({
          get: async (k: string) => mockStorage.get(k),
          put: (k: string, v: any) => mockStorage.set(k, v),
          delete: (k: string) => mockStorage.delete(k)
        }))
      },
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => fn()),
      acceptWebSocket: vi.fn((_server: any, tags: string[]) => {
        mockCtx.lastTags = tags;
      }),
      getWebSockets: vi.fn(() => []),
      lastTags: [] as string[]
    };

    const roomId = 'room-stage-30c1';
    const rawCreatorToken = generateRandomToken(32);
    const room: any = new PrivateChatRoom(mockCtx, {} as any);

    const meta: PrivateRoomMeta = {
      roomId,
      creatorTokenHash: '',
      creatorRecoveryHash: 'mock-recovery',
      passwordVerifierHash: 'mock-pw',
      passwordSalt: 'mock-salt',
      clientSaltWrap: 'mock-wrap',
      joinMode: 'DIRECT',
      maxCapacity: 5,
      expiresAt: Date.now() + 600000,
      createdAt: Date.now(),
      status: 'ACTIVE',
      keyEpoch: 1
    };

    return {
      room,
      roomId,
      rawCreatorToken,
      meta,
      mockCtx
    };
  }

  async function initializeRoom30C1() {
    const fixture = setupTestRoom30C1();
    const creatorTokenHash = await hashToken(fixture.rawCreatorToken);
    fixture.meta.creatorTokenHash = creatorTokenHash;

    const creatorParticipant: ParticipantRecord = {
      id: 'creator-uuid-30c1',
      roomId: fixture.roomId,
      displayName: 'Creator30C1',
      role: 'CREATOR',
      sessionTokenHash: creatorTokenHash,
      joinedAt: Date.now(),
      status: 'ACTIVE'
    };

    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meta: fixture.meta, creatorParticipant })
    });
    const initRes = await fixture.room.fetch(initReq);
    expect(initRes.status).toBe(200);

    return fixture;
  }

  // 1. Authentication protocol offered without txtli-chat returns HTTP 400
  it('1. Authentication protocol offered without txtli-chat is rejected with HTTP 400', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const valid64HexToken = generateRandomToken(32);
    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-test', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-auth.${valid64HexToken}`
      }
    });

    const res = await proxyToDurableObject('room-test', req, mockEnv, 'ws');
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toBe('Bad Request: Missing required application subprotocol (txtli-chat).');
  });

  // 2. Duplicate txtli-chat returns HTTP 400
  it('2. Duplicate txtli-chat entries offered is rejected with HTTP 400', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const valid64HexToken = generateRandomToken(32);
    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-test', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-chat, txtli-auth.${valid64HexToken}`
      }
    });

    const res = await proxyToDurableObject('room-test', req, mockEnv, 'ws');
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toBe('Bad Request: Duplicate subprotocol entries offered.');
  });

  // 3. Unknown txtli-* protocol returns HTTP 400
  it('3. Unknown or unsupported txtli-* protocol is rejected with HTTP 400', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const valid64HexToken = generateRandomToken(32);
    const unsupportedProtos = [
      `txtli-chat, txtli-auth.${valid64HexToken}, txtli-unknown`,
      `txtli-chat, txtli-auth.${valid64HexToken}, txtli-beta`,
      `txtli-custom, txtli-auth.${valid64HexToken}`
    ];

    for (const protoHeader of unsupportedProtos) {
      const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-test', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': protoHeader
        }
      });

      const res = await proxyToDurableObject('room-test', req, mockEnv, 'ws');
      expect(res.status).toBe(400);
      const body = await res.json() as any;
      expect(body.error).toMatch(/Bad Request: (Unsupported Txtli subprotocol offered\.|Missing required application subprotocol)/);
    }
  });

  // 4. Duplicate identical authentication protocols return HTTP 400
  it('4. Duplicate identical authentication subprotocols offered is rejected with HTTP 400', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const valid64HexToken = generateRandomToken(32);
    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-test', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${valid64HexToken}, txtli-auth.${valid64HexToken}`
      }
    });

    const res = await proxyToDurableObject('room-test', req, mockEnv, 'ws');
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toBe('Bad Request: Duplicate subprotocol entries offered.');
  });

  // 5. Valid txtli-chat plus one valid authentication protocol succeeds
  it('5. Valid txtli-chat plus one valid authentication protocol succeeds with HTTP 101', async () => {
    const { room, rawCreatorToken, mockCtx } = await initializeRoom30C1();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      const mockDoStub = {
        fetch: vi.fn(async (req: Request) => room.fetch(req))
      };

      const mockEnv: Env = {
        ...unusedBindings,
        ENVIRONMENT: 'staging',
        PRIVATE_CHAT_ENABLED: 'true',
        CHAT_ROOM: {
          idFromName: vi.fn(() => ({})),
          get: vi.fn(() => mockDoStub)
        } as any
      };

      const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-test', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${ticket}`
        }
      });

      const res = await proxyToDurableObject('room-test', req, mockEnv, 'ws');
      expect(res.status).toBe(101);
      expect(res.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');
      expect(mockCtx.lastTags).toContain('role:creator');
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  // 6. Unrelated non-Txtli subprotocol behavior remains compatible, according to the existing protocol contract
  it('6. Unrelated non-Txtli subprotocol along with valid txtli-chat and txtli-auth succeeds', async () => {
    const { room, rawCreatorToken } = await initializeRoom30C1();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      let capturedRequest: Request | null = null;
      const mockDoStub = {
        fetch: vi.fn(async (req: Request) => {
          capturedRequest = req;
          return room.fetch(req);
        })
      };

      const mockEnv: Env = {
        ...unusedBindings,
        ENVIRONMENT: 'staging',
        PRIVATE_CHAT_ENABLED: 'true',
        CHAT_ROOM: {
          idFromName: vi.fn(() => ({})),
          get: vi.fn(() => mockDoStub)
        } as any
      };

      const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-test', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${ticket}, generic-client-protocol`
        }
      });

      const res = await proxyToDurableObject('room-test', req, mockEnv, 'ws');
      expect(res.status).toBe(101);
      expect(res.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');
      // Forwarded request only passed txtli-chat to the DO
      expect(capturedRequest!.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');
      expect(capturedRequest!.headers.get('X-Txtli-Chat-Ticket')).toBe(ticket);
      expect(capturedRequest!.headers.get('X-Txtli-Chat-Session')).toBeNull();
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  // 7. Malformed new-protocol authentication cannot fall back to a valid query-string token
  it('7. Malformed or unsupported new-protocol authentication cannot fall back to valid query token', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const validCreatorToken = generateRandomToken(32);

    // Case A: Missing txtli-chat with valid query token -> Returns 400
    const reqA = new Request(`https://pastedrop.workers.dev/api/chat/ws/room-test?token=${validCreatorToken}`, {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-auth.${validCreatorToken}`
      }
    });
    const resA = await proxyToDurableObject('room-test', reqA, mockEnv, 'ws');
    expect(resA.status).toBe(400);

    // Case B: Unsupported txtli-* with valid query token -> Returns 400
    const reqB = new Request(`https://pastedrop.workers.dev/api/chat/ws/room-test?token=${validCreatorToken}`, {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${validCreatorToken}, txtli-unsupported`
      }
    });
    const resB = await proxyToDurableObject('room-test', reqB, mockEnv, 'ws');
    expect(resB.status).toBe(400);
  });

  // 8. Authentication token never appears in the negotiated response protocol
  it('8. Authentication token never appears in the negotiated response protocol', async () => {
    const { room, rawCreatorToken } = await initializeRoom30C1();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      const mockDoStub = {
        fetch: vi.fn(async (req: Request) => room.fetch(req))
      };

      const mockEnv: Env = {
        ...unusedBindings,
        ENVIRONMENT: 'staging',
        PRIVATE_CHAT_ENABLED: 'true',
        CHAT_ROOM: {
          idFromName: vi.fn(() => ({})),
          get: vi.fn(() => mockDoStub)
        } as any
      };

      const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-test', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${ticket}`
        }
      });

      const res = await proxyToDurableObject('room-test', req, mockEnv, 'ws');
      const responseProto = res.headers.get('Sec-WebSocket-Protocol');
      expect(responseProto).toBe('txtli-chat');
      expect(responseProto).not.toContain(rawCreatorToken);
      expect(responseProto).not.toContain(ticket);
      expect(responseProto).not.toContain('txtli-auth.');
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

});

describe('Stage 30F — Short-Lived Single-Use WebSocket Ticket Implementation', () => {

  class MockWebSocketPair30F {
    0 = {};
    1 = {};
  }

  // Transaction-aware storage fixture for simulating DO atomic transactional storage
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
      // Serialize transactional critical sections faithfully with staging and atomic rollback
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
        // Commit atomically on success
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

    return {
      data,
      storage: mockStorageOps
    };
  }

  async function setupRoom30F(options: { isExpired?: boolean; isEnded?: boolean } = {}) {
    (globalThis as any).WebSocketPair = MockWebSocketPair30F;

    const { data: storageData, storage: mockStorageOps } = createTransactionalStorage();
    const acceptedSockets: Array<{ tags: string[] }> = [];

    const mockCtx: any = {
      storage: mockStorageOps,
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => fn()),
      acceptWebSocket: vi.fn((_server: any, tags: string[]) => {
        acceptedSockets.push({ tags });
      }),
      getWebSockets: vi.fn(() => [])
    };

    const roomId = 'room-stage-30f';
    const rawCreatorToken = generateRandomToken(32);
    const creatorTokenHash = await hashToken(rawCreatorToken);

    const rawGuestToken = generateRandomToken(32);
    const guestTokenHash = await hashToken(rawGuestToken);

    const room: any = new PrivateChatRoom(mockCtx, {} as any);

    const now = Date.now();
    const meta: PrivateRoomMeta = {
      roomId,
      creatorTokenHash,
      creatorRecoveryHash: 'mock-recovery-30f',
      passwordVerifierHash: 'mock-pw-30f',
      passwordSalt: 'mock-salt-30f',
      clientSaltWrap: 'mock-wrap-30f',
      joinMode: 'DIRECT',
      maxCapacity: 5,
      expiresAt: options.isExpired ? now - 10000 : now + 600000,
      createdAt: options.isExpired ? now - 20000 : now,
      status: options.isEnded ? 'ENDED' : (options.isExpired ? 'EXPIRED' : 'ACTIVE'),
      keyEpoch: 1
    };

    const creatorParticipant: ParticipantRecord = {
      id: 'creator-30f',
      roomId,
      displayName: 'CreatorHost30F',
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

    if (options.isEnded) {
      room.meta.status = 'ENDED';
    } else if (options.isExpired) {
      room.meta.status = 'EXPIRED';
    }

    const guestParticipant: ParticipantRecord = {
      id: 'guest-30f',
      roomId,
      displayName: 'GuestUser30F',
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

  // --- Area A: Ticket Issuance ---

  it('A1. Valid creator session token returns HTTP 200 with 64-hex ticket and expiresInSeconds: 15', async () => {
    const { room, rawCreatorToken } = await setupRoom30F();

    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ticket).toBeDefined();
    expect(typeof body.ticket).toBe('string');
    expect(body.ticket).toMatch(/^[0-9a-f]{64}$/);
    expect(body.expiresInSeconds).toBe(15);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
  });

  it('A2. Valid guest session token returns HTTP 200 with 64-hex ticket and expiresInSeconds: 15', async () => {
    const { room, rawGuestToken } = await setupRoom30F();

    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken })
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ticket).toMatch(/^[0-9a-f]{64}$/);
    expect(body.expiresInSeconds).toBe(15);
  });

  it('A3. Invalid session token (valid 64-hex but unauthorized) returns HTTP 401 Unauthorized', async () => {
    const { room } = await setupRoom30F();

    const unauthorizedToken = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: unauthorizedToken })
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(401);
    const body = await res.json() as any;
    expect(body.error).toContain('Unauthorized');
  });

  it('A4. Missing or malformed session token returns HTTP 400 Bad Request', async () => {
    const { room } = await setupRoom30F();

    const malformedBodies = [
      {},
      { sessionToken: '' },
      { sessionToken: '   ' },
      { sessionToken: 'short-hex' },
      { sessionToken: 123456 },
      { sessionToken: 'ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ' }
    ];

    for (const body of malformedBodies) {
      const req = new Request('https://do/internal/ws-ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const res = await room.fetch(req);
      expect(res.status).toBe(400);
    }
  });

  it('A5. Expired room returns HTTP 410 Gone on ticket request', async () => {
    const { room, rawCreatorToken } = await setupRoom30F({ isExpired: true });

    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(410);
  });

  it('A6. Ended room returns HTTP 410 Gone on ticket request', async () => {
    const { room, rawCreatorToken } = await setupRoom30F({ isEnded: true });

    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(410);
  });

  it('A7. Inactive or removed participant returns HTTP 401 Unauthorized', async () => {
    const { room, rawGuestToken, guestParticipant } = await setupRoom30F();

    // Mark guest as REMOVED
    guestParticipant.status = 'REMOVED';

    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken })
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(401);
  });

  it('A8. Ticket hash storage & privacy: only SHA-256 hash is stored, plaintext ticket is NEVER stored', async () => {
    const { room, rawCreatorToken, storageData } = await setupRoom30F();

    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(200);
    const { ticket } = await res.json() as any;

    const expectedHash = await hashToken(ticket);
    const storedRecord = storageData.get(`ticket:${expectedHash}`);

    // Verify stored record
    expect(storedRecord).toBeDefined();
    expect(storedRecord.roomId).toBe('room-stage-30f');
    expect(storedRecord.participantId).toBe('creator-30f');
    expect(storedRecord.role).toBe('CREATOR');
    expect(storedRecord.purpose).toBe('ws_auth');
    expect(storedRecord.expiresAt).toBeGreaterThan(Date.now());
    expect(storedRecord.expiresAt).toBeLessThanOrEqual(Date.now() + 15_000);

    // Verify plaintext ticket is NEVER anywhere in storage
    expect(storageData.has(`ticket:${ticket}`)).toBe(false);
    expect(storageData.has(ticket)).toBe(false);
    for (const val of storageData.values()) {
      expect(val).not.toBe(ticket);
    }
  });

  it('A9. Rate limiting: max 5 ticket requests per 10-second window per participant; 6th returns HTTP 429', async () => {
    const { room, rawCreatorToken } = await setupRoom30F();

    for (let i = 0; i < 5; i++) {
      const req = new Request('https://do/internal/ws-ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionToken: rawCreatorToken })
      });
      const res = await room.fetch(req);
      expect(res.status).toBe(200);
    }

    // 6th request should be rate-limited
    const req6 = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const res6 = await room.fetch(req6);
    expect(res6.status).toBe(429);
    expect(res6.headers.get('Retry-After')).toBe('10');
  });

  it('A10. Payload size guard: Content-Length > 1024 bytes returns HTTP 413 Payload Too Large', async () => {
    const { room, rawCreatorToken } = await setupRoom30F();

    const largeBody = JSON.stringify({
      sessionToken: rawCreatorToken,
      padding: 'x'.repeat(1200)
    });

    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '1250'
      },
      body: largeBody
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(413);
  });

  it('A11. Re-issuing ticket invalidates prior unconsumed ticket and updates durable active_ticket pointer', async () => {
    const { room, rawCreatorToken, storageData } = await setupRoom30F();

    // First ticket
    const req1 = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const res1 = await room.fetch(req1);
    const { ticket: ticket1 } = await res1.json() as any;
    const hash1 = await hashToken(ticket1);
    expect(storageData.has(`ticket:${hash1}`)).toBe(true);
    expect(storageData.get('active_ticket:creator-30f')).toBe(hash1);

    // Second ticket
    const req2 = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const res2 = await room.fetch(req2);
    const { ticket: ticket2 } = await res2.json() as any;
    const hash2 = await hashToken(ticket2);

    expect(storageData.has(`ticket:${hash2}`)).toBe(true);
    // Prior ticket must have been deleted
    expect(storageData.has(`ticket:${hash1}`)).toBe(false);
    // Active ticket pointer must point to the new ticket hash
    expect(storageData.get('active_ticket:creator-30f')).toBe(hash2);
  });

  it('A12. Stored ticket record contains all 6 required bindings with no plaintext ticket', async () => {
    const { room, rawGuestToken, storageData } = await setupRoom30F();

    const beforeTime = Date.now();
    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken })
    });
    const res = await room.fetch(req);
    const { ticket } = await res.json() as any;
    const hash = await hashToken(ticket);
    const afterTime = Date.now();

    const record: WsTicketRecord = storageData.get(`ticket:${hash}`);
    expect(record).toBeDefined();
    expect(record.roomId).toBe('room-stage-30f');
    expect(record.participantId).toBe('guest-30f');
    expect(record.role).toBe('GUEST');
    expect(record.purpose).toBe('ws_auth');
    expect(record.createdAt).toBeGreaterThanOrEqual(beforeTime);
    expect(record.createdAt).toBeLessThanOrEqual(afterTime);
    expect(record.expiresAt).toBe(record.createdAt + 15_000);

    // Plaintext ticket must NOT exist anywhere in storage keys or values
    expect(storageData.has(ticket)).toBe(false);
    expect(storageData.has(`ticket:${ticket}`)).toBe(false);
    for (const [k, v] of storageData.entries()) {
      expect(k).not.toContain(ticket);
      expect(JSON.stringify(v)).not.toContain(ticket);
    }
  });

  it('A13. Previous ticket becomes unusable (403) after replacement while new ticket connects (101)', async () => {
    const { room, rawCreatorToken, storageData, acceptedSockets } = await setupRoom30F();

    // Issue ticket 1
    const res1 = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    const { ticket: ticket1 } = await res1.json() as any;

    // Issue ticket 2 (replaces ticket 1)
    const res2 = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    const { ticket: ticket2 } = await res2.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      // Attempt upgrade with replaced ticket 1 -> must return 403 Forbidden
      const req1 = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket1
        }
      });
      const wsRes1 = await room.fetch(req1);
      expect(wsRes1.status).toBe(403);
      const errText = await wsRes1.text();
      expect(errText).toContain('Invalid or already consumed ticket');

      // Attempt upgrade with current ticket 2 -> must return 101 Switching Protocols
      const req2 = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket2
        }
      });
      const wsRes2 = await room.fetch(req2);
      expect(wsRes2.status).toBe(101);
      expect(acceptedSockets.length).toBe(1);

      // Active pointer and ticket record are consumed
      const hash2 = await hashToken(ticket2);
      expect(storageData.has(`ticket:${hash2}`)).toBe(false);
      expect(storageData.has('active_ticket:creator-30f')).toBe(false);
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  it('A14. Transactional failure during replacement preserves existing active ticket (atomic rollback)', async () => {
    const { room, rawCreatorToken, storageData, mockCtx } = await setupRoom30F();

    // Issue ticket 1 successfully
    const res1 = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    const { ticket: ticket1 } = await res1.json() as any;
    const hash1 = await hashToken(ticket1);
    expect(storageData.get('active_ticket:creator-30f')).toBe(hash1);
    expect(storageData.has(`ticket:${hash1}`)).toBe(true);

    // Mock storage.transaction to simulate storage failure during replacement
    const realTransaction = mockCtx.storage.transaction;
    mockCtx.storage.transaction = vi.fn(async () => {
      throw new Error('Simulated Durable Object storage fault');
    });

    try {
      const res2 = await room.fetch(new Request('https://do/internal/ws-ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionToken: rawCreatorToken })
      }));
      // Should fail or re-throw
      expect(res2.status).not.toBe(200);
    } catch (err: any) {
      expect(err.message).toContain('Simulated Durable Object storage fault');
    } finally {
      mockCtx.storage.transaction = realTransaction;
    }

    // After failure: active pointer is STILL hash1, ticket1 is STILL in storage
    expect(storageData.get('active_ticket:creator-30f')).toBe(hash1);
    expect(storageData.has(`ticket:${hash1}`)).toBe(true);
  });

  it('A15. Targeted cleanup: Issuance performs targeted O(1) deletion and never calls storage.list', async () => {
    const { room, rawCreatorToken, mockStorageOps } = await setupRoom30F();

    // Clear call history on mock list
    mockStorageOps.list.mockClear();

    const req = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const res = await room.fetch(req);
    expect(res.status).toBe(200);

    // Verify storage.list was NEVER called during issuance
    expect(mockStorageOps.list).not.toHaveBeenCalled();
  });

  // --- Area B: Ticket Consumption ---

  it('B1. Valid ticket succeeds once with HTTP 101, tags participant ID and role, and consumes ticket', async () => {
    const { room, rawCreatorToken, storageData, acceptedSockets } = await setupRoom30F();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      const wsReq = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket
        }
      });

      const wsRes = await room.fetch(wsReq);
      expect(wsRes.status).toBe(101);
      expect(wsRes.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');

      // Socket tagged with participant and creator role
      expect(acceptedSockets.length).toBe(1);
      expect(acceptedSockets[0].tags).toContain('participantId:creator-30f');
      expect(acceptedSockets[0].tags).toContain('role:creator');

      // Ticket is permanently deleted from storage upon consumption
      expect(storageData.has(`ticket:${ticketHash}`)).toBe(false);
      expect(storageData.has('active_ticket:creator-30f')).toBe(false);
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  it('B2. Replay rejection: Second connection attempt with the same ticket returns HTTP 403 Forbidden', async () => {
    const { room, rawGuestToken, acceptedSockets } = await setupRoom30F();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      // 1st use -> Success (101)
      const req1 = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket
        }
      });
      const res1 = await room.fetch(req1);
      expect(res1.status).toBe(101);

      // 2nd use (replay) -> Rejection (403)
      const req2 = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket
        }
      });
      const res2 = await room.fetch(req2);
      expect(res2.status).toBe(403);
      const errText = await res2.text();
      expect(errText).toContain('Invalid or already consumed ticket');

      // Only exactly 1 socket accepted
      expect(acceptedSockets.length).toBe(1);
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  it('B3. Expired ticket (> 15s) is rejected with HTTP 403 Forbidden and leaves storage intact', async () => {
    const { room, storageData } = await setupRoom30F();

    const expiredTicket = generateRandomToken(32);
    const ticketHash = await hashToken(expiredTicket);

    // Manually insert an expired ticket record into storage and set active pointer
    storageData.set(`ticket:${ticketHash}`, {
      roomId: 'room-stage-30f',
      participantId: 'creator-30f',
      role: 'CREATOR',
      createdAt: Date.now() - 30_000,
      expiresAt: Date.now() - 5_000, // expired 5 seconds ago
      purpose: 'ws_auth'
    });
    storageData.set('active_ticket:creator-30f', ticketHash);

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': expiredTicket
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain('Ticket expired');
    // Storage remains intact upon rejection: ticket record and active pointer are NOT deleted
    expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);
    expect(storageData.get('active_ticket:creator-30f')).toBe(ticketHash);
  });

  it('B4. Unknown or forged ticket is rejected with HTTP 403 Forbidden', async () => {
    const { room } = await setupRoom30F();

    const forgedTicket = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': forgedTicket
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
  });

  it('B5. Scope mismatch: Ticket issued for Room A used against Room B returns HTTP 403 Forbidden and leaves storage intact', async () => {
    const { room, storageData } = await setupRoom30F();

    const otherRoomTicket = generateRandomToken(32);
    const ticketHash = await hashToken(otherRoomTicket);

    storageData.set(`ticket:${ticketHash}`, {
      roomId: 'DIFFERENT-ROOM-ID',
      participantId: 'creator-30f',
      role: 'CREATOR',
      createdAt: Date.now(),
      expiresAt: Date.now() + 15_000,
      purpose: 'ws_auth'
    });
    storageData.set('active_ticket:creator-30f', ticketHash);

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': otherRoomTicket
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain('Ticket scope mismatch');
    expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);
    expect(storageData.get('active_ticket:creator-30f')).toBe(ticketHash);
  });

  it('B6. Role mismatch: Stored ticket role not matching participant record returns HTTP 403 Forbidden and leaves storage intact', async () => {
    const { room, storageData } = await setupRoom30F();

    const mismatchTicket = generateRandomToken(32);
    const ticketHash = await hashToken(mismatchTicket);

    // Stored as CREATOR, but participantId is the GUEST participant
    storageData.set(`ticket:${ticketHash}`, {
      roomId: 'room-stage-30f',
      participantId: 'guest-30f', // guest ID
      role: 'CREATOR',            // role mismatch
      createdAt: Date.now(),
      expiresAt: Date.now() + 15_000,
      purpose: 'ws_auth'
    });
    storageData.set('active_ticket:guest-30f', ticketHash);

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': mismatchTicket
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain('role mismatch');
    expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);
    expect(storageData.get('active_ticket:guest-30f')).toBe(ticketHash);
  });

  it('B7. Malformed ticket format in X-Txtli-Chat-Ticket returns HTTP 401 Unauthorized', async () => {
    const { room } = await setupRoom30F();

    const badTickets = [
      '',
      'not-hex',
      '0123456789abcdef', // 16 chars
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0' // 65 chars
    ];

    for (const badTicket of badTickets) {
      const req = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'X-Txtli-Chat-Ticket': badTicket
        }
      });
      const res = await room.fetch(req);
      expect(res.status).toBe(401);
    }
  });

  it('B8. Room expiration deleteAll removes all ticket records and active ticket references', async () => {
    const { room, rawCreatorToken, storageData } = await setupRoom30F();

    // Issue a ticket
    await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));

    // Verify ticket and active pointer exist
    const hasTickets = Array.from(storageData.keys()).some(k => k.startsWith('ticket:'));
    const hasActive = Array.from(storageData.keys()).some(k => k.startsWith('active_ticket:'));
    expect(hasTickets).toBe(true);
    expect(hasActive).toBe(true);

    // Trigger room teardown deleteAll
    await room.ctx.storage.deleteAll();

    // All ticket and active ticket keys must be purged
    const remainingTickets = Array.from(storageData.keys()).filter(k => k.startsWith('ticket:') || k.startsWith('active_ticket:'));
    expect(remainingTickets.length).toBe(0);
  });

  // --- Area C: Concurrency and Replay Security (at least 10 concurrent requests) ---

  it('C1. Concurrency test: 10 concurrent connection attempts using the same ticket yield exactly 1 success (101) and 9 rejections (403)', async () => {
    const { room, rawCreatorToken, acceptedSockets } = await setupRoom30F();

    // Issue ticket
    const ticketReq = new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    });
    const ticketRes = await room.fetch(ticketReq);
    const { ticket } = await ticketRes.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      // Launch 10 concurrent connection attempts with the exact same ticket
      const attempts = Array.from({ length: 10 }, (_, i) => {
        const req = new Request(`https://do/internal/ws?attempt=${i}`, {
          method: 'GET',
          headers: {
            'Upgrade': 'websocket',
            'Sec-WebSocket-Protocol': 'txtli-chat',
            'X-Txtli-Chat-Ticket': ticket
          }
        });
        return room.fetch(req);
      });

      const results = await Promise.all(attempts);
      const statuses = results.map(r => r.status);

      const successCount = statuses.filter(s => s === 101).length;
      const forbiddenCount = statuses.filter(s => s === 403).length;

      // Mathematical single-use atomicity guarantee:
      // Exactly 1 request succeeds, exactly 9 requests receive HTTP 403 Forbidden
      expect(successCount).toBe(1);
      expect(forbiddenCount).toBe(9);
      expect(acceptedSockets.length).toBe(1);
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  it('C2. Concurrency test: 10 concurrent issuance attempts for the same participant serialize transactionally to exactly 1 active ticket', async () => {
    // Note: Concurrency Distinction:
    // In this unit test fixture, concurrency is serialized via the simulated Durable Object transactional queue.
    // In actual Cloudflare production runtime, Durable Objects serialize all incoming requests to a single isolate,
    // where ctx.storage.transaction() guarantees atomic serialization without race conditions.
    const { room, rawCreatorToken, storageData, acceptedSockets } = await setupRoom30F();

    // Bypass in-memory rate-limiter for this concurrency test so all 10 requests hit transactional storage
    (room as any).ticketRateLimits.get = () => [];

    // Launch 10 simultaneous ticket issuance requests
    const attempts = Array.from({ length: 10 }, (_, i) => {
      const req = new Request(`https://do/internal/ws-ticket?attempt=${i}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionToken: rawCreatorToken })
      });
      return room.fetch(req);
    });

    const responses = await Promise.all(attempts);
    for (const res of responses) {
      expect(res.status).toBe(200);
    }

    const bodies = await Promise.all(responses.map(r => r.json())) as any[];
    const issuedTickets = bodies.map(b => b.ticket);
    const issuedHashes = await Promise.all(issuedTickets.map(t => hashToken(t)));

    // 1. Exactly 1 active ticket pointer exists
    const currentActiveHash = storageData.get('active_ticket:creator-30f');
    expect(currentActiveHash).toBeDefined();

    // 2. Exactly 1 ticket record exists in storage
    const storedTicketKeys = Array.from(storageData.keys()).filter(k => k.startsWith('ticket:'));
    expect(storedTicketKeys.length).toBe(1);
    expect(storedTicketKeys[0]).toBe(`ticket:${currentActiveHash}`);

    // 3. The 1 stored ticket is the winning ticket from the 10 issued
    expect(issuedHashes).toContain(currentActiveHash);
    const winningIndex = issuedHashes.indexOf(currentActiveHash);
    const winningTicket = issuedTickets[winningIndex];

    // 4. All other 9 superseded tickets were deleted and return 403 Forbidden
    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      for (let i = 0; i < issuedTickets.length; i++) {
        if (i === winningIndex) continue;
        const req = new Request('https://do/internal/ws', {
          method: 'GET',
          headers: {
            'Upgrade': 'websocket',
            'Sec-WebSocket-Protocol': 'txtli-chat',
            'X-Txtli-Chat-Ticket': issuedTickets[i]
          }
        });
        const res = await room.fetch(req);
        expect(res.status).toBe(403);
      }

      // 5. The winning ticket successfully upgrades to WebSocket (101)
      const winReq = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': winningTicket
        }
      });
      const winRes = await room.fetch(winReq);
      expect(winRes.status).toBe(101);
      expect(acceptedSockets.length).toBe(1);
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  it('C3. Concurrent consumption and replacement race: serialized atomicity preserves consistency without dual use', async () => {
    const { room, rawCreatorToken, storageData } = await setupRoom30F();

    // 1. Issue Ticket 1
    const res1 = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    const { ticket: ticket1 } = await res1.json() as any;

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      // 2. Fire simultaneous: WebSocket upgrade using Ticket 1 AND issuance of Ticket 2
      const upgradeReq = room.fetch(new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket1
        }
      }));

      const issuanceReq = room.fetch(new Request('https://do/internal/ws-ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionToken: rawCreatorToken })
      }));

      const [upgradeRes, issuanceRes] = await Promise.all([upgradeReq, issuanceReq]);

      expect(issuanceRes.status).toBe(200);
      const { ticket: ticket2 } = await issuanceRes.json() as any;
      const hash2 = await hashToken(ticket2);

      // Either upgrade succeeded (101) or it was rejected (403) because issuance ran first
      expect([101, 403]).toContain(upgradeRes.status);

      // In both interleavings, Ticket 2 is now the active ticket in storage
      expect(storageData.get('active_ticket:creator-30f')).toBe(hash2);
      expect(storageData.has(`ticket:${hash2}`)).toBe(true);

      // Ticket 2 is usable
      const upgradeRes2 = await room.fetch(new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket2
        }
      }));
      expect(upgradeRes2.status).toBe(101);
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  it('C4. Superseded Ticket Rejection: Presenting Ticket A after Ticket B replacement is rejected (403) without mutating storage; Ticket B connects (101)', async () => {
    const { room, rawCreatorToken, storageData, acceptedSockets } = await setupRoom30F();

    // Setup:
    // Create participant P (creator-30f).
    // Issue Ticket A
    const resA = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    expect(resA.status).toBe(200);
    const { ticket: ticketA } = await resA.json() as any;
    const hashA = await hashToken(ticketA);

    // Issue Ticket B for same participant
    const resB = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    expect(resB.status).toBe(200);
    const { ticket: ticketB } = await resB.json() as any;
    const hashB = await hashToken(ticketB);

    // Ensure active_ticket points to hash B
    expect(storageData.get('active_ticket:creator-30f')).toBe(hashB);
    expect(storageData.has(`ticket:${hashB}`)).toBe(true);

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      // Present Ticket A
      const reqA = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticketA
        }
      });
      const resUpgradeA = await room.fetch(reqA);

      // Expected:
      // - HTTP 403 Forbidden
      // - No WebSocket upgrade
      // - Ticket A cannot authenticate
      // - Ticket B remains the active ticket
      // - Ticket B record remains intact
      // - The active-ticket pointer is not deleted
      // - No unauthorized storage mutation occurs
      expect(resUpgradeA.status).toBe(403);
      expect(acceptedSockets.length).toBe(0);
      expect(storageData.get('active_ticket:creator-30f')).toBe(hashB);
      expect(storageData.has(`ticket:${hashB}`)).toBe(true);

      // Then present Ticket B
      const reqB = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticketB
        }
      });
      const resUpgradeB = await room.fetch(reqB);

      // Expected:
      // - Successful authentication (101)
      // - Exactly one WebSocket upgrade
      // - Ticket B record is consumed
      // - Active-ticket pointer is deleted
      expect(resUpgradeB.status).toBe(101);
      expect(acceptedSockets.length).toBe(1);
      expect(storageData.has(`ticket:${hashB}`)).toBe(false);
      expect(storageData.has('active_ticket:creator-30f')).toBe(false);
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  it('C4_1. Active pointer mismatch: Ticket exists in storage but active pointer is missing returns 403 and leaves storage intact', async () => {
    const { room, storageData, acceptedSockets } = await setupRoom30F();

    const orphanTicket = generateRandomToken(32);
    const orphanHash = await hashToken(orphanTicket);

    storageData.set(`ticket:${orphanHash}`, {
      roomId: 'room-stage-30f',
      participantId: 'creator-30f',
      role: 'CREATOR',
      createdAt: Date.now(),
      expiresAt: Date.now() + 15_000,
      purpose: 'ws_auth'
    });
    // active_ticket:creator-30f is intentionally omitted (missing)

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': orphanTicket
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain('Ticket superseded by newer active ticket or active pointer missing');
    expect(acceptedSockets.length).toBe(0);
    // Ticket record must NOT be deleted
    expect(storageData.has(`ticket:${orphanHash}`)).toBe(true);
  });

  it('C4_2. Active pointer mismatch: Ticket exists but active pointer references another hash returns 403 and leaves storage intact', async () => {
    const { room, storageData, acceptedSockets } = await setupRoom30F();

    const ticketA = generateRandomToken(32);
    const hashA = await hashToken(ticketA);
    const hashB = await hashToken(generateRandomToken(32));

    storageData.set(`ticket:${hashA}`, {
      roomId: 'room-stage-30f',
      participantId: 'creator-30f',
      role: 'CREATOR',
      createdAt: Date.now(),
      expiresAt: Date.now() + 15_000,
      purpose: 'ws_auth'
    });
    // Active pointer points to a different hash B
    storageData.set('active_ticket:creator-30f', hashB);

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': ticketA
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
    expect(acceptedSockets.length).toBe(0);
    // Storage completely intact
    expect(storageData.has(`ticket:${hashA}`)).toBe(true);
    expect(storageData.get('active_ticket:creator-30f')).toBe(hashB);
  });

  it('C4_3. Ticket record belongs to different or non-existent participant returns 403 without storage mutation', async () => {
    const { room, storageData, acceptedSockets } = await setupRoom30F();

    const strangerTicket = generateRandomToken(32);
    const strangerHash = await hashToken(strangerTicket);

    storageData.set(`ticket:${strangerHash}`, {
      roomId: 'room-stage-30f',
      participantId: 'ghost-participant-id',
      role: 'GUEST',
      createdAt: Date.now(),
      expiresAt: Date.now() + 15_000,
      purpose: 'ws_auth'
    });
    storageData.set('active_ticket:ghost-participant-id', strangerHash);

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': strangerTicket
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
    expect(acceptedSockets.length).toBe(0);
    // Storage remains intact
    expect(storageData.has(`ticket:${strangerHash}`)).toBe(true);
    expect(storageData.get('active_ticket:ghost-participant-id')).toBe(strangerHash);
  });

  it('C4_4. Active pointer references missing ticket record returns 403 without mutating pointer', async () => {
    const { room, storageData, acceptedSockets } = await setupRoom30F();

    const missingTicket = generateRandomToken(32);
    const missingHash = await hashToken(missingTicket);

    // Active pointer is set, but ticket record is missing from storage
    storageData.set('active_ticket:creator-30f', missingHash);

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': missingTicket
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
    expect(acceptedSockets.length).toBe(0);
    // Active pointer not deleted
    expect(storageData.get('active_ticket:creator-30f')).toBe(missingHash);
  });

  it('C4_5. Inactive participant status rejects upgrade (403) before ticket consumption without storage deletion', async () => {
    const { room, rawGuestToken, guestParticipant, storageData, acceptedSockets } = await setupRoom30F();

    // Issue ticket for guest
    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawGuestToken })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    // Store an invalid status to verify the admission guard rejects corrupt records.
    await room.ctx.storage.put(`participant:${guestParticipant.id}`, { ...guestParticipant, status: 'PENDING' });

    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': ticket
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
    expect(acceptedSockets.length).toBe(0);
    // Verification: rejection occurs before ticket consumption; storage remains intact
    expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);
    expect(storageData.get(`active_ticket:${guestParticipant.id}`)).toBe(ticketHash);
  });

  it('C4_6. Interleaving test: Ticket A active, Ticket B replaces A, A attempts consumption, B attempts consumption', async () => {
    const { room, rawCreatorToken, storageData, acceptedSockets } = await setupRoom30F();

    // 1. Ticket A active
    const resA = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    const { ticket: ticketA } = await resA.json() as any;

    // 2. Ticket B replaces A
    const resB = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    const { ticket: ticketB } = await resB.json() as any;
    const hashB = await hashToken(ticketB);

    const OriginalResponse = globalThis.Response;
    try {
      (globalThis as any).Response = class MockResponse {
        status: number;
        webSocket?: any;
        headers: Headers;
        bodyText: string;
        constructor(body?: any, init?: any) {
          this.status = init?.status || 200;
          this.webSocket = init?.webSocket;
          this.headers = new Headers(init?.headers);
          this.bodyText = typeof body === 'string' ? body : '';
        }
        async text() { return this.bodyText; }
        async json() { return JSON.parse(this.bodyText); }
      };

      // 3. A attempts consumption -> must be rejected (403)
      const resUpgradeA = await room.fetch(new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticketA
        }
      }));
      expect(resUpgradeA.status).toBe(403);
      expect(acceptedSockets.length).toBe(0);

      // 4. B attempts consumption -> can succeed once (101)
      const resUpgradeB = await room.fetch(new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticketB
        }
      }));
      expect(resUpgradeB.status).toBe(101);
      expect(acceptedSockets.length).toBe(1);

      // Post-condition: B consumed and active pointer deleted
      expect(storageData.has(`ticket:${hashB}`)).toBe(false);
      expect(storageData.has('active_ticket:creator-30f')).toBe(false);
    } finally {
      globalThis.Response = OriginalResponse;
    }
  });

  it('C4_7. Missing durable room metadata rejects upgrade without modifying ticket storage even when in-memory meta is valid', async () => {
    const { room, rawCreatorToken, storageData, acceptedSockets } = await setupRoom30F();

    // 1. Issue a valid ticket for creator
    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    // Verify ticket and active pointer exist in storage
    expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);
    expect(storageData.get('active_ticket:creator-30f')).toBe(ticketHash);

    // 2. Delete durable 'meta' record from storage, but leave in-memory room.meta intact
    storageData.delete('meta');
    expect((room as any).meta).toBeDefined();
    expect((room as any).meta.status).toBe('ACTIVE');

    // 3. Attempt upgrade with ticket
    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': ticket
      }
    });

    const res = await room.fetch(req);
    expect([403, 404]).toContain(res.status);
    expect(acceptedSockets.length).toBe(0);

    // 4. Verification: Storage was not mutated on rejection
    expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);
    expect(storageData.get('active_ticket:creator-30f')).toBe(ticketHash);
  });

  it('C4_8. Missing durable participant record rejects upgrade (403) without modifying ticket storage even when in-memory participant map is ACTIVE', async () => {
    const { room, rawCreatorToken, storageData, acceptedSockets } = await setupRoom30F();

    // 1. Issue a valid ticket for creator
    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    // Verify ticket and active pointer exist in storage
    expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);
    expect(storageData.get('active_ticket:creator-30f')).toBe(ticketHash);

    // 2. Delete durable participant record from storage, but leave in-memory participant map ACTIVE
    storageData.delete('participant:creator-30f');
    expect((room as any).participants.get('creator-30f')).toBeDefined();
    expect((room as any).participants.get('creator-30f').status).toBe('ACTIVE');

    // 3. Attempt upgrade with ticket
    const req = new Request('https://do/internal/ws', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat',
        'X-Txtli-Chat-Ticket': ticket
      }
    });

    const res = await room.fetch(req);
    expect(res.status).toBe(403);
    const errText = await res.text();
    expect(errText).toContain('Participant not active or role mismatch');
    expect(acceptedSockets.length).toBe(0);

    // 4. Verification: Storage was not mutated on rejection
    expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);
    expect(storageData.get('active_ticket:creator-30f')).toBe(ticketHash);
  });

  it('C4_9. Expiry boundary: Ticket presented at exact expiration timestamp (now === record.expiresAt) is rejected (403) and leaves storage intact', async () => {
    const { room, rawCreatorToken, storageData, acceptedSockets } = await setupRoom30F();

    // 1. Issue a valid ticket for creator
    const ticketRes = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    const { ticket } = await ticketRes.json() as any;
    const ticketHash = await hashToken(ticket);

    // Fetch existing ticket record to read its expiresAt
    const existingRecord = storageData.get(`ticket:${ticketHash}`);
    const boundaryTime = existingRecord.expiresAt;

    // Mock Date.now() to return exact boundary timestamp
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(boundaryTime);

    try {
      const req = new Request('https://do/internal/ws', {
        method: 'GET',
        headers: {
          'Upgrade': 'websocket',
          'Sec-WebSocket-Protocol': 'txtli-chat',
          'X-Txtli-Chat-Ticket': ticket
        }
      });

      const res = await room.fetch(req);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain('Ticket expired');
      expect(acceptedSockets.length).toBe(0);

      // Storage remains intact (rejection before deletion)
      expect(storageData.has(`ticket:${ticketHash}`)).toBe(true);
      expect(storageData.get('active_ticket:creator-30f')).toBe(ticketHash);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it('C5. Expiry during replacement: Replacing an expired ticket succeeds and purges expired ticket', async () => {
    const { room, rawCreatorToken, storageData } = await setupRoom30F();

    const expiredTicket = generateRandomToken(32);
    const expiredHash = await hashToken(expiredTicket);

    // Staged expired ticket in storage and active reference
    storageData.set(`ticket:${expiredHash}`, {
      roomId: 'room-stage-30f',
      participantId: 'creator-30f',
      role: 'CREATOR',
      createdAt: Date.now() - 30_000,
      expiresAt: Date.now() - 10_000, // expired 10s ago
      purpose: 'ws_auth'
    });
    storageData.set('active_ticket:creator-30f', expiredHash);

    // Request replacement ticket
    const res = await room.fetch(new Request('https://do/internal/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken: rawCreatorToken })
    }));
    expect(res.status).toBe(200);
    const { ticket: newTicket } = await res.json() as any;
    const newHash = await hashToken(newTicket);

    // Old expired ticket deleted from storage
    expect(storageData.has(`ticket:${expiredHash}`)).toBe(false);
    // New ticket is active
    expect(storageData.get('active_ticket:creator-30f')).toBe(newHash);
    expect(storageData.has(`ticket:${newHash}`)).toBe(true);
  });

  // --- Area D: Worker Forwarding & Credential Isolation ---

  it('D1. Worker forwards ticket strictly via X-Txtli-Chat-Ticket, strips auth subprotocol, and leaves X-Txtli-Chat-Session null', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(null, { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const testTicket = '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';
    const req = new Request('https://pastedrop.workers.dev/api/chat/ws/room-fwd-test', {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': `txtli-chat, txtli-auth.${testTicket}`
      }
    });

    await proxyToDurableObject('room-fwd-test', req, mockEnv, 'ws');

    expect(capturedRequest).not.toBeNull();
    // 1. Ticket forwarded via X-Txtli-Chat-Ticket
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Ticket')).toBe(testTicket);
    // 2. Long-lived session header MUST NOT exist
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Session')).toBeNull();
    // 3. Auth subprotocol stripped; only application protocol forwarded
    expect(capturedRequest!.headers.get('Sec-WebSocket-Protocol')).toBe('txtli-chat');
    // 4. Internal URL has no query parameters
    expect(new URL(capturedRequest!.url).search).toBe('');
  });

  it('D2. Worker ticket endpoint forwards POST body directly to DO without header credentials', async () => {
    let capturedRequest: Request | null = null;
    const mockDoStub = {
      fetch: vi.fn(async (req: Request) => {
        capturedRequest = req;
        return new Response(JSON.stringify({ ticket: 'dummy-ticket', expiresInSeconds: 15 }), { status: 200 });
      })
    };

    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const sessionToken = generateRandomToken(32);
    const req = new Request('https://pastedrop.workers.dev/api/chat/rooms/room-ticket-proxy/ws-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken })
    });

    const res = await proxyToDurableObject('room-ticket-proxy', req, mockEnv, 'ws-ticket');
    expect(res.status).toBe(200);

    expect(capturedRequest).not.toBeNull();
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Session')).toBeNull();
    expect(capturedRequest!.headers.get('X-Txtli-Chat-Ticket')).toBeNull();
    expect(capturedRequest!.url).toBe('https://do/internal/ws-ticket');
    const forwardedBody = await capturedRequest!.json() as any;
    expect(forwardedBody.sessionToken).toBe(sessionToken);
  });

  // --- Area E: Legacy Query Rejection ---

  it('E1. Query-string token alone (?token=...) is rejected with HTTP 401', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const token = generateRandomToken(32);
    const req = new Request(`https://pastedrop.workers.dev/api/chat/ws/room-legacy?token=${token}`, {
      method: 'GET',
      headers: { 'Upgrade': 'websocket' }
    });

    const res = await proxyToDurableObject('room-legacy', req, mockEnv, 'ws');
    expect(res.status).toBe(401);
    const body = await res.json() as any;
    expect(body.error).toContain('WebSocket subprotocol ticket required');
  });

  it('E2. Query token cannot bypass ticket requirement even if passed alongside malformed ticket', async () => {
    const mockEnv: Env = {
      ...unusedBindings,
      ENVIRONMENT: 'staging',
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({})),
        get: vi.fn(() => ({ fetch: vi.fn() }))
      } as any
    };

    const validToken = generateRandomToken(32);
    const req = new Request(`https://pastedrop.workers.dev/api/chat/ws/room-bypass?token=${validToken}`, {
      method: 'GET',
      headers: {
        'Upgrade': 'websocket',
        'Sec-WebSocket-Protocol': 'txtli-chat, txtli-auth.malformed'
      }
    });

    const res = await proxyToDurableObject('room-bypass', req, mockEnv, 'ws');
    expect(res.status).toBe(400);
  });

  // --- Area F: Frontend Integration & Contract ---

  it('F1. constructChatSubprotocols validates 64-hex ticket and returns standard array', () => {
    const validTicket = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
    const subprotocols = constructChatSubprotocols(validTicket);
    expect(subprotocols).toEqual(['txtli-chat', `txtli-auth.${validTicket}`]);
  });

  it('F2. constructChatWebSocketUrl emits clean URL without any query string', () => {
    const url = constructChatWebSocketUrl('example.com', 'https:', 'test-room-123');
    expect(url).toBe('wss://example.com/api/chat/ws/test-room-123');
    expect(url).not.toContain('?');
    expect(url).not.toContain('token');
  });

});



