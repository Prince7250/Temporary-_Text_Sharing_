/**
 * Txtli Private Chat — Worker Route Handlers
 * 
 * Proxies 100% of room requests directly to the Durable Object isolate stub,
 * ensuring single-point consistency, inline expiry enforcement, and zero
 * stale database reads.
 */

import type { Env } from '../types';
import type {
  CreateChatRoomRequest,
  CreateChatRoomResponse,
  PrivateRoomMeta,
  ParticipantRecord,
  WrappedKeyRecord
} from './types';
import {
  TXTLI_CHAT_SUBPROTOCOL,
  TXTLI_AUTH_SUBPROTOCOL_PREFIX,
  WS_TICKET_HEADER
} from './types';
import {
  generateRandomToken,
  hashToken,
  hashPasswordVerifier
} from './crypto';
import { generateId } from '../services/id-generator';
import { jsonResponse, errorResponse } from '../utils/response';
import { Client } from 'pg';

export const VALID_CHAT_EXPIRATIONS: Record<string, number> = {
  '5m': 300,
  '10m': 600,
  '30m': 1800,
  '1h': 3600
};

export type ArchivalErrorType = 'DATABASE' | 'TIMEOUT' | 'CONNECTION_CLOSED' | 'CLIENT_ERROR';

export interface SanitizedPgError {
  errorType: ArchivalErrorType;
  message: string;
  code?: string;
  severity?: string;
  schema?: string;
  table?: string;
  column?: string;
  constraint?: string;
}

const PG_IDENTIFIER_REGEX = /^[A-Za-z0-9_]{1,63}$/;
const PG_SQLSTATE_REGEX = /^[0-9A-Z]{5}$/;
const PG_SEVERITY_REGEX = /^[A-Za-z]{3,10}$/;
const ALLOWLISTED_NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE']);

