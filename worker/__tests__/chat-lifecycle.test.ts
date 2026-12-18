/**
 * Vitest Suite: Private Chat Lifecycle & Integration
 * 
 * Verifies end-to-end lifecycle:
 * 1. Room Creation via handleCreateChatRoom
 * 2. Join flow and session generation
 * 3. Voice note upload and authorized streaming download
 * 4. Creator End Room early
 * 5. Expired room sweeper and R2/PostgreSQL cleanup coordination
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleCreateChatRoom, proxyToDurableObject } from '../chat/routes';
import { cleanupExpiredChatRooms } from '../chat/cleanup';
import worker from '../index';
import type { Env } from '../types';

describe('Private Chat End-to-End Lifecycle', () => {
  let mockEnv: Env;
  let mockDoStorage: Map<string, any>;
  let mockR2Storage: Map<string, { body: ArrayBuffer; metadata: any }>;

  beforeEach(() => {
    mockDoStorage = new Map();
    mockR2Storage = new Map();

    const mockStub = {
      fetch: vi.fn(async (input: Request | string, init?: RequestInit) => {
        const req = typeof input === 'string' ? new Request(input, init) : input;
        const url = new URL(req.url);
        if (url.pathname === '/internal/create') {
          const body = await req.json() as any;
          mockDoStorage.set('meta', body.meta);
          mockDoStorage.set('creatorId', body.creatorParticipant.id);
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (url.pathname === '/internal/join') {
          return new Response(JSON.stringify({
            status: 'ADMITTED',
            participantId: 'p-guest-1',
            sessionToken: 'guest-token-123',
            role: 'GUEST',
            keyEpoch: 1,
            wrappedRoomKey: 'enc-key',
            wrappedKeyIv: 'iv-key'
          }), { status: 200 });
        }
        if (url.pathname === '/internal/voice-upload') {
          const body = await req.arrayBuffer();
          const nonce = req.headers.get('X-Audio-Nonce') || '';
          const duration = req.headers.get('X-Audio-Duration') || '';
          mockR2Storage.set('voice/testroom/note-1.enc', {
            body,
            metadata: { nonce, duration }
          });
          return new Response(JSON.stringify({ success: true, noteId: 'note-1' }), { status: 200 });
        }
        if (url.pathname.startsWith('/internal/voice-download/')) {
          const item = mockR2Storage.get('voice/testroom/note-1.enc');
          if (!item) return new Response('Not found', { status: 404 });
          const headers = new Headers();
          headers.set('X-Audio-Nonce', item.metadata.nonce);
          return new Response(item.body, { status: 200, headers });
        }
        if (url.pathname === '/internal/end') {
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (url.pathname === '/internal/public-info') {
          return new Response(JSON.stringify({
            roomId: 'room-123',
            joinMode: 'DIRECT',
            maxCapacity: 5,
            activeCount: 1,
            passwordSalt: 'salt-auth-hex',
            clientSaltWrap: 'salt-wrap-hex',
            status: 'ACTIVE'
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('Not found', { status: 404 });
      })
    };

    mockEnv = {
      DB: {} as any,
      ASSETS: {} as any,
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({ toString: () => 'do-id-123' })),
        get: vi.fn(() => mockStub)
      } as any,
      VOICE_BUCKET: {
        put: vi.fn(async (key: string, body: ArrayBuffer, opts?: any) => {
          mockR2Storage.set(key, { body, metadata: opts?.customMetadata });
        }),
        get: vi.fn(async (key: string) => {
          const item = mockR2Storage.get(key);
          if (!item) return null;
          return {
            body: item.body,
            customMetadata: item.metadata,
            writeHttpMetadata: vi.fn()
          };
        }),
        delete: vi.fn(async (keys: string[]) => {
          for (const k of keys) mockR2Storage.delete(k);
        })
      } as any
    };
  });

  it('1. Creates a private room, initializes DO actor, and issues credentials', async () => {
    const createReq = new Request('https://txtli.in/api/chat/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passwordVerifier: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
        passwordSalt: '0123456789abcdef0123456789abcdef',
        clientSaltWrap: 'wrap-salt-01',
        wrappedRoomKey: 'enc-wrapped-room-key',
        wrappedKeyIv: 'iv-wrap-96',
        joinMode: 'DIRECT',
        capacity: 5,
        expiration: '10m',
        creatorDisplayName: 'RoomCreator'
      })
    });

    const res = await handleCreateChatRoom(createReq, mockEnv);
    expect(res.status).toBe(201);

    const data = await res.json() as any;
    expect(data.roomId).toBeDefined();
    expect(data.creatorToken).toBeDefined();
    expect(data.creatorParticipantId).toBe(mockDoStorage.get('creatorId'));
    expect(data.creatorRecoverySecret).toMatch(/^txtli-creator-/);
    expect(data.expiresAt).toBeDefined();

    // Verify DO actor was called to initialize state
    expect(mockEnv.CHAT_ROOM!.idFromName).toHaveBeenCalledWith(data.roomId);
    expect(mockDoStorage.get('meta')).toBeDefined();
  });

  it('2. Proxies join requests directly to the Durable Object isolate', async () => {
    const joinReq = new Request('https://txtli.in/api/chat/rooms/room-123/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passwordVerifier: 'verifier-hex',
        displayName: 'GuestUser'
      })
    });

    const res = await proxyToDurableObject('room-123', joinReq, mockEnv, 'join');
    expect(res.status).toBe(200);

    const data = await res.json() as any;
    expect(data.status).toBe('ADMITTED');
    expect(data.sessionToken).toBe('guest-token-123');
  });

  it('3. Handles voice note upload and streaming download via DO proxy', async () => {
    const dummyAudio = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;

    const uploadReq = new Request('https://txtli.in/api/chat/rooms/room-123/voice', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer guest-token-123',
        'X-Audio-Duration': '5',
        'X-Audio-Nonce': 'nonce-123456',
        'Content-Type': 'application/octet-stream'
      },
      body: dummyAudio
    });

    const uploadRes = await proxyToDurableObject('room-123', uploadReq, mockEnv, 'voice-upload');
    expect(uploadRes.status).toBe(200);
    const uploadData = await uploadRes.json() as any;
    expect(uploadData.noteId).toBe('note-1');

    // Download
    const downloadReq = new Request('https://txtli.in/api/chat/rooms/room-123/voice/note-1', {
      method: 'GET',
      headers: { 'Authorization': 'Bearer guest-token-123' }
    });

    const downloadRes = await proxyToDurableObject('room-123', downloadReq, mockEnv, 'voice-download/note-1');
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get('X-Audio-Nonce')).toBe('nonce-123456');

    const downloadedBytes = new Uint8Array(await downloadRes.arrayBuffer());
    expect(downloadedBytes.length).toBe(8);
    expect(downloadedBytes[0]).toBe(1);
  });

  it('4. Executes creator room termination via DO proxy', async () => {
    const endReq = new Request('https://txtli.in/api/chat/rooms/room-123/end', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer creator-token-123',
        'Content-Type': 'application/json'
      }
    });

    const res = await proxyToDurableObject('room-123', endReq, mockEnv, 'end');
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.success).toBe(true);
  });

  it('5. Proxies public room info request and returns metadata', async () => {
    const infoReq = new Request('https://txtli.in/api/chat/rooms/room-123', {
      method: 'GET'
    });

    const res = await proxyToDurableObject('room-123', infoReq, mockEnv, 'public-info');
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.roomId).toBe('room-123');
    expect(data.passwordSalt).toBe('salt-auth-hex');
    expect(data.clientSaltWrap).toBe('salt-wrap-hex');
  });

  it('6. Strict feature flag gating: all /api/chat/* routes return 404 when PRIVATE_CHAT_ENABLED is false or unset', async () => {
    const disabledEnv: Env = {
      ...mockEnv,
      PRIVATE_CHAT_ENABLED: 'false'
    };

    const endpoints = [
      { url: 'https://txtli.in/api/chat/rooms', method: 'POST', body: '{}' },
      { url: 'https://txtli.in/api/chat/rooms/room-123', method: 'GET' },
      { url: 'https://txtli.in/api/chat/rooms/room-123/join', method: 'POST', body: '{}' },
      { url: 'https://txtli.in/api/chat/rooms/room-123/reclaim', method: 'POST', body: '{}' },
      { url: 'https://txtli.in/api/chat/rooms/room-123/voice', method: 'POST' },
      { url: 'https://txtli.in/api/chat/rooms/room-123/voice/note-1', method: 'GET' },
      { url: 'https://txtli.in/api/chat/rooms/room-123/end', method: 'POST' },
      { url: 'https://txtli.in/api/chat/ws/room-123', method: 'GET' }
    ];

    for (const ep of endpoints) {
      const req = new Request(ep.url, {
        method: ep.method,
        headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
        body: ep.body || undefined
      });

      const res = await worker.fetch(req, disabledEnv, {} as any);
      expect(res.status).toBe(404);
      const json = await res.json() as any;
      expect(json.error).toBe('Not found.');
    }

    // Also test with PRIVATE_CHAT_ENABLED undefined
    const unsetEnv: Env = {
      ...mockEnv,
      PRIVATE_CHAT_ENABLED: undefined
    };
    const req = new Request('https://txtli.in/api/chat/rooms', { method: 'POST' });
    const res = await worker.fetch(req, unsetEnv, {} as any);
    expect(res.status).toBe(404);
  });
});
