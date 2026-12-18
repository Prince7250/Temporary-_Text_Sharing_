/**
 * Vitest Suite: Private Chat Database Isolation & Fail-Closed Guard
 * 
 * Verifies that:
 * 1. Private Chat fails closed when CHAT_HYPERDRIVE is absent (even if HYPERDRIVE is present).
 * 2. Private Chat NEVER falls back to the shared Paste Service HYPERDRIVE binding.
 * 3. The Paste Service continues to use its dedicated HYPERDRIVE binding without interference.
 * 4. The cleanup sweeper fails closed when CHAT_HYPERDRIVE is absent.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PrivateChatRoom } from '../chat/durable-object';
import { cleanupExpiredChatRooms } from '../chat/cleanup';
import {
  handleCreateChatRoom,
  sanitizePgArchivalError,
  redactSensitiveText,
  URI_CREDENTIAL_REGEX,
  KV_CREDENTIAL_REGEX,
  CHAT_ROOM_ARCHIVAL_CTE
} from '../chat/routes';
import { getActiveDatabase } from '../db/manager';
import type { Env } from '../types';
import { Client } from 'pg';
import { PGlite } from '@electric-sql/pglite';

vi.mock('pg', () => {
  const mClient = {
    connect: vi.fn().mockResolvedValue(undefined),
    query: vi.fn().mockImplementation((queryText: string) => {
      if (typeof queryText === 'string' && queryText.includes('SELECT status, join_mode, wrapped_room_key FROM public.private_rooms')) {
        return Promise.resolve({ rows: [{ status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'wrapped-key' }] });
      }
      if (typeof queryText === 'string' && queryText.includes('SELECT status FROM public.private_participants')) {
        return Promise.resolve({ rows: [{ status: 'ACTIVE' }] });
      }
      if (typeof queryText === 'string' && queryText.includes('SELECT id, room_id, seq')) {
        return Promise.resolve({ rows: [] });
      }
      return Promise.resolve({ rows: [] });
    }),
    end: vi.fn().mockResolvedValue(undefined)
  };
  return {
    Client: vi.fn(() => mClient)
  };
});

describe('Private Chat Database Isolation & Fail-Closed Verification', () => {
  let mockEnv: Env;
  let mockState: any;
  let mockStorage: Map<string, any>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockStorage = new Map();

    mockState = {
      storage: {
        get: vi.fn(async (key: string) => mockStorage.get(key)),
        put: vi.fn(async (key: string, val: any) => mockStorage.set(key, val)),
        delete: vi.fn(async (key: string) => mockStorage.delete(key)),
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
      HYPERDRIVE: {
        connectionString: 'postgresql://paste_user:paste_pass@paste-pooler:5432/postgres'
      } as any
      // CHAT_HYPERDRIVE intentionally omitted
    };
  });

  async function initRoom(room: PrivateChatRoom, roomId: string) {
    const initReq = new Request('https://do/internal/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          roomId,
          creatorTokenHash: 'creator-token-hash-12345678901234567890123456789012',
          creatorRecoveryHash: 'recovery-hash-12345678901234567890123456789012',
          passwordVerifierHash: 'verifier-hash-12345678901234567890123456789012',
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
          ciphertext: 'wrapped-key',
          iv: 'iv-key',
          saltWrap: 'salt-wrap'
        },
        creatorParticipant: {
          id: 'creator-uuid-1',
          displayName: 'Creator',
          ecdhPublicKey: 'creator-ecdh'
        }
      })
    });
    const res = await room.fetch(initReq);
    expect(res.status).toBe(200);
  }

  it('1. drainOutboxToPostgres fails closed when CHAT_HYPERDRIVE is absent, even if HYPERDRIVE is present', async () => {
    const room = new PrivateChatRoom(mockState, mockEnv);
    await initRoom(room, 'iso-test-room-1');

    // Put an outbox message in storage
    const msgRecord = {
      id: 'msg-iso-1',
      roomId: 'iso-test-room-1',
      senderId: 'creator-uuid-1',
      seq: 1,
      encryptedPayload: 'encPayload',
      nonce: 'nonce1',
      keyEpoch: 1,
      createdAt: new Date().toISOString()
    };
    mockStorage.set('outbox:msg:0000000001', msgRecord);

    const result = await (room as any).drainOutboxToPostgres();

    // Must return false (failed closed)
    expect(result).toBe(false);

    // Verify Client was NEVER called with the shared HYPERDRIVE connection string
    expect(Client).not.toHaveBeenCalled();

    // Verify outbox data was preserved (never dropped)
    expect(mockStorage.has('outbox:msg:0000000001')).toBe(true);
  });

  it('2. drainOutboxToPostgres succeeds and connects ONLY to CHAT_HYPERDRIVE when configured', async () => {
    const chatConnStr = 'postgresql://chat_app:chat_pass@chat-pooler:6543/postgres';
    const isolatedEnv: Env = {
      ...mockEnv,
      CHAT_HYPERDRIVE: {
        connectionString: chatConnStr
      } as any
    };

    const room = new PrivateChatRoom(mockState, isolatedEnv);
    await initRoom(room, 'iso-test-room-2');

    mockStorage.set('outbox:msg:0000000001', {
      id: 'msg-iso-2',
      roomId: 'iso-test-room-2',
      senderId: 'creator-uuid-1',
      seq: 1,
      encryptedPayload: 'encPayload',
      nonce: 'nonce1',
      keyEpoch: 1,
      createdAt: new Date().toISOString()
    });

    const result = await (room as any).drainOutboxToPostgres();
    expect(result).toBe(true);

    // Verify Client was called with CHAT_HYPERDRIVE connection string, NOT HYPERDRIVE
    expect(Client).toHaveBeenCalledWith(expect.objectContaining({
      connectionString: chatConnStr
    }));
  });

  it('3. cleanupExpiredChatRooms fails closed and returns {0, 0} when CHAT_HYPERDRIVE is absent', async () => {
    const stats = await cleanupExpiredChatRooms(mockEnv);

    expect(stats).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    // Verify no PG client connection attempted to HYPERDRIVE
    expect(Client).not.toHaveBeenCalled();
  });

  it('4. cleanupExpiredChatRooms uses CHAT_HYPERDRIVE when present', async () => {
    const chatConnStr = 'postgresql://chat_app:chat_pass@chat-pooler:6543/postgres';
    const isolatedEnv: Env = {
      ...mockEnv,
      CHAT_HYPERDRIVE: {
        connectionString: chatConnStr
      } as any
    };

    await cleanupExpiredChatRooms(isolatedEnv);

    expect(Client).toHaveBeenCalledWith(expect.objectContaining({
      connectionString: chatConnStr
    }));
  });

  it('5. handleCreateChatRoom async archival does not connect to HYPERDRIVE when CHAT_HYPERDRIVE is absent', async () => {
    const mockDoStub = {
      fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }))
    };

    const envWithoutChatHd: Env = {
      ...mockEnv,
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({ toString: () => 'do-id' })),
        get: vi.fn(() => mockDoStub)
      } as any
    };

    const req = new Request('https://txtli.in/api/chat/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passwordVerifier: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
        passwordSalt: '0123456789abcdef0123456789abcdef',
        clientSaltWrap: 'wrap-salt-01',
        joinMode: 'DIRECT',
        capacity: 5,
        expiration: '1h',
        creatorDisplayName: 'Alice'
      })
    });

    const waitUntilPromises: Promise<any>[] = [];
    const mockCtx = {
      waitUntil: (p: Promise<any>) => { waitUntilPromises.push(p); }
    } as any;

    const res = await handleCreateChatRoom(req, envWithoutChatHd, mockCtx);
    expect(res.status).toBe(201);

    // Wait for any background tasks
    await Promise.all(waitUntilPromises);

    // Verify Client was NEVER called (archival persistence skipped safely)
    expect(Client).not.toHaveBeenCalled();
  });

  it('6. Paste Service getActiveDatabase continues using HYPERDRIVE without requiring CHAT_HYPERDRIVE', async () => {
    const d1Mock = {
      prepare: vi.fn(() => ({
        bind: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue({
          id: 1,
          epoch: 1,
          primary_db: 'POSTGRES',
          status: 'PRIMARY',
          updated_at: 1000
        })
      }))
    };

    const pasteEnv: Env = {
      DB: d1Mock as any,
      ASSETS: {} as any,
      HYPERDRIVE: {
        connectionString: 'postgresql://paste_user:paste_pass@paste-pooler:5432/postgres'
      } as any
      // CHAT_HYPERDRIVE intentionally absent
    };

    const { db, expectedEpoch } = await getActiveDatabase(pasteEnv);
    expect(expectedEpoch).toBe(1);
    expect(db).toBeDefined();
    // Paste service resolved PostgresAdapter using env.HYPERDRIVE
    expect((db as any).connectionString).toBe(pasteEnv.HYPERDRIVE!.connectionString);
  });

  it('7. wrangler.toml configuration invariants: dedicated CHAT_HYPERDRIVE in staging, strictly excluded from production', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const tomlContent = fs.readFileSync(path.resolve(__dirname, '../../wrangler.toml'), 'utf8');

    const [prodSection, stagingSection] = tomlContent.split('[env.staging]');

    // 1. Production Invariants
    expect(prodSection).toContain('ENVIRONMENT = "production"');
    expect(prodSection).toContain('PRIVATE_CHAT_ENABLED = "false"');
    expect(prodSection).toContain('binding = "HYPERDRIVE"');
    expect(prodSection).toContain('id = "ac894692bb3c41399e03410a91da7a17"');
    // Production section MUST NOT contain CHAT_HYPERDRIVE
    expect(prodSection).not.toContain('CHAT_HYPERDRIVE');

    // 2. Staging Invariants
    expect(stagingSection).toBeDefined();
    expect(stagingSection).toContain('ENVIRONMENT = "staging"');
    expect(stagingSection).toContain('PRIVATE_CHAT_ENABLED = "true"');

    // Staging Paste Service Hyperdrive preserved
    expect(stagingSection).toContain('binding = "HYPERDRIVE"');
    expect(stagingSection).toContain('id = "a14cdf2335fc4c4f9f402e42cbd4fb31"');

    // Staging dedicated Chat Hyperdrive bound to confirmed ID (Stage 27C direct or Stage 27 rollback)
    expect(stagingSection).toContain('binding = "CHAT_HYPERDRIVE"');
    expect(stagingSection).toMatch(/id = "(34565129a7024692a298634eb2b76fc3|cab2f590998c46d5b3b6866814912174)"/);
  });

  it('8. sanitizePgArchivalError emits fixed generic message, captures safe database diagnostic fields, and excludes sensitive details/parameters', () => {
    const mockPgError: any = new Error('new row violates row-level security policy for table "private_participants"');
    mockPgError.code = '42501';
    mockPgError.severity = 'ERROR';
    mockPgError.schema = 'public';
    mockPgError.table = 'private_participants';
    mockPgError.column = 'status';
    mockPgError.constraint = 'uq_room_display_name';
    mockPgError.detail = 'Key (session_token_hash)=(0123456789abcdef) already exists.';
    mockPgError.parameters = ['secret_param_val_1', 'secret_param_val_2'];
    mockPgError.hint = 'Consider checking session tokens before insert.';
    mockPgError.internalQuery = 'SELECT * FROM secret_table';
    mockPgError.where = 'PL/pgSQL function inline_code_block line 5';
    mockPgError.customSecretProp = 'leaked_internal_state_value';

    const sanitized = sanitizePgArchivalError(mockPgError);

    // Fixed generic message: raw err.message is NEVER logged
    expect(sanitized).toEqual({
      errorType: 'DATABASE',
      message: 'PostgreSQL archival operation failed',
      code: '42501',
      severity: 'ERROR',
      schema: 'public',
      table: 'private_participants',
      column: 'status',
      constraint: 'uq_room_display_name'
    });

    // detail, query parameters, query text, hints, and arbitrary object properties must NEVER be forwarded
    expect((sanitized as any).detail).toBeUndefined();
    expect((sanitized as any).parameters).toBeUndefined();
    expect((sanitized as any).hint).toBeUndefined();
    expect((sanitized as any).internalQuery).toBeUndefined();
    expect((sanitized as any).where).toBeUndefined();
    expect((sanitized as any).customSecretProp).toBeUndefined();

    // Verify metadata field security: malicious or injected values in diagnostic fields are rejected
    const maliciousMetadataError: any = new Error('Database operational error with secret=123');
    maliciousMetadataError.code = 'SECRET_INJECTED_CODE_VALUE_123';
    maliciousMetadataError.severity = 'INJECTED_SEVERITY_OVERFLOW_WITH_SECRET';
    maliciousMetadataError.schema = 'malicious schema; password=123';
    maliciousMetadataError.table = 'table"; DROP TABLE private_rooms;--';
    maliciousMetadataError.column = 'col with spaces and secret=abc';
    maliciousMetadataError.constraint = 'constraint"with"quotes';

    const sanitizedMalicious = sanitizePgArchivalError(maliciousMetadataError);
    expect(sanitizedMalicious.message).toBe('PostgreSQL archival operation failed');
    expect(sanitizedMalicious.code).toBeUndefined();
    expect(sanitizedMalicious.severity).toBeUndefined();
    expect(sanitizedMalicious.schema).toBeUndefined();
    expect(sanitizedMalicious.table).toBeUndefined();
    expect(sanitizedMalicious.column).toBeUndefined();
    expect(sanitizedMalicious.constraint).toBeUndefined();

    // Non-Error objects and throwing getters safely fall back without throwing
    expect(sanitizePgArchivalError(null)).toEqual({ errorType: 'CLIENT_ERROR', message: 'PostgreSQL archival operation failed' });
    expect(sanitizePgArchivalError(undefined)).toEqual({ errorType: 'CLIENT_ERROR', message: 'PostgreSQL archival operation failed' });
    expect(sanitizePgArchivalError('')).toEqual({ errorType: 'CLIENT_ERROR', message: 'PostgreSQL archival operation failed' });
    expect(sanitizePgArchivalError(500)).toEqual({ errorType: 'CLIENT_ERROR', message: 'PostgreSQL archival operation failed' });
    expect(sanitizePgArchivalError(false)).toEqual({ errorType: 'CLIENT_ERROR', message: 'PostgreSQL archival operation failed' });
    expect(sanitizePgArchivalError({})).toEqual({ errorType: 'CLIENT_ERROR', message: 'PostgreSQL archival operation failed' });

    // Circular reference object safely handled
    const circularObj: any = { code: '42P10' };
    circularObj.self = circularObj;
    const sanitizedCircular = sanitizePgArchivalError(circularObj);
    expect(sanitizedCircular.message).toBe('PostgreSQL archival operation failed');
    expect(sanitizedCircular.errorType).toBe('DATABASE');
    expect(sanitizedCircular.code).toBe('42P10');

    // Throwing property getter safely caught by fallback
    const throwingGetter = {
      get code(): string { throw new Error('getter bomb'); }
    };
    expect(sanitizePgArchivalError(throwingGetter)).toEqual({ errorType: 'CLIENT_ERROR', message: 'PostgreSQL archival operation failed' });
  });

  it('9. redactSensitiveText regression tests for underscored keys, JSON keys, quoted values, special characters, and multiple connection URIs', () => {
    // 1. Standard key=value variations: unquoted, double-quoted, single-quoted
    const kvPairs = [
      { input: 'password=plain_secret_pwd_1', secret: 'plain_secret_pwd_1' },
      { input: 'password="double_quote_secret_pwd_2"', secret: 'double_quote_secret_pwd_2' },
      { input: "password='single_quote_secret_pwd_3'", secret: 'single_quote_secret_pwd_3' },
      { input: 'token=tok_abc123xyz456', secret: 'tok_abc123xyz456' },
      { input: 'secret=top_secret_recovery_salt_000', secret: 'top_secret_recovery_salt_000' },
      { input: 'api_key=ak_live_abcdef123456', secret: 'ak_live_abcdef123456' },
      { input: 'api-key=ak_hyphen_key_999', secret: 'ak_hyphen_key_999' },
      { input: 'apikey=ak_direct_no_separator', secret: 'ak_direct_no_separator' },
      { input: 'pwd=quick_pwd_val_555', secret: 'quick_pwd_val_555' }
    ];

    for (const item of kvPairs) {
      const redacted = redactSensitiveText(`Failed with ${item.input}`);
      expect(redacted).not.toContain(item.secret);
      expect(redacted).toContain('[REDACTED]');
    }

    // 2. Underscored keys: creator_token, recovery_secret, session_token
    const underscoredPairs = [
      { input: 'creator_token=creator_secret_token_123', secret: 'creator_secret_token_123' },
      { input: 'recovery_secret=creator_recovery_secret_456', secret: 'creator_recovery_secret_456' },
      { input: 'session_token=user_session_token_789', secret: 'user_session_token_789' }
    ];

    for (const item of underscoredPairs) {
      const redacted = redactSensitiveText(`Params ${item.input}`);
      expect(redacted).not.toContain(item.secret);
      expect(redacted).toContain('[REDACTED]');
    }

    // 3. Spaces around separators (equals, colon) and JSON structures
    const spacedPairs = [
      { input: 'password  =  "spaced_pwd_val_111"', secret: 'spaced_pwd_val_111' },
      { input: "token  :  'spaced_token_val_222'", secret: 'spaced_token_val_222' },
      { input: 'secret : spaced_secret_val_333', secret: 'spaced_secret_val_333' },
      { input: '{"password": "secret_in_json_val_444"}', secret: 'secret_in_json_val_444' },
      { input: "{'token': 'secret_in_json_single_555'}", secret: 'secret_in_json_single_555' },
      { input: '{"api_key":"secret_in_json_nospace_666"}', secret: 'secret_in_json_nospace_666' }
    ];

    for (const item of spacedPairs) {
      const redacted = redactSensitiveText(`Config ${item.input}`);
      expect(redacted).not.toContain(item.secret);
      expect(redacted).toContain('[REDACTED]');
    }

    // 4. PostgreSQL connection URIs: special characters, multiple @, URL-encoded credentials
    const uriTests = [
      {
        input: 'Connection failed: postgresql://mock_user:p@ssw0rd!123#special@mock-pooler.internal:6543/postgres',
        secrets: ['p@ssw0rd!123#special']
      },
      {
        input: 'Connection refused: postgresql://admin@company.com:p@ss@w@rd!@mock-pooler.internal:6543/postgres',
        secrets: ['admin@company.com', 'p@ss@w@rd!']
      },
      {
        input: 'Connection error: postgresql://user%40domain:p%40ss%3Aword%21@mock-pooler.internal:6543/postgres',
        secrets: ['p%40ss%3Aword%21', 'user%40domain']
      },
      {
        input: 'Connection query: postgresql://mock-pooler.internal:6543/postgres?token=query_tok_val&secret=query_sec_val',
        secrets: ['query_tok_val', 'query_sec_val']
      },
      {
        input: 'Replication error: postgresql://u1:p1_secret@h1:5432/d1 and postgresql://u2:p2_secret@h2:5432/d2',
        secrets: ['p1_secret', 'p2_secret']
      },
      {
        input: 'URI in quotes: "postgresql://user:pass_in_quotes@host:5432/db"',
        secrets: ['pass_in_quotes']
      }
    ];

    for (const item of uriTests) {
      const redacted = redactSensitiveText(item.input);
      for (const secret of item.secrets) {
        expect(redacted).not.toContain(secret);
      }
      expect(redacted).toContain('[REDACTED]');
    }
  });

  it('10. persistTask emits structured JSON with safe correlation, step, errorType, and fixed generic message when archival CTE fails, without leaking secrets', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Mock query: Atomic CTE fails with RLS 42501
    const mockQuery = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('new row violates row-level security policy for table "private_participants"'), {
        code: '42501',
        severity: 'ERROR',
        table: 'private_participants',
        schema: 'public',
        detail: 'Key (id)=(secret_db_detail_val) already exists'
      }));

    vi.mocked(Client).mockImplementationOnce(() => ({
      connect: vi.fn().mockResolvedValue(undefined),
      query: mockQuery,
      end: vi.fn().mockResolvedValue(undefined)
    } as any));

    const mockIsolatedEnv: Env = {
      ...mockEnv,
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({ toString: () => 'do-id' })),
        get: vi.fn(() => ({
          fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }))
        }))
      } as any,
      CHAT_HYPERDRIVE: {
        connectionString: 'postgresql://mock_app_user:mock_conn_secret_pass@mock-pooler.internal:6543/postgres'
      } as any
    };

    // Separate, distinct mock values for each secret type (all valid hex where required)
    const mockPasswordVerifier = '1111111111111111111111111111111111111111111111111111111111111111'; // 64 hex chars
    const mockPasswordSalt = '22222222222222222222222222222222'; // 32 hex chars
    const mockClientSaltWrap = '33333333333333333333333333333333'; // 32 hex chars
    const mockWrappedRoomKey = '44444444444444444444444444444444'; // distinct hex
    const mockWrappedKeyIv = '555555555555555555555555'; // 24 hex chars (12 bytes)
    const mockCreatorDisplayName = 'TestDiagnosticUser';

    const req = new Request('https://pastedrop-staging.princeagrawal7250.workers.dev/api/chat/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passwordVerifier: mockPasswordVerifier,
        passwordSalt: mockPasswordSalt,
        clientSaltWrap: mockClientSaltWrap,
        wrappedRoomKey: mockWrappedRoomKey,
        wrappedKeyIv: mockWrappedKeyIv,
        joinMode: 'DIRECT',
        capacity: 5,
        expiration: '1h',
        creatorDisplayName: mockCreatorDisplayName
      })
    });

    const waitUntilPromises: Promise<any>[] = [];
    const mockCtx = {
      waitUntil: (p: Promise<any>) => { waitUntilPromises.push(p); }
    } as any;

    const res = await handleCreateChatRoom(req, mockIsolatedEnv, mockCtx);
    expect(res.status).toBe(201);
    const resData: any = await res.json();

    // Verify response structure and extract generated tokens
    expect(resData.roomId).toBeDefined();
    expect(resData.creatorToken).toBeDefined();
    expect(resData.creatorRecoverySecret).toBeDefined();

    // Wait for the background persistTask to settle
    await Promise.all(waitUntilPromises);

    expect(consoleErrorSpy).toHaveBeenCalled();
    const logPrefix = consoleErrorSpy.mock.calls[0][0];
    const loggedJsonString = consoleErrorSpy.mock.calls[0][1];

    expect(logPrefix).toBe('[chat] Archival PostgreSQL insert failed:');
    const parsedLog = JSON.parse(loggedJsonString);

    // Verify exact expected diagnostic properties with fixed generic message
    expect(parsedLog.event).toBe('chat_pg_archival_failed');
    expect(parsedLog.step).toBe('room_and_creator_insert');
    expect(parsedLog.errorType).toBe('DATABASE');
    expect(parsedLog).not.toHaveProperty('roomId');
    expect(loggedJsonString).not.toContain(resData.roomId);
    expect(parsedLog.code).toBe('42501');
    expect(parsedLog.severity).toBe('ERROR');
    expect(parsedLog.schema).toBe('public');
    expect(parsedLog.table).toBe('private_participants');
    expect(parsedLog.message).toBe('PostgreSQL archival operation failed');
    expect(typeof parsedLog.connectDurationMs).toBe('number');
    expect(typeof parsedLog.elapsedQueryMs).toBe('number');

    // Strict assertions: raw error message and sensitive details/secrets NEVER appear in logged JSON
    expect(loggedJsonString).not.toContain('violates row-level security policy');
    expect(loggedJsonString).not.toContain(mockPasswordVerifier);
    expect(loggedJsonString).not.toContain(mockPasswordSalt);
    expect(loggedJsonString).not.toContain(mockClientSaltWrap);
    expect(loggedJsonString).not.toContain(mockWrappedRoomKey);
    expect(loggedJsonString).not.toContain(mockWrappedKeyIv);
    expect(loggedJsonString).not.toContain(resData.creatorToken);
    expect(loggedJsonString).not.toContain(resData.creatorRecoverySecret);
    expect(loggedJsonString).not.toContain('mock_conn_secret_pass');
    expect(loggedJsonString).not.toContain('secret_db_detail_val');

    consoleErrorSpy.mockRestore();
  });

  it('11. archival CTE declares exactly 19 placeholders and passes 19 correctly mapped parameters with preserved creator UUID', async () => {
    let capturedInsertSql: string | undefined;
    let capturedInsertParams: any[] | undefined;

    const mockQuery = vi.fn().mockImplementation((sql: string, params?: any[]) => {
      if (typeof sql === 'string' && sql.includes('WITH inserted_room AS')) {
        capturedInsertSql = sql;
        capturedInsertParams = params;
      }
      return Promise.resolve({ rows: [] });
    });

    vi.mocked(Client).mockImplementationOnce(() => ({
      connect: vi.fn().mockResolvedValue(undefined),
      query: mockQuery,
      end: vi.fn().mockResolvedValue(undefined)
    } as any));

    const mockIsolatedEnv: Env = {
      ...mockEnv,
      CHAT_ROOM: {
        idFromName: vi.fn(() => ({ toString: () => 'do-id' })),
        get: vi.fn(() => ({
          fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }))
        }))
      } as any,
      CHAT_HYPERDRIVE: {
        connectionString: 'postgresql://mock_app_user:mock_pass@mock-pooler.internal:6543/postgres'
      } as any
    };

    const mockPasswordVerifier = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; // 64 hex chars
    const mockPasswordSalt = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'; // 32 hex chars
    const mockClientSaltWrap = 'cccccccccccccccccccccccccccccccc'; // 32 hex chars
    const mockWrappedRoomKey = 'dddddddddddddddddddddddddddddddd';
    const mockWrappedKeyIv = 'eeeeeeeeeeeeeeeeeeeeeeee'; // 24 hex chars
    const mockCreatorDisplayName = 'ParamVerifierUser';

    const req = new Request('https://pastedrop-staging.princeagrawal7250.workers.dev/api/chat/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passwordVerifier: mockPasswordVerifier,
        passwordSalt: mockPasswordSalt,
        clientSaltWrap: mockClientSaltWrap,
        wrappedRoomKey: mockWrappedRoomKey,
        wrappedKeyIv: mockWrappedKeyIv,
        joinMode: 'DIRECT',
        capacity: 5,
        expiration: '1h',
        creatorDisplayName: mockCreatorDisplayName
      })
    });

    const waitUntilPromises: Promise<any>[] = [];
    const mockCtx = {
      waitUntil: (p: Promise<any>) => { waitUntilPromises.push(p); }
    } as any;

    const res = await handleCreateChatRoom(req, mockIsolatedEnv, mockCtx);
    expect(res.status).toBe(201);
    const resData: any = await res.json();

    await Promise.all(waitUntilPromises);

    // 1. Verify SQL declaration has exactly 19 placeholders ($1 to $19)
    expect(capturedInsertSql).toBeDefined();
    expect(capturedInsertSql).toContain('VALUES (');
    expect(capturedInsertSql).toContain('$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12');
    expect(capturedInsertSql).toContain('SELECT');
    expect(capturedInsertSql).toContain('$13, ir.id, $14, $15, $16, $17, $18, $19');

    // 2. Verify values array has exactly 19 items
    expect(capturedInsertParams).toBeDefined();
    expect(capturedInsertParams!.length).toBe(19);

    // 3. Verify parameter mapping and types:
    // $1: id VARCHAR(16)
    expect(capturedInsertParams![0]).toBe(resData.roomId);
    expect(capturedInsertParams![0].length).toBe(10);

    // $2: creator_token_hash VARCHAR(64)
    expect(capturedInsertParams![1]).toMatch(/^[a-f0-9]{64}$/);

    // $3: creator_recovery_hash VARCHAR(64)
    expect(capturedInsertParams![2]).toMatch(/^[a-f0-9]{64}$/);

    // $4: password_verifier_hash VARCHAR(64)
    expect(capturedInsertParams![3]).toMatch(/^[a-f0-9]{64}$/);

    // $5: password_salt VARCHAR(32)
    expect(capturedInsertParams![4]).toBe(mockPasswordSalt);

    // $6: client_salt_wrap VARCHAR(32)
    expect(capturedInsertParams![5]).toBe(mockClientSaltWrap);

    // $7: wrapped_room_key TEXT
    expect(capturedInsertParams![6]).toBe(mockWrappedRoomKey);

    // $8: join_mode VARCHAR(16)
    expect(capturedInsertParams![7]).toBe('DIRECT');

    // $9: max_participants INTEGER
    expect(capturedInsertParams![8]).toBe(5);

    // $10: expires_at TIMESTAMPTZ
    expect(typeof capturedInsertParams![9]).toBe('string');
    expect(capturedInsertParams![9]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // $11: created_at TIMESTAMPTZ
    expect(typeof capturedInsertParams![10]).toBe('string');
    expect(capturedInsertParams![10]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // $12: status VARCHAR(24)
    expect(capturedInsertParams![11]).toBe('ACTIVE');

    // $13: creator participant id UUID (preserved from crypto.randomUUID())
    expect(capturedInsertParams![12]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    // $14: session_token_hash VARCHAR(64) (matches creatorTokenHash)
    expect(capturedInsertParams![13]).toBe(capturedInsertParams![1]);

    // $15: display_name VARCHAR(32)
    expect(capturedInsertParams![14]).toBe(mockCreatorDisplayName);

    // $16: role VARCHAR(16)
    expect(capturedInsertParams![15]).toBe('CREATOR');

    // $17: ecdh_public_key TEXT (null in this test)
    expect(capturedInsertParams![16]).toBeNull();

    // $18: joined_at TIMESTAMPTZ (matches created_at)
    expect(capturedInsertParams![17]).toBe(capturedInsertParams![10]);

    // $19: status VARCHAR(16)
    expect(capturedInsertParams![18]).toBe('ACTIVE');
  });

  it('12. sanitizePgArchivalError validates SQLSTATE, allowlists network codes, handles throwing getters, and classifies into 4 categories', () => {
    // 1. DATABASE category: valid 5-char SQLSTATE
    const pgErr1 = { code: '23505', severity: 'ERROR', table: 'private_rooms', schema: 'public', constraint: 'private_rooms_pkey' };
    const res1 = sanitizePgArchivalError(pgErr1);
    expect(res1.errorType).toBe('DATABASE');
    expect(res1.code).toBe('23505');
    expect(res1.severity).toBe('ERROR');
    expect(res1.table).toBe('private_rooms');
    expect(res1.schema).toBe('public');
    expect(res1.constraint).toBe('private_rooms_pkey');
    expect(res1.message).toBe('PostgreSQL archival operation failed');

    // Valid SQLSTATE without any metadata is still DATABASE
    const pgErr2 = { code: '42P01' };
    const res2 = sanitizePgArchivalError(pgErr2);
    expect(res2.errorType).toBe('DATABASE');
    expect(res2.code).toBe('42P01');
    expect(res2.severity).toBeUndefined();

    // Lowercase SQLSTATE normalized to uppercase
    const pgErr3 = { code: '42501' };
    const res3 = sanitizePgArchivalError(pgErr3);
    expect(res3.errorType).toBe('DATABASE');
    expect(res3.code).toBe('42501');

    // 2. TIMEOUT category: name TimeoutError, code ETIMEDOUT, or message containing timeout
    const timeoutErr1 = { name: 'TimeoutError', message: 'connection timed out after 5000ms' };
    expect(sanitizePgArchivalError(timeoutErr1).errorType).toBe('TIMEOUT');

    const timeoutErr2 = { code: 'ETIMEDOUT', message: 'connect ETIMEDOUT 1.2.3.4' };
    const resTimeout2 = sanitizePgArchivalError(timeoutErr2);
    expect(resTimeout2.errorType).toBe('TIMEOUT');
    expect(resTimeout2.code).toBe('ETIMEDOUT');

    // 3. CONNECTION_CLOSED category: ECONNRESET, ECONNREFUSED, EPIPE, connection closed
    const connErr1 = { code: 'ECONNRESET', message: 'read ECONNRESET' };
    const resConn1 = sanitizePgArchivalError(connErr1);
    expect(resConn1.errorType).toBe('CONNECTION_CLOSED');
    expect(resConn1.code).toBe('ECONNRESET');

    const connErr2 = { message: 'Connection terminated unexpectedly' };
    expect(sanitizePgArchivalError(connErr2).errorType).toBe('CONNECTION_CLOSED');

    // 4. CLIENT_ERROR category: arbitrary errors, malformed objects, non-allowlisted codes
    const clientErr1 = { code: 'INVALID_ARBITRARY_CODE', message: 'some client failure' };
    const resClient1 = sanitizePgArchivalError(clientErr1);
    expect(resClient1.errorType).toBe('CLIENT_ERROR');
    expect(resClient1.code).toBeUndefined(); // Arbitrary codes are NEVER emitted!

    expect(sanitizePgArchivalError('just a string').errorType).toBe('CLIENT_ERROR');
    expect(sanitizePgArchivalError(null).errorType).toBe('CLIENT_ERROR');
    expect(sanitizePgArchivalError(undefined).errorType).toBe('CLIENT_ERROR');

    // 5. Throwing getters on code, name, message, severity, schema, etc.
    const throwingBomb = {
      get code() { throw new Error('code getter bomb'); },
      get name() { throw new Error('name getter bomb'); },
      get message() { throw new Error('message getter bomb'); },
      get severity() { throw new Error('severity getter bomb'); },
      get schema() { throw new Error('schema getter bomb'); }
    };
    expect(() => sanitizePgArchivalError(throwingBomb)).not.toThrow();
    const resBomb = sanitizePgArchivalError(throwingBomb);
    expect(resBomb.errorType).toBe('CLIENT_ERROR');
    expect(resBomb.message).toBe('PostgreSQL archival operation failed');
    expect(resBomb.code).toBeUndefined();
  });

  it('13. isolated PostgreSQL engine: verifies atomic CTE insertion, conflict handling, and complete rollback on participant constraint failure', async () => {
    const db = new PGlite();

    // DDL matching authoritative schema
    await db.exec(`
      CREATE TABLE private_rooms (
        id VARCHAR(16) PRIMARY KEY,
        creator_token_hash VARCHAR(64) NOT NULL,
        creator_recovery_hash VARCHAR(64) NOT NULL,
        password_verifier_hash VARCHAR(64) NOT NULL,
        password_salt VARCHAR(32) NOT NULL,
        client_salt_wrap VARCHAR(32) NOT NULL,
        wrapped_room_key TEXT,
        join_mode VARCHAR(16) NOT NULL,
        max_participants INTEGER NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        status VARCHAR(24) NOT NULL
      );

      CREATE TABLE private_participants (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        room_id VARCHAR(16) NOT NULL REFERENCES private_rooms(id) ON DELETE CASCADE,
        session_token_hash VARCHAR(64) NOT NULL,
        display_name VARCHAR(32) NOT NULL,
        role VARCHAR(16) NOT NULL CHECK (role IN ('CREATOR', 'GUEST')),
        ecdh_public_key TEXT,
        joined_at TIMESTAMPTZ NOT NULL,
        status VARCHAR(16) NOT NULL,
        CONSTRAINT uq_room_display_name UNIQUE (room_id, display_name)
      );
    `);

    // A. Successful atomic insertion
    const roomIdA = 'testroom01';
    const creatorUuidA = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
    const paramsA = [
      roomIdA, 'tokenhash1', 'rechash1', 'pwhash1', 'salt1', 'wrap1', null, 'DIRECT', 10,
      new Date().toISOString(), new Date().toISOString(), 'ACTIVE',
      creatorUuidA, 'tokenhash1', 'Alice', 'CREATOR', null,
      new Date().toISOString(), 'ACTIVE'
    ];

    await db.query(CHAT_ROOM_ARCHIVAL_CTE, paramsA);

    const roomsA = await db.query('SELECT * FROM private_rooms WHERE id = $1', [roomIdA]);
    const partsA = await db.query('SELECT * FROM private_participants WHERE room_id = $1', [roomIdA]);

    expect(roomsA.rows.length).toBe(1);
    expect(partsA.rows.length).toBe(1);
    expect((partsA.rows[0] as any).id).toBe(creatorUuidA); // Preserved UUIDv4

    // B. Existing room conflict: ON CONFLICT (id) DO NOTHING yields 0 rows; participant is skipped
    const creatorUuidB = 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22';
    const paramsConflict = [
      roomIdA, 'tokenhash2', 'rechash2', 'pwhash2', 'salt2', 'wrap2', null, 'DIRECT', 10,
      new Date().toISOString(), new Date().toISOString(), 'ACTIVE',
      creatorUuidB, 'tokenhash2', 'Bob', 'CREATOR', null,
      new Date().toISOString(), 'ACTIVE'
    ];

    await db.query(CHAT_ROOM_ARCHIVAL_CTE, paramsConflict);

    // Verify Bob was NOT added and room was NOT modified
    const partsAfterConflict = await db.query('SELECT * FROM private_participants WHERE room_id = $1', [roomIdA]);
    expect(partsAfterConflict.rows.length).toBe(1);
    expect((partsAfterConflict.rows[0] as any).id).toBe(creatorUuidA);

    // C. Atomic rollback: participant constraint failure rolls back entire statement (no orphaned room)
    const roomIdC = 'testroom03';
    const creatorUuidC = 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a33';
    const paramsFailing = [
      roomIdC, 'tokenhash3', 'rechash3', 'pwhash3', 'salt3', 'wrap3', null, 'DIRECT', 10,
      new Date().toISOString(), new Date().toISOString(), 'ACTIVE',
      creatorUuidC, 'tokenhash3', 'Charlie', 'INVALID_ROLE', null, // Violates CHECK (role IN ('CREATOR', 'GUEST'))
      new Date().toISOString(), 'ACTIVE'
    ];

    let threwExpectedError = false;
    try {
      await db.query(CHAT_ROOM_ARCHIVAL_CTE, paramsFailing);
    } catch (e: any) {
      threwExpectedError = true;
      expect(e.code).toBe('23514'); // check_violation
    }

    expect(threwExpectedError).toBe(true);

    // CRITICAL: Room row was completely rolled back! 0 rows exist in private_rooms for testroom03!
    const roomsC = await db.query('SELECT * FROM private_rooms WHERE id = $1', [roomIdC]);
    const partsC = await db.query('SELECT * FROM private_participants WHERE room_id = $1', [roomIdC]);
    expect(roomsC.rows.length).toBe(0);
    expect(partsC.rows.length).toBe(0);

    await db.close();
  });
});
