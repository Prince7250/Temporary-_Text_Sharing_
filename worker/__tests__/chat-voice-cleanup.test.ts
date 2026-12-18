/**
 * Vitest Suite: Voice Note Archival, 12-Scenario R2 Cleanup & Least-Privilege SQL Validation
 * 
 * Verifies all 12 voice note failure and recovery scenarios:
 * 1. Voice-note upload and R2 object creation.
 * 2. Voice-note metadata persistence in DO SQLite.
 * 3. Outbox creation and PostgreSQL archival.
 * 4. Natural room expiration.
 * 5. Direct R2 deletion by the DO alarm.
 * 6. PostgreSQL cleanup sweeper behavior (cleanupExpiredChatRooms).
 * 7. Duplicate cleanup attempts (idempotency).
 * 8. Missing R2 objects (safe no-op).
 * 9. Partial R2 deletion failure (resilience).
 * 10. PostgreSQL connection failure during archival (outbox retention).
 * 11. DO restart and recovery after failed cleanup (alarm re-arming).
 * 12. Retry behavior after expiration (EXPIRED_PENDING_SYNC recovery).
 * 13. 0010_chat_least_privilege_role.sql satisfies all security invariants.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PrivateChatRoom } from '../chat/durable-object';
import { cleanupExpiredChatRooms } from '../chat/cleanup';
import type { Env } from '../types';
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';

let mockPgQueryFail = false;
let mockPgDeleteFail = false;
let mockVoiceRows: Record<string, unknown>[] = [];

vi.mock('pg', () => {
  const mClient = {
    connect: vi.fn().mockImplementation(() => {
      if (mockPgQueryFail) return Promise.reject(new Error('Connection refused'));
      return Promise.resolve(undefined);
    }),
    query: vi.fn().mockImplementation((queryText: string, values: unknown[] = []) => {
      if (mockPgQueryFail) return Promise.reject(new Error('PostgreSQL query failure'));
      if (typeof queryText === 'string') {
        if (queryText.includes('SELECT id FROM public.private_rooms')) {
          return Promise.resolve({ rows: [{ id: 'sweeper-room' }] });
        }
        if (queryText.includes('INSERT INTO public.private_voice_notes')) {
          mockVoiceRows = [];
          for (let i = 0; i < values.length; i += 8) {
            mockVoiceRows.push({ id: values[i], room_id: values[i + 1], sender_id: values[i + 2],
              r2_object_key: values[i + 3], nonce: values[i + 4], duration_seconds: values[i + 5],
              size_bytes: values[i + 6], created_at: values[i + 7] });
          }
        }
        if (queryText.includes('WHERE id = ANY($1::uuid[])')) return Promise.resolve({ rows: mockVoiceRows });
        if (queryText.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
          return Promise.resolve({ rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'wrapped' }] });
        }
        if (queryText.includes('SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE')) {
          return Promise.resolve({ rows: [{ status: 'ACTIVE' }] });
        }
        if (queryText.includes('SELECT room_id, status FROM public.private_participants')) {
          return Promise.resolve({ rows: [] });
        }
        if (queryText.includes('SELECT status FROM public.private_participants')) {
          return Promise.resolve({ rows: [{ status: 'ACTIVE' }] });
        }
        if (queryText.includes('SELECT id, room_id, seq')) {
          return Promise.resolve({ rows: [] });
        }
        if (queryText.includes('SELECT r2_object_key FROM public.private_voice_notes')) {
          return Promise.resolve({ rows: [{ r2_object_key: 'voice/sweeper-room/swept-note-1.enc' }] });
        }
        if (queryText.includes('DELETE FROM public.private_rooms')) {
          if (mockPgDeleteFail) return Promise.reject(new Error('PRIVATE_DELETE_FAILURE'));
          return Promise.resolve({ rowCount: 1 });
        }
      }
      return Promise.resolve({ rows: [] });
    }),
    end: vi.fn().mockResolvedValue(undefined)
  };
  return {
    Client: vi.fn(() => mClient)
  };
});

describe('Voice Note Lifecycle, 12-Scenario Recovery Drill & Security Validation', () => {
  let mockEnv: Env;
  let mockState: any;
  let mockStorage: Map<string, any>;
  let r2DeletedKeys: string[];
  let r2Stored: Map<string, any>;
  let r2DeleteThrows = false;
  let failingKeys: Set<string>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPgQueryFail = false;
    mockPgDeleteFail = false;
    mockVoiceRows = [];
    r2DeleteThrows = false;
    failingKeys = new Set();
    mockStorage = new Map();
    r2DeletedKeys = [];
    r2Stored = new Map();

    mockState = {
      storage: {
        get: vi.fn(async (key: string) => mockStorage.get(key)),
        put: vi.fn(async (key: string, val: any) => mockStorage.set(key, val)),
        delete: vi.fn(async (keys: string | string[]) => {
          const arr = Array.isArray(keys) ? keys : [keys];
          for (const k of arr) mockStorage.delete(k);
        }),
        deleteAll: vi.fn(async () => mockStorage.clear()),
        list: vi.fn(async (opts?: any) => {
          const map = new Map();
          for (const [k, v] of mockStorage.entries()) {
            if (!opts?.prefix || k.startsWith(opts.prefix)) {
              map.set(k, v);
            }
          }
          return map;
        }),
        setAlarm: vi.fn(),
        getAlarm: vi.fn(),
        deleteAlarm: vi.fn(),
        transaction: vi.fn(async (cb: any) => cb({
          get: (k: string) => mockStorage.get(k),
          put: (k: string, v: any) => mockStorage.set(k, v),
          delete: (k: string) => mockStorage.delete(k)
        }))
      },
      blockConcurrencyWhile: vi.fn(async (fn: any) => fn()),
      acceptWebSocket: vi.fn(),
      getWebSockets: vi.fn(() => []),
      getTags: vi.fn(() => [])
    };

    mockEnv = {
      DB: {} as any,
      ASSETS: {} as any,
      PRIVATE_CHAT_ENABLED: 'true',
      CHAT_HYPERDRIVE: {
        connectionString: 'postgresql://chat_app:pass@pooler:6543/postgres'
      } as any,
      VOICE_BUCKET: {
        put: vi.fn(async (key: string, body: ArrayBuffer, opts?: any) => {
          r2Stored.set(key, { body, metadata: opts?.customMetadata });
        }),
        get: vi.fn(async (key: string) => {
          const val = r2Stored.get(key);
          if (!val) return null;
          return {
            body: val.body,
            customMetadata: val.metadata,
            writeHttpMetadata: vi.fn()
          };
        }),
        delete: vi.fn(async (keys: string | string[]) => {
          if (r2DeleteThrows) throw new Error('R2 Network Timeout');
          const arr = Array.isArray(keys) ? keys : [keys];
          for (const k of arr) {
            if (failingKeys.has(k)) {
              throw new Error(`R2 Deletion Failed for key ${k}`);
            }
            r2Stored.delete(k);
            r2DeletedKeys.push(k);
          }
        })
      } as any
    };
  });

  async function initActiveRoom(room: PrivateChatRoom, roomId = 'voice-test-room') {
    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId,
          creatorTokenHash: 'creator-hash-12345678901234567890123456789012',
          creatorRecoveryHash: 'recov-hash-12345678901234567890123456789012',
          passwordVerifierHash: 'verif-hash-12345678901234567890123456789012',
          passwordSalt: '0123456789abcdef0123456789abcdef',
          clientSaltWrap: 'wrap-salt-01',
          joinMode: 'DIRECT',
          maxCapacity: 5,
          expiresAt: Date.now() + 600000,
          createdAt: Date.now(),
          status: 'ACTIVE',
          keyEpoch: 1
        },
        wrappedKey: {
          ciphertext: 'wrapped',
          iv: 'iv-96',
          saltWrap: 'wrap'
        },
        creatorParticipant: {
          id: 'creator-p1',
          roomId,
          displayName: 'Alice',
          role: 'CREATOR',
          sessionTokenHash: 'creator-hash-12345678901234567890123456789012',
          joinedAt: Date.now(),
          status: 'ACTIVE',
          ecdhPublicKey: 'ecdh'
        }
      })
    });
    const res = await room.fetch(initReq);
    expect(res.status).toBe(200);
  }

  // --- Scenario 1 & 2: Upload, R2 Object Creation & DO Storage ---
  it('1. & 2. Voice note upload creates R2 object and persists metadata in DO SQLite storage', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-1-room');

    const token = 'token-alice-123';
    const enc = new TextEncoder();
    const digest = await crypto.subtle.digest('SHA-256', enc.encode(token));
    const tokenHash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');

    mockStorage.set('participant:creator-p1', {
      id: 'creator-p1',
      roomId: 'scenario-1-room',
      displayName: 'Alice',
      role: 'CREATOR',
      sessionTokenHash: tokenHash,
      status: 'ACTIVE'
    });
    (room as any).participants.set('creator-p1', mockStorage.get('participant:creator-p1'));

    const dummyAudio = new Uint8Array([1, 2, 3, 4, 5]);
    const uploadReq = new Request('https://do/internal/voice-upload', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'X-Audio-Duration': '15',
        'X-Audio-Nonce': 'MDEyMzQ1Njc4OWFi'
      },
      body: dummyAudio
    });

    const res = await room.fetch(uploadReq);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.success).toBe(true);
    expect(data.noteId).toBeDefined();

    // 1. R2 object created
    expect(r2Stored.has(`voice/scenario-1-room/${data.noteId}.enc`)).toBe(true);

    // 2. Storage record created
    expect(mockStorage.has(`voice:${data.noteId}`)).toBe(true);

    // 3. Outbox entry queued
    expect(mockStorage.has(`outbox:voice:${data.noteId}`)).toBe(true);
  });

  // --- Scenario 3: Outbox Creation & PostgreSQL Archival ---
  it('3. drainOutboxToPostgres archives voice records to PostgreSQL and cleans outbox:voice', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-3-room');

    mockStorage.set('outbox:voice:note-301', {
      id: 'note-301',
      roomId: 'scenario-3-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-3-room/note-301.enc',
      nonce: 'MDEyMzQ1Njc4OWFi',
      durationSeconds: 10,
      sizeBytes: 1024,
      createdAt: new Date().toISOString()
    });

    const result = await (room as any).drainOutboxToPostgres();
    expect(result).toBe(true);
    expect(mockStorage.has('outbox:voice:note-301')).toBe(false);
  });

  // --- Scenario 4 & 5: Natural Room Expiration & Direct R2 Deletion by DO Alarm ---
  it('4. & 5. Natural room expiration triggers DO alarm and directly deletes R2 voice notes', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-4-room');

    mockStorage.set('voice:note-401', {
      id: 'note-401',
      roomId: 'scenario-4-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-4-room/note-401.enc',
      nonce: 'nonce1',
      durationSeconds: 10,
      sizeBytes: 500,
      createdAt: new Date().toISOString()
    });

    (room as any).meta.expiresAt = Date.now() - 1000;
    await room.alarm();

    expect(r2DeletedKeys).toContain('voice/scenario-4-room/note-401.enc');
    expect(mockStorage.size).toBe(0);
    expect((room as any).meta).toBeNull();
  });

  // --- Scenario 6: PostgreSQL Cleanup Sweeper Behavior ---
  it('6. PostgreSQL cleanup sweeper discovers expired voice notes and deletes them from R2', async () => {
    const stats = await cleanupExpiredChatRooms(mockEnv);

    expect(stats.deletedRooms).toBe(1);
    expect(stats.deletedAudioKeys).toBe(1);
    expect(r2DeletedKeys).toContain('voice/sweeper-room/swept-note-1.enc');
  });

  it('reports missing Chat binding as a skip without using Paste Hyperdrive', async () => {
    const report = vi.fn();
    const result = await cleanupExpiredChatRooms({ ...mockEnv, CHAT_HYPERDRIVE: undefined } as Env, report);
    expect(result).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    expect(report).toHaveBeenCalledWith('skipped', 'dependency_unavailable');
    expect(Client).not.toHaveBeenCalled();
  });

  it('retains SQL metadata when voice keys exist but VOICE_BUCKET is missing', async () => {
    const report = vi.fn();
    const result = await cleanupExpiredChatRooms({ ...mockEnv, VOICE_BUCKET: undefined } as Env, report);
    expect(result).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    expect(report).toHaveBeenCalledWith('partial_failure', 'dependency_unavailable');
    const client = vi.mocked(Client).mock.results[0].value as any;
    expect(client.query.mock.calls.some(([sql]: [string]) => sql.includes('DELETE FROM public.private_rooms'))).toBe(false);
    expect(String(client.query.mock.calls[0][0])).toContain("status IN ('ENDED', 'EXPIRED')");
  });

  it('retries SQL cleanup safely after R2 deletion succeeds', async () => {
    mockPgDeleteFail = true;
    const first = await cleanupExpiredChatRooms(mockEnv);
    expect(first).toEqual({ deletedRooms: 0, deletedAudioKeys: 1 });
    mockPgDeleteFail = false;
    const second = await cleanupExpiredChatRooms(mockEnv);
    expect(second).toEqual({ deletedRooms: 1, deletedAudioKeys: 1 });
    expect(r2DeletedKeys).toEqual([
      'voice/sweeper-room/swept-note-1.enc', 'voice/sweeper-room/swept-note-1.enc'
    ]);
  });

  it('reports caught R2 failure and preserves the no-DB-delete retry path', async () => {
    r2DeleteThrows = true;
    const report = vi.fn();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await cleanupExpiredChatRooms(mockEnv, report);
      expect(result).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
      expect(report).toHaveBeenCalledWith('partial_failure', 'chat_r2_error');
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('R2 Network Timeout');
      const client = vi.mocked(Client).mock.results[0].value as any;
      expect(client.query.mock.calls.some((call: any[]) => String(call[0]).includes('DELETE FROM public.private_rooms'))).toBe(false);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('reports caught PostgreSQL failure without raw errors', async () => {
    mockPgQueryFail = true;
    const report = vi.fn();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await cleanupExpiredChatRooms(mockEnv, report);
      expect(result).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
      expect(report).toHaveBeenCalledWith('partial_failure', 'chat_pg_error');
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('Connection refused');
    } finally {
      errorLog.mockRestore();
    }
  });

  // --- Scenario 7: Duplicate Cleanup Attempts (Idempotency) ---
  it('7. Duplicate cleanup attempts on the same room/keys are completely idempotent', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-7-room');

    mockStorage.set('voice:note-701', {
      id: 'note-701',
      roomId: 'scenario-7-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-7-room/note-701.enc',
      nonce: 'nonce1',
      durationSeconds: 10,
      sizeBytes: 500,
      createdAt: new Date().toISOString()
    });

    await (room as any).cleanupR2VoiceNotes();
    expect(r2DeletedKeys).toContain('voice/scenario-7-room/note-701.enc');

    // Second call: no-op, must not throw
    await expect((room as any).cleanupR2VoiceNotes()).resolves.not.toThrow();
  });

  // --- Scenario 8: Missing R2 Objects (Safe No-Op) ---
  it('8. Deleting missing/already-deleted R2 objects succeeds as a safe no-op', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-8-room');

    mockStorage.set('voice:note-missing', {
      id: 'note-missing',
      roomId: 'scenario-8-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-8-room/non-existent-file.enc',
      nonce: 'nonce',
      durationSeconds: 5,
      sizeBytes: 100,
      createdAt: new Date().toISOString()
    });

    await expect((room as any).cleanupR2VoiceNotes()).resolves.not.toThrow();
    expect(r2DeletedKeys).toContain('voice/scenario-8-room/non-existent-file.enc');
  });

  // --- Scenario 9: Partial R2 Deletion Failure, Durable Tracking & Alarm Re-Arm ---
  it('9a. Partial R2 deletion failure tracks successes/failures separately and retains failed keys durably', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-9a-room');

    // Note 1 will succeed
    mockStorage.set('voice:note-ok', {
      id: 'note-ok',
      roomId: 'scenario-9a-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-9a-room/note-ok.enc'
    });
    // Note 2 will fail
    mockStorage.set('voice:note-fail', {
      id: 'note-fail',
      roomId: 'scenario-9a-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-9a-room/note-fail.enc'
    });

    failingKeys.add('voice/scenario-9a-room/note-fail.enc');

    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await room.cleanupR2VoiceNotes();
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('"event":"voice_r2_delete_failed"'));
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('scenario-9a-room');
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('note-fail.enc');
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('R2 Deletion Failed');
    errorLog.mockRestore();

    expect(result.allSuccess).toBe(false);
    expect(result.totalKeys).toBe(2);
    expect(result.succeededKeys).toContain('voice/scenario-9a-room/note-ok.enc');
    expect(result.failedKeys).toContain('voice/scenario-9a-room/note-fail.enc');

    // Succeeded key is immediately deleted from DO storage
    expect(mockStorage.has('voice:note-ok')).toBe(false);

    // Failed key is safely retained in DO storage for retry!
    expect(mockStorage.has('voice:note-fail')).toBe(true);
  });

  it('9a.1 ignores throwing exception getters and a throwing logger during voice cleanup', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'PRIVATE_ROOM_ID');
    mockStorage.set('voice:PRIVATE_VOICE_ID', {
      id: 'PRIVATE_VOICE_ID', roomId: 'PRIVATE_ROOM_ID', senderId: 'PRIVATE_SENDER_ID',
      r2ObjectKey: 'PRIVATE_R2_KEY', nonce: 'nonce', durationSeconds: 5,
      sizeBytes: 100, createdAt: new Date().toISOString()
    });
    const failure = Object.create(null);
    for (const property of ['message', 'stack', 'cause', 'code']) {
      Object.defineProperty(failure, property, { get() { throw new Error('PRIVATE_TOKEN'); } });
    }
    mockEnv.VOICE_BUCKET!.delete = vi.fn().mockRejectedValue(failure);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('PRIVATE_PASSWORD'); });
    try {
      const result = await room.cleanupR2VoiceNotes();
      expect(result.allSuccess).toBe(false);
      expect(result.failedKeys).toContain('PRIVATE_R2_KEY');
      expect(mockStorage.has('voice:PRIVATE_VOICE_ID')).toBe(true);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('9b. Storage is not deleted while failed R2 keys remain, and DO alarm re-arms for retry', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-9b-room');

    mockStorage.set('voice:note-fail', {
      id: 'note-fail',
      roomId: 'scenario-9b-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-9b-room/note-fail.enc'
    });

    failingKeys.add('voice/scenario-9b-room/note-fail.enc');

    (room as any).meta.expiresAt = Date.now() - 1000;
    await room.alarm();

    // CRITICAL: deleteAll() must NOT have been called
    expect(mockStorage.has('voice:note-fail')).toBe(true);
    expect(mockStorage.get('meta')).not.toBeNull();
    expect(mockStorage.get('meta').status).toBe('EXPIRED_PENDING_SYNC');

    // Alarm must be re-armed for 1 min backoff
    expect(mockState.storage.setAlarm).toHaveBeenCalled();
  });

  it('9c. Successful keys are not unnecessarily retried on subsequent cleanup passes', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-9c-room');

    mockStorage.set('voice:note-ok', {
      id: 'note-ok',
      roomId: 'scenario-9c-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-9c-room/note-ok.enc'
    });
    mockStorage.set('voice:note-fail', {
      id: 'note-fail',
      roomId: 'scenario-9c-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-9c-room/note-fail.enc'
    });

    failingKeys.add('voice/scenario-9c-room/note-fail.enc');

    // Pass 1: note-ok succeeds and is removed; note-fail fails and is retained
    await room.cleanupR2VoiceNotes();
    expect(r2DeletedKeys).toEqual(['voice/scenario-9c-room/note-ok.enc']);

    // Now R2 recovers
    failingKeys.clear();
    r2DeletedKeys = [];

    // Pass 2: only note-fail should be attempted!
    const result2 = await room.cleanupR2VoiceNotes();
    expect(result2.allSuccess).toBe(true);
    expect(result2.totalKeys).toBe(1);
    expect(result2.succeededKeys).toEqual(['voice/scenario-9c-room/note-fail.enc']);
    expect(r2DeletedKeys).toEqual(['voice/scenario-9c-room/note-fail.enc']);
    expect(mockStorage.has('voice:note-fail')).toBe(false);
  });

  it('9d. DO isolate restart detects pending voice cleanup and re-arms alarm even when outbox is already drained', async () => {
    const meta = {
      roomId: 'scenario-9d-room',
      creatorTokenHash: 'hash',
      creatorRecoveryHash: 'recov',
      passwordVerifierHash: 'verif',
      passwordSalt: 'salt',
      clientSaltWrap: 'wrap',
      joinMode: 'DIRECT',
      maxCapacity: 5,
      expiresAt: Date.now() - 10000,
      createdAt: Date.now() - 60000,
      status: 'EXPIRED_PENDING_SYNC',
      keyEpoch: 1
    };
    mockStorage.set('meta', meta);
    mockStorage.set('outbox_drained', true); // Outbox already drained!
    mockStorage.set('voice:note-pending-restart', {
      id: 'note-pending-restart',
      roomId: 'scenario-9d-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-9d-room/note-pending-restart.enc'
    });

    // Simulating isolate crash and restart
    new PrivateChatRoom(mockState, mockEnv);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Alarm MUST be re-armed to retry R2 voice cleanup
    expect(mockState.storage.setAlarm).toHaveBeenCalled();
  });

  it('9e. Eventually all R2 deletions succeed and storage is completely purged', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-9e-room');

    mockStorage.set('voice:note-eventual', {
      id: 'note-eventual',
      roomId: 'scenario-9e-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-9e-room/note-eventual.enc'
    });

    (room as any).meta.expiresAt = Date.now() - 1000;
    await room.alarm();

    expect(r2DeletedKeys).toContain('voice/scenario-9e-room/note-eventual.enc');
    expect(mockStorage.size).toBe(0);
    expect((room as any).meta).toBeNull();
  });

  // --- Scenario 10: PostgreSQL Connection Failure During Archival ---
  it('10. PostgreSQL connection failure during archival retains outbox:voice entries without data loss', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-10-room');

    mockStorage.set('outbox:voice:note-1001', {
      id: 'note-1001',
      roomId: 'scenario-10-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-10-room/note-1001.enc',
      nonce: 'nonce',
      durationSeconds: 5,
      sizeBytes: 100,
      createdAt: new Date().toISOString()
    });

    mockPgQueryFail = true;

    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await (room as any).drainOutboxToPostgres();
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('"event":"outbox_pg_sync_failed"'));
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('Connection refused');
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('scenario-10-room');
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('note-1001');
    errorLog.mockRestore();
    expect(result).toBe(false);

    // CRITICAL: outbox:voice entry is preserved for retry
    expect(mockStorage.has('outbox:voice:note-1001')).toBe(true);
  });

  // --- Scenario 11: DO Restart & Recovery After Failed Cleanup ---
  it('11. DO isolate restart re-arms alarm when uncommitted voice notes exist', async () => {
    const meta = {
      roomId: 'scenario-11-room',
      creatorTokenHash: 'hash',
      creatorRecoveryHash: 'recov',
      passwordVerifierHash: 'verif',
      passwordSalt: 'salt',
      clientSaltWrap: 'wrap',
      joinMode: 'DIRECT',
      maxCapacity: 5,
      expiresAt: Date.now() + 600000,
      createdAt: Date.now(),
      status: 'EXPIRED_PENDING_SYNC',
      keyEpoch: 1
    };
    mockStorage.set('meta', meta);
    mockStorage.set('outbox_drained', false);
    mockStorage.set('outbox:voice:note-1101', {
      id: 'note-1101',
      roomId: 'scenario-11-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-11-room/note-1101.enc'
    });

    // Instantiate new DO (simulating isolate restart)
    new PrivateChatRoom(mockState, mockEnv);
    // Allow microtasks in blockConcurrencyWhile to settle
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Alarm must be re-armed for backoff retry
    expect(mockState.storage.setAlarm).toHaveBeenCalled();
  });

  // --- Scenario 12: Retry Behavior After Expiration ---
  it('12. In EXPIRED_PENDING_SYNC state, successful outbox drain wipes storage and purges R2 audio', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initActiveRoom(room, 'scenario-12-room');

    (room as any).meta.status = 'EXPIRED_PENDING_SYNC';
    (room as any).outboxDrained = false;

    mockStorage.set('voice:note-1201', {
      id: 'note-1201',
      roomId: 'scenario-12-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-12-room/note-1201.enc',
      nonce: 'fixture-nonce',
      durationSeconds: 1,
      sizeBytes: 16,
      createdAt: new Date().toISOString()
    });
    mockStorage.set('outbox:voice:note-1201', {
      id: 'note-1201',
      roomId: 'scenario-12-room',
      senderId: 'creator-p1',
      r2ObjectKey: 'voice/scenario-12-room/note-1201.enc',
      nonce: 'fixture-nonce',
      durationSeconds: 1,
      sizeBytes: 16,
      createdAt: new Date().toISOString()
    });

    await room.alarm();

    expect(r2DeletedKeys).toContain('voice/scenario-12-room/note-1201.enc');
    expect(mockStorage.size).toBe(0);
    expect((room as any).meta).toBeNull();
  });

  // --- Scenario 13: 0010 Least-Privilege Migration Security Assertions ---
  it('13. 0010_chat_least_privilege_role.sql satisfies all revised security and append-only invariants', () => {
    const migrationPath = path.resolve(__dirname, '../../migrations/supabase/0010_chat_least_privilege_role.sql');
    expect(fs.existsSync(migrationPath)).toBe(true);

    const sql = fs.readFileSync(migrationPath, 'utf8');

    // 1. Mandatory least-privilege checks
    expect(sql).toContain('NOSUPERUSER');
    expect(sql).toContain('NOCREATEDB');
    expect(sql).toContain('NOCREATEROLE');
    expect(sql).toContain('NOBYPASSRLS');
    expect(sql).toContain('REVOKE CREATE ON SCHEMA public FROM txtli_chat_app');
    expect(sql).toContain('REVOKE ALL ON TABLE public.pastes FROM txtli_chat_app');

    // 2. Default Privileges Hardening (covering postgres migration owner)
    expect(sql).toContain('ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM txtli_chat_app');
    expect(sql).toContain('ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM txtli_chat_app');
    expect(sql).toContain('ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON ROUTINES FROM txtli_chat_app');

    // 3. Table CRUD and column-level UPDATE permissions (Stage 24D hardened)
    expect(sql).toContain('GRANT SELECT, INSERT, DELETE ON TABLE public.private_rooms TO txtli_chat_app');
    expect(sql).toContain('REVOKE UPDATE ON TABLE public.private_rooms FROM txtli_chat_app');
    expect(sql).toContain('GRANT UPDATE (status, join_mode, wrapped_room_key) ON TABLE public.private_rooms TO txtli_chat_app');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.private_participants TO txtli_chat_app');
    expect(sql).toContain('REVOKE UPDATE, DELETE ON TABLE public.private_participants FROM txtli_chat_app');
    expect(sql).toContain('GRANT UPDATE (status) ON TABLE public.private_participants TO txtli_chat_app');

    // 4. Strictly append-only: SELECT and INSERT only on messages and voice notes
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.private_messages TO txtli_chat_app');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.private_voice_notes TO txtli_chat_app');

    // 5. Strict UPDATE and direct DELETE prohibition
    expect(sql).not.toMatch(/GRANT\s+[^;]*UPDATE[^;]*ON\s+TABLE\s+public\.private_messages/i);
    expect(sql).not.toMatch(/GRANT\s+[^;]*UPDATE[^;]*ON\s+TABLE\s+public\.private_voice_notes/i);
    expect(sql).not.toMatch(/GRANT\s+[^;]*DELETE[^;]*ON\s+TABLE\s+public\.private_messages/i);
    expect(sql).not.toMatch(/GRANT\s+[^;]*DELETE[^;]*ON\s+TABLE\s+public\.private_voice_notes/i);
    expect(sql).not.toMatch(/GRANT\s+[^;]*DELETE[^;]*ON\s+TABLE\s+public\.private_participants/i);

    // 6. RLS Delete Gate for rooms (expires_at < NOW())
    expect(sql).toContain('CREATE POLICY chat_app_rooms_delete_policy ON public.private_rooms');
    expect(sql).toContain('USING (expires_at < NOW())');

    // 7. Verify no DELETE policy exists for participants, messages, or voice notes
    expect(sql).not.toMatch(/CREATE\s+POLICY\s+[^;]*DELETE\s+ON\s+public\.private_participants/i);
    expect(sql).not.toMatch(/CREATE\s+POLICY\s+[^;]*DELETE\s+ON\s+public\.private_messages/i);
    expect(sql).not.toMatch(/CREATE\s+POLICY\s+[^;]*DELETE\s+ON\s+public\.private_voice_notes/i);
    expect(sql).not.toMatch(/CREATE\s+POLICY\s+[^;]*UPDATE\s+ON\s+public\.private_messages/i);
    expect(sql).not.toMatch(/CREATE\s+POLICY\s+[^;]*UPDATE\s+ON\s+public\.private_voice_notes/i);
  });
});