export const URI_CREDENTIAL_REGEX = /postgres(?:ql)?:\/\/[^\/\s\?"',`;<>]+@/gi;
export const KV_CREDENTIAL_REGEX = /(?:["']\s*)?\b([\w.-]*(?:password|pwd|secret|token|key|apikey)[\w.-]*)\b(?:\s*["'])?\s*([=:])\s*(?:'[^']*'|"[^"]*"|[^\s&;,\}\]\)]*)/gi;

/**
 * Text sanitization helper for defensive in-depth hygiene on arbitrary text snippets.
 * Note: While this redacts credentials, arbitrary database error messages are NOT deemed safe
 * by regex alone and are replaced with a fixed generic message in diagnostic logging.
 */
export function redactSensitiveText(text: string): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(URI_CREDENTIAL_REGEX, 'postgresql://[REDACTED]@')
    .replace(KV_CREDENTIAL_REGEX, '$1$2[REDACTED]');
}

/**
 * Safely extracts validated structural diagnostic properties from a PostgreSQL error object.
 * Strictly eliminates err.message, arbitrary error text, query details, and parameters.
 * Emits a fixed generic message: "PostgreSQL archival operation failed".
 * Only emits validated PostgreSQL SQLSTATE values or explicitly allowlisted network codes.
 */
export function sanitizePgArchivalError(err: unknown): SanitizedPgError {
  const genericMessage = 'PostgreSQL archival operation failed';
  const fallback: SanitizedPgError = {
    errorType: 'CLIENT_ERROR',
    message: genericMessage
  };

  if (!err || (typeof err !== 'object' && typeof err !== 'function')) {
    return fallback;
  }

  let rawCode: unknown;
  let rawName: unknown;
  let rawMsg: unknown;
  let rawSeverity: unknown;
  let rawSchema: unknown;
  let rawTable: unknown;
  let rawColumn: unknown;
  let rawConstraint: unknown;

  try { rawCode = (err as Record<string, unknown>).code; } catch {}
  try { rawName = (err as Record<string, unknown>).name; } catch {}
  try { rawMsg = (err as Record<string, unknown>).message; } catch {}
  try { rawSeverity = (err as Record<string, unknown>).severity; } catch {}
  try { rawSchema = (err as Record<string, unknown>).schema; } catch {}
  try { rawTable = (err as Record<string, unknown>).table; } catch {}
  try { rawColumn = (err as Record<string, unknown>).column; } catch {}
  try { rawConstraint = (err as Record<string, unknown>).constraint; } catch {}

  const codeUpper = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : (typeof rawCode === 'number' ? String(rawCode) : '');
  const nameStr = typeof rawName === 'string' ? rawName.trim() : '';
  const msgStr = typeof rawMsg === 'string' ? rawMsg.toLowerCase() : '';

  const isSqlState = PG_SQLSTATE_REGEX.test(codeUpper);
  const isAllowlistedNetworkCode = ALLOWLISTED_NETWORK_CODES.has(codeUpper);

  let errorType: ArchivalErrorType;

  if (isSqlState) {
    errorType = 'DATABASE';
  } else if (
    nameStr === 'TimeoutError' ||
    codeUpper === 'ETIMEDOUT' ||
    msgStr.includes('timeout')
  ) {
    errorType = 'TIMEOUT';
  } else if (
    codeUpper === 'ECONNRESET' ||
    codeUpper === 'ECONNREFUSED' ||
    codeUpper === 'EPIPE' ||
    msgStr.includes('connection closed') ||
    msgStr.includes('connection terminated') ||
    msgStr.includes('socket closed')
  ) {
    errorType = 'CONNECTION_CLOSED';
  } else {
    errorType = 'CLIENT_ERROR';
  }

  // Only emit validated PostgreSQL SQLSTATE values or explicitly allowlisted network codes
  const safeCode = isSqlState ? codeUpper : (isAllowlistedNetworkCode ? codeUpper : undefined);

  const sanitizeIdent = (val: unknown): string | undefined => {
    if (typeof val === 'string' && PG_IDENTIFIER_REGEX.test(val.trim())) {
      return val.trim();
    }
    return undefined;
  };

  const sanitizeSeverity = (val: unknown): string | undefined => {
    if (typeof val === 'string' && PG_SEVERITY_REGEX.test(val.trim())) {
      return val.trim().toUpperCase();
    }
    return undefined;
  };

  return {
    errorType,
    message: genericMessage,
    ...(safeCode ? { code: safeCode } : {}),
    ...(sanitizeSeverity(rawSeverity) ? { severity: sanitizeSeverity(rawSeverity) } : {}),
    ...(sanitizeIdent(rawSchema) ? { schema: sanitizeIdent(rawSchema) } : {}),
    ...(sanitizeIdent(rawTable) ? { table: sanitizeIdent(rawTable) } : {}),
    ...(sanitizeIdent(rawColumn) ? { column: sanitizeIdent(rawColumn) } : {}),
    ...(sanitizeIdent(rawConstraint) ? { constraint: sanitizeIdent(rawConstraint) } : {})
  };
}

export const CHAT_ROOM_ARCHIVAL_CTE = `
  WITH inserted_room AS (
    INSERT INTO public.private_rooms (
      id, creator_token_hash, creator_recovery_hash, password_verifier_hash,
      password_salt, client_salt_wrap, wrapped_room_key, join_mode,
      max_participants, expires_at, created_at, status
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12
    )
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  )
  INSERT INTO public.private_participants (
    id, room_id, session_token_hash, display_name, role, ecdh_public_key, joined_at, status
  )
  SELECT
    $13, ir.id, $14, $15, $16, $17, $18, $19
  FROM inserted_room ir;
`.trim();

/**
 * Handles POST /api/chat/rooms
 */
export async function handleCreateChatRoom(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (!env.CHAT_ROOM) {
    return errorResponse('Chat service configuration (CHAT_ROOM) missing.', 500);
  }

  let body: CreateChatRoomRequest;
  try {
    body = await request.json();
  } catch {
    return errorResponse('Invalid JSON request body.', 400);
  }

  // 1. Validate Expiration
  const expirationSeconds = VALID_CHAT_EXPIRATIONS[body.expiration];
  if (!expirationSeconds) {
    return errorResponse('Invalid expiration. Allowed: 5m, 10m, 30m, 1h.', 400);
  }

  // 2. Validate Capacity
  if (typeof body.capacity !== 'number' || body.capacity < 2 || body.capacity > 20) {
    return errorResponse('Capacity must be an integer between 2 and 20.', 400);
  }

  // 3. Validate Mode
  if (body.joinMode !== 'DIRECT' && body.joinMode !== 'APPROVAL') {
    return errorResponse("joinMode must be 'DIRECT' or 'APPROVAL'.", 400);
  }

  // 4. Validate Verifiers & Salts
  if (!body.passwordVerifier || !body.passwordSalt || !body.clientSaltWrap) {
    return errorResponse('Password verifier and cryptographic salts are required.', 400);
  }

  const rawName = (body.creatorDisplayName || 'Creator').trim();
  const creatorName = rawName.slice(0, 30);

  const roomId = generateId(10);
  const now = Date.now();
  const expiresAtMs = now + (expirationSeconds * 1000);
  const expiresAtIso = new Date(expiresAtMs).toISOString();

  // Generate Creator Security Tokens
  const creatorToken = generateRandomToken(32);
  const creatorTokenHash = await hashToken(creatorToken);

  const creatorRecoverySecret = `txtli-creator-${generateRandomToken(24)}`;
  const creatorRecoveryHash = await hashToken(creatorRecoverySecret);

  // Hash the client verifier with server PBKDF2 (100k iterations)
  const passwordVerifierHash = await hashPasswordVerifier(body.passwordVerifier, body.passwordSalt);

  const creatorParticipantId = crypto.randomUUID();
  const creatorParticipant: ParticipantRecord = {
    id: creatorParticipantId,
    roomId,
    displayName: creatorName,
    role: 'CREATOR',
    sessionTokenHash: creatorTokenHash,
    ecdhPublicKey: body.creatorEcdhPublicKey,
    joinedAt: now,
    status: 'ACTIVE'
  };

  const meta: PrivateRoomMeta = {
    roomId,
    creatorTokenHash,
    creatorRecoveryHash,
    passwordVerifierHash,
    passwordSalt: body.passwordSalt,
    clientSaltWrap: body.clientSaltWrap,
    joinMode: body.joinMode,
    maxCapacity: body.capacity,
    expiresAt: expiresAtMs,
    createdAt: now,
    status: 'ACTIVE',
    keyEpoch: 1
  };

  const wrappedKey: WrappedKeyRecord | undefined = body.wrappedRoomKey && body.wrappedKeyIv ? {
    ciphertext: body.wrappedRoomKey,
    iv: body.wrappedKeyIv,
    saltWrap: body.clientSaltWrap
  } : undefined;

  // 5. Initialize the Single-Point Durable Object Actor (Authoritative SSOT)
  const doId = env.CHAT_ROOM.idFromName(roomId);
  const doStub = env.CHAT_ROOM.get(doId);

  const initResponse = await doStub.fetch(new Request('https://do/internal/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ meta, wrappedKey, creatorParticipant })
  }));

  if (!initResponse.ok) {
    return errorResponse('Failed to initialize chat room coordinator.', 500);
  }

  // 6. Asynchronous Archival Persistence to Supabase PostgreSQL (via dedicated CHAT_HYPERDRIVE)
  const persistTask = async () => {
    if (!env.CHAT_HYPERDRIVE?.connectionString) return; // Fails closed; never falls back to Paste HYPERDRIVE
    const client = new Client({
      connectionString: env.CHAT_HYPERDRIVE.connectionString,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000
    });
    let currentStep: 'connect' | 'room_and_creator_insert' = 'connect';
    let connectDurationMs: number | undefined;
    let elapsedQueryMs: number | undefined;
    const createdAtIso = new Date(now).toISOString();
    const t0 = performance.now();
    try {
      await client.connect();
      connectDurationMs = Math.round(performance.now() - t0);

      currentStep = 'room_and_creator_insert';
      const t1 = performance.now();
      try {
        await client.query(CHAT_ROOM_ARCHIVAL_CTE, [
          roomId,                                   // $1: id
          creatorTokenHash,                         // $2: creator_token_hash
          creatorRecoveryHash,                      // $3: creator_recovery_hash
          passwordVerifierHash,                     // $4: password_verifier_hash
          body.passwordSalt,                        // $5: password_salt
          body.clientSaltWrap,                      // $6: client_salt_wrap
          wrappedKey?.ciphertext || null,           // $7: wrapped_room_key
          body.joinMode,                            // $8: join_mode
          body.capacity,                            // $9: max_participants
          expiresAtIso,                             // $10: expires_at
          createdAtIso,                             // $11: created_at
          'ACTIVE',                                 // $12: status
          creatorParticipant.id,                    // $13: id
          creatorTokenHash,                         // $14: session_token_hash
          creatorParticipant.displayName,           // $15: display_name
          'CREATOR',                                // $16: role
          creatorParticipant.ecdhPublicKey || null, // $17: ecdh_public_key
          createdAtIso,                             // $18: joined_at
          'ACTIVE'                                  // $19: status
        ]);
        elapsedQueryMs = Math.round(performance.now() - t1);
      } catch (queryErr) {
        elapsedQueryMs = Math.round(performance.now() - t1);
        throw queryErr;
      }

      console.log('[chat] Archival PostgreSQL insert succeeded:', JSON.stringify({
        event: 'chat_pg_archival_succeeded',
        step: currentStep,
        connectDurationMs,
        elapsedQueryMs
      }));
    } catch (err: unknown) {
      if (connectDurationMs === undefined) {
        connectDurationMs = Math.round(performance.now() - t0);
      }
      const sanitized = sanitizePgArchivalError(err);
      console.error('[chat] Archival PostgreSQL insert failed:', JSON.stringify({
        event: 'chat_pg_archival_failed',
        step: currentStep,
        errorType: sanitized.errorType,
        connectDurationMs,
        elapsedQueryMs,
        message: sanitized.message,
        code: sanitized.code,
        severity: sanitized.severity,
        schema: sanitized.schema,
        table: sanitized.table,
        column: sanitized.column,
        constraint: sanitized.constraint
      }));
    } finally {
      await client.end().catch(() => {});
    }
  };

  if (ctx) {
    ctx.waitUntil(persistTask());
  } else {
    persistTask().catch(() => {});
  }

  const responsePayload: CreateChatRoomResponse = {
    creatorParticipantId,
    roomId,
    creatorToken,
    creatorRecoverySecret,
    expiresAt: expiresAtIso,
    joinMode: body.joinMode,
    capacity: body.capacity
  };

  return jsonResponse(responsePayload, 201);
}

/**
 * Universal DO Proxy: Forwards incoming request directly to the room's DO isolate
 */
export async function proxyToDurableObject(
  roomId: string,
  request: Request,
  env: Env,
  internalPath: string
): Promise<Response> {
  if (!env.CHAT_ROOM) {
    return errorResponse('Chat service configuration (CHAT_ROOM) missing.', 500);
  }

  const doId = env.CHAT_ROOM.idFromName(roomId);
  const doStub = env.CHAT_ROOM.get(doId);

  const forwardUrl = new URL(request.url);
  forwardUrl.protocol = 'https:';
  forwardUrl.hostname = 'do';
  forwardUrl.pathname = `/internal/${internalPath}`;

  // Stage 30F: Apply subprotocol ticket extraction, strict negotiation hardening, and internal ticket header forwarding
  if (internalPath === 'ws') {
    const forwardRequest = new Request(forwardUrl.toString(), request);
    forwardRequest.headers.delete('X-Txtli-Chat-Session');
    forwardRequest.headers.delete(WS_TICKET_HEADER);

    const clientProtocolHeader = request.headers.get('Sec-WebSocket-Protocol');
    const offeredProtocols = clientProtocolHeader
      ? clientProtocolHeader.split(',').map(s => s.trim()).filter(s => s.length > 0)
      : [];

    const hasTxtliSubprotocol = offeredProtocols.some(
      p => p === TXTLI_CHAT_SUBPROTOCOL || p.startsWith(TXTLI_AUTH_SUBPROTOCOL_PREFIX) || p.startsWith('txtli-')
    );

    if (hasTxtliSubprotocol) {
      // Client is attempting subprotocol ticket authentication
      // 1. Check for duplicate subprotocols
      const uniqueProtocols = new Set(offeredProtocols);
      if (uniqueProtocols.size !== offeredProtocols.length) {
        return errorResponse('Bad Request: Duplicate subprotocol entries offered.', 400);
      }

      // 2. Reject unsupported or unknown Txtli subprotocols (must be 'txtli-chat' or 'txtli-auth.<ticket>')
      const unsupportedTxtli = offeredProtocols.filter(
        p => p.startsWith('txtli-') && p !== TXTLI_CHAT_SUBPROTOCOL && !p.startsWith(TXTLI_AUTH_SUBPROTOCOL_PREFIX)
      );
      if (unsupportedTxtli.length > 0) {
        return errorResponse('Bad Request: Unsupported Txtli subprotocol offered.', 400);
      }

      // 3. Require the application protocol 'txtli-chat'
      if (!offeredProtocols.includes(TXTLI_CHAT_SUBPROTOCOL)) {
        return errorResponse('Bad Request: Missing required application subprotocol (txtli-chat).', 400);
      }

      // 4. Identify authentication protocols
      const authProtocols = offeredProtocols.filter(p => p.startsWith(TXTLI_AUTH_SUBPROTOCOL_PREFIX));

      if (authProtocols.length === 0) {
        // Attempted subprotocol authentication without auth ticket
        return errorResponse('Unauthorized: Missing authentication subprotocol.', 401);
      }

      if (authProtocols.length > 1) {
        // Multiple conflicting auth subprotocols offered
        return errorResponse('Bad Request: Multiple conflicting authentication protocols offered.', 400);
      }

      // 5. Validate ticket syntax (strictly 64 lowercase hex characters)
      const rawTicket = authProtocols[0].substring(TXTLI_AUTH_SUBPROTOCOL_PREFIX.length);
      if (!/^[0-9a-f]{64}$/.test(rawTicket)) {
        return errorResponse('Bad Request: Malformed authentication token in subprotocol.', 400);
      }

      // 6. Valid subprotocol ticket request:
      // Strip external token query param from internal URL if present
      forwardUrl.searchParams.delete('token');
      // Forward only the application protocol in Sec-WebSocket-Protocol
      forwardRequest.headers.set('Sec-WebSocket-Protocol', TXTLI_CHAT_SUBPROTOCOL);
      // Set extracted single-use ticket in X-Txtli-Chat-Ticket (never long-lived session token)
      forwardRequest.headers.set(WS_TICKET_HEADER, rawTicket);

      return doStub.fetch(new Request(forwardUrl.toString(), forwardRequest));
    }

    // Stage 30F: Legacy query-string authentication is permanently removed
    // Reject any connection attempt lacking valid subprotocol ticket
    return errorResponse('Unauthorized: WebSocket subprotocol ticket required.', 401);
  }

  const forwardRequest = new Request(forwardUrl.toString(), request);
  // Defense-in-depth: strip internal headers on non-ws routes as well
  forwardRequest.headers.delete('X-Txtli-Chat-Session');
  forwardRequest.headers.delete(WS_TICKET_HEADER);
  return doStub.fetch(forwardRequest);
}
