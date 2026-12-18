/**
 * Txtli Private Chat — Durable Object Class (PrivateChatRoom)
 * 
 * Provides single-point actor coordination:
 * - WebSocket Hibernation API ($0 compute duration when idle)
 * - Atomic admission without database race conditions
 * - Strictly monotonic message sequencing and durable outbox
 * - Authoritative inline expiry enforcement across all operations
 * - Pairwise rekey validation and forward secrecy on participant ejection
 * - Fail-closed storage backpressure and fault-tolerant PostgreSQL drain
 */

import type { Env } from '../types';
import type {
  PrivateRoomMeta,
  WrappedKeyRecord,
  ParticipantRecord,
  PendingRequestRecord,
  MessageRecord,
  VoiceNoteRecord,
  ClientWebSocketFrame,
  ServerWebSocketFrame,
  JoinChatRoomRequest,
  JoinChatRoomResponse,
  ReclaimAuthorityRequest,
  ReclaimAuthorityResponse,
  RekeyEnvelopeItem,
  WsTicketRequest,
  WsTicketResponse,
  WsTicketRecord,
  PendingAttemptRecord,
  WebSocketAttachment,
  ChallengeFrame,
  ProofFrame,
  AuthenticatedFrame
} from './types';
import {
  TXTLI_CHAT_SUBPROTOCOL,
  WS_TICKET_TTL_MS,
  WS_TICKET_HEADER,
  WS_CHALLENGE_TTL_MS,
  WS_RESERVATION_TTL_MS,
  POP_PROTOCOL_TAG
} from './types';
import {
  hashToken,
  timingSafeEqualHex,
  verifyPasswordVerifier,
  generateRandomToken,
  validateClientPublicKeyJwk,
  computePublicKeyFingerprint,
  buildCanonicalPopPayload,
  verifyEcdsaPopSignature
} from './crypto';
import { Client } from 'pg';
import { abandonPostgresClient, boundedPostgresEnd, boundedPostgresRollback } from '../db/pg-bounds';
import { emitChatDiagnostic } from './logging';

export const MAX_OUTBOX_MESSAGES = 5000;
export const MAX_OUTBOX_BYTES = 10485760; // 10 MB
export const MAX_NAME_LENGTH = 30;
export const MIN_NAME_LENGTH = 2;

export interface VoiceCleanupResult {
  allSuccess: boolean;
  totalKeys: number;
  succeededKeys: string[];
  failedKeys: string[];
}

export class PrivateChatRoom implements DurableObject {
  private meta: PrivateRoomMeta | null = null;
  private wrappedKey: WrappedKeyRecord | null = null;
  private participants: Map<string, ParticipantRecord> = new Map();
  private pendingRequests: Map<string, PendingRequestRecord> = new Map();
  private msgSeq: number = 0;
  private lastSyncedSeq: number = 0;
  private tombstoneDeadline: number | null = null;
  private outboxDrained: boolean = false;
  private rateLimits: Map<string, { failedCount: number; lockedUntil: number }> = new Map();
  // Stage 30F/30F2: Participant ticket rate limiting.
  // Limitations:
  // - Uses a sliding 10-second rolling window allowing at most 5 requests per participant.
  // - Best-effort local in-isolate throttling; does NOT survive isolate eviction, hibernation, or restart.
  // - Not a durable distributed rate limiter; must not be represented as protection against a determined distributed attacker.
  // - Designed strictly to throttle accidental client reconnect loops within the same active isolate.
  private ticketRateLimits: Map<string, number[]> = new Map();
  private pendingSockets: Map<string, { ws: WebSocket; ticketHash: string; attemptId: string; timeoutId?: any }> = new Map();
  private syncTimeout: any = null;

  constructor(private ctx: DurableObjectState, private env: Env) {
    this.ctx.blockConcurrencyWhile(async () => {
      this.meta = (await this.ctx.storage.get<PrivateRoomMeta>('meta')) || null;
      this.wrappedKey = (await this.ctx.storage.get<WrappedKeyRecord>('wrapped_key')) || null;
      this.msgSeq = (await this.ctx.storage.get<number>('msg_seq')) || 0;
      this.lastSyncedSeq = (await this.ctx.storage.get<number>('last_synced_seq')) || 0;
      this.tombstoneDeadline = (await this.ctx.storage.get<number>('tombstone_deadline')) || null;
      this.outboxDrained = (await this.ctx.storage.get<boolean>('outbox_drained')) ?? false;

      const participantEntries = await this.ctx.storage.list<ParticipantRecord>({ prefix: 'participant:' });
      for (const [key, val] of participantEntries) {
        const id = key.replace('participant:', '');
        this.participants.set(id, val);
      }

      const requestEntries = await this.ctx.storage.list<PendingRequestRecord>({ prefix: 'pending_request:' });
      for (const [key, val] of requestEntries) {
        const id = key.replace('pending_request:', '');
        this.pendingRequests.set(id, val);
      }

      // Isolate Restart & Crash Recovery Handler
      if (this.meta && (this.meta.status === 'ENDED' || this.meta.status === 'EXPIRED' || this.meta.status === 'EXPIRED_PENDING_SYNC')) {
        const uncommitted = await this.ctx.storage.list<MessageRecord>({
          prefix: 'outbox:msg:',
          start: this.getOutboxKey(this.lastSyncedSeq + 1),
          limit: 1
        });
        const uncommittedVoice = await this.ctx.storage.list<VoiceNoteRecord>({
          prefix: 'outbox:voice:',
          limit: 1
        });
        const pendingVoice = await this.ctx.storage.list<VoiceNoteRecord>({
          prefix: 'voice:',
          limit: 1
        });
        const currentAlarm = await this.ctx.storage.getAlarm();
        if (uncommitted.size > 0 || uncommittedVoice.size > 0 || !this.outboxDrained || pendingVoice.size > 0) {
          if (!currentAlarm) {
            await this.ctx.storage.setAlarm(Date.now() + 60000); // 1 min retry backoff
          }
        } else if (this.meta.status === 'ENDED' && this.tombstoneDeadline) {
          if (Date.now() < this.tombstoneDeadline) {
            if (!currentAlarm) {
              await this.ctx.storage.setAlarm(this.tombstoneDeadline);
            }
          } else {
            // Delegate guarded deletion to alarm() handler
            if (!currentAlarm || currentAlarm > Date.now()) {
              await this.ctx.storage.setAlarm(Date.now());
            }
          }
        }
      }
    });
  }

  private getOutboxKey(seq: number): string {
    return `outbox:msg:${String(seq).padStart(10, '0')}`;
  }

  /**
   * Universal HTTP Dispatcher inside the Durable Object isolate.
   * All external requests are proxied here to guarantee single-point consistency.
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Route: Create Room (Internal DO Initialization)
    if (pathname === '/internal/create' && request.method === 'POST') {
      const data = await request.json() as {
        meta: PrivateRoomMeta;
        wrappedKey?: WrappedKeyRecord;
        creatorParticipant: ParticipantRecord;
      };

      this.meta = data.meta;
      this.wrappedKey = data.wrappedKey || null;
      this.participants.set(data.creatorParticipant.id, data.creatorParticipant);

      await this.ctx.storage.put('meta', this.meta);
      if (this.wrappedKey) {
        await this.ctx.storage.put('wrapped_key', this.wrappedKey);
      }
      await this.ctx.storage.put(`participant:${data.creatorParticipant.id}`, data.creatorParticipant);
      await this.ctx.storage.put('msg_seq', 0);
      await this.ctx.storage.put('last_synced_seq', 0);
      await this.ctx.storage.put('outbox_drained', true);

      // Register DO Alarm for room expiration
      await this.ctx.storage.setAlarm(this.meta.expiresAt);

      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // Require Room Metadata for all subsequent routes
    if (!this.meta) {
      return new Response(JSON.stringify({ error: 'Room not found or uninitialized.' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    }

    // Authoritative Inline Expiry Check across 100% of routes
    if (Date.now() >= this.meta.expiresAt || this.meta.status === 'EXPIRED' || this.meta.status === 'EXPIRED_PENDING_SYNC') {
      if (this.meta.status !== 'EXPIRED' && this.meta.status !== 'EXPIRED_PENDING_SYNC') {
        await this.sealRoom('EXPIRED');
      }
      return new Response(JSON.stringify({ error: 'Room expired.' }), { status: 410, headers: { 'Content-Type': 'application/json' } });
    }

    if (this.meta.status === 'ENDED') {
      return new Response(JSON.stringify({ error: 'Room ended by creator.' }), { status: 410, headers: { 'Content-Type': 'application/json' } });
    }

    // Route: Public Room Info & Cryptographic Salts
    if (pathname === '/internal/public-info' && request.method === 'GET') {
      let activeCount = 0;
      for (const p of this.participants.values()) {
        if (p.status === 'ACTIVE') activeCount++;
      }

      return new Response(JSON.stringify({
        roomId: this.meta.roomId,
        joinMode: this.meta.joinMode,
        maxCapacity: this.meta.maxCapacity,
        activeCount,
        passwordSalt: this.meta.passwordSalt,
        clientSaltWrap: this.meta.clientSaltWrap,
        expiresAt: new Date(this.meta.expiresAt).toISOString(),
        createdAt: new Date(this.meta.createdAt).toISOString(),
        status: this.meta.status
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }

    // Route: Join Room (Atomic Admission Check)
    if (pathname === '/internal/claim' && request.method === 'POST') {
      return this.claimApproval(request);
    }

    if (pathname === '/internal/join' && request.method === 'POST') {
      return this.handleJoinRequest(request);
    }

    // Route: Reclaim Creator Authority
    if (pathname === '/internal/reclaim' && request.method === 'POST') {
      return this.handleReclaimAuthority(request);
    }

    // Route: Issue Short-Lived Single-Use WebSocket Ticket
    if (pathname === '/internal/ws-ticket' && request.method === 'POST') {
      return this.handleWsTicket(request);
    }

    // Route: WebSocket Upgrade Handshake
    if (pathname === '/internal/ws' && request.method === 'GET') {
      return this.handleWebSocketUpgrade(request);
    }

    // Route: Voice Note Upload
    if (pathname === '/internal/voice-upload' && request.method === 'POST') {
      return this.handleVoiceUpload(request);
    }

    // Route: Voice Note Download
    if (pathname.startsWith('/internal/voice-download/') && request.method === 'GET') {
      const noteId = pathname.replace('/internal/voice-download/', '');
      return this.handleVoiceDownload(noteId, request);
    }

    // Route: Creator End Room Early
    if (pathname === '/internal/end' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return new Response(JSON.stringify({ error: 'Unauthorized.' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      }
      const token = authHeader.substring(7);
      const tokenHash = await hashToken(token);
      if (!timingSafeEqualHex(tokenHash, this.meta.creatorTokenHash)) {
        return new Response(JSON.stringify({ error: 'Forbidden. Creator authority required.' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }

      const now = Date.now();
      this.meta.status = 'ENDED';
      (this.meta as any).endedAt = now;
      this.tombstoneDeadline = Math.min(this.meta.expiresAt, now + 10 * 60 * 1000);
      this.outboxDrained = false;

      await this.ctx.storage.put('meta', this.meta);
      await this.ctx.storage.put('tombstone_deadline', this.tombstoneDeadline);
      await this.ctx.storage.put('outbox_drained', false);

      // Sever all connected WebSockets with close code 4002
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(JSON.stringify({ type: 'ROOM_EXPIRED', status: 'ENDED' }));
          ws.close(4002, 'Room Ended by Creator');
        } catch {}
      }

      // Cancel scheduled expiry alarm
      await this.ctx.storage.deleteAlarm();

      // Immediately attempt outbox drain to PostgreSQL
      const drain = await this.finishTerminalBatch();
      if (drain === 'complete') {
        await this.ctx.storage.setAlarm(this.tombstoneDeadline);
        return new Response(JSON.stringify({ success: true, archived: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } else {
        // Drain failed: schedule backoff retry alarm; keep tombstone and outbox data intact
        await this.ctx.storage.setAlarm(now + (drain === 'remaining' ? 1000 : 60000)); // Back off on storage failure
        return new Response(JSON.stringify({ success: true, archived: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }

    return new Response(JSON.stringify({ error: 'Not found.' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  }

  /**
   * Atomic Admission Transaction
   */
  private async handleJoinRequest(request: Request): Promise<Response> {
    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    const now = Date.now();

    // 1. Rate-Limit Brute Force Check
    const rateEntry = this.rateLimits.get(clientIp);
    if (rateEntry && rateEntry.lockedUntil > now) {
      const retryAfter = Math.ceil((rateEntry.lockedUntil - now) / 1000);
      return new Response(
        JSON.stringify({ error: `Too many failed password attempts. Try again in ${retryAfter}s.` }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) } }
      );
    }

    const body = await request.json() as JoinChatRoomRequest;

    // 2. Validate Password Verifier
    const isPasswordValid = await verifyPasswordVerifier(
      body.passwordVerifier,
      this.meta!.passwordVerifierHash,
      this.meta!.passwordSalt
    );

    if (!isPasswordValid) {
      const currentFails = (rateEntry?.failedCount || 0) + 1;
      const lockedUntil = currentFails >= 5 ? now + 60000 : 0;
      this.rateLimits.set(clientIp, { failedCount: currentFails, lockedUntil });

      return new Response(
        JSON.stringify({ error: 'Invalid room password.' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Password valid: clear failed attempts
    this.rateLimits.delete(clientIp);

    // 3. Validate Display Name
    const rawName = (body.displayName || '').trim();
    if (rawName.length < MIN_NAME_LENGTH || rawName.length > MAX_NAME_LENGTH) {
      return new Response(
        JSON.stringify({ error: `Display name must be between ${MIN_NAME_LENGTH} and ${MAX_NAME_LENGTH} characters.` }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Sanitize control characters
    const sanitizedName = rawName.replace(/[\u0000-\u001F\u007F-\u009F]/g, '');

    // Check uniqueness among active participants (case-insensitive)
    for (const p of this.participants.values()) {
      if (p.status === 'ACTIVE' && p.displayName.toLowerCase() === sanitizedName.toLowerCase()) {
        return new Response(
          JSON.stringify({ error: 'Display name is already taken in this room.' }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    // 4. Capacity Enforcement (Count only active participants)
    let activeCount = 0;
    for (const p of this.participants.values()) {
      if (p.status === 'ACTIVE') activeCount++;
    }

    if (activeCount >= this.meta!.maxCapacity) {
      return new Response(
        JSON.stringify({ error: 'Room has reached maximum participant capacity.' }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 5. Direct Join Mode
    if (this.meta!.joinMode === 'DIRECT') {
      const participantId = crypto.randomUUID();
      const sessionToken = generateRandomToken(32);
      const sessionTokenHash = await hashToken(sessionToken);

      const record: ParticipantRecord = {
        id: participantId,
        roomId: this.meta!.roomId,
        displayName: sanitizedName,
        role: 'GUEST',
        sessionTokenHash,
        ecdhPublicKey: body.ecdhPublicKey,
        joinedAt: now,
        status: 'ACTIVE'
      };

      const admitted = await this.ctx.storage.transaction(async tx => {
        const meta = await tx.get<PrivateRoomMeta>('meta');
        if (!meta || meta.status !== 'ACTIVE' || meta.joinMode !== 'DIRECT' || Date.now() >= meta.expiresAt) return false;
        const members = await tx.list<ParticipantRecord>({ prefix: 'participant:' });
        const active = [...members.values()].filter(p => p.status === 'ACTIVE');
        if (active.length >= meta.maxCapacity || active.some(p => p.displayName.toLowerCase() === sanitizedName.toLowerCase())) return false;
        await tx.put(`participant:${participantId}`, record);
        return true;
      });
      if (!admitted) return Response.json({ error: 'Room membership changed. Please retry.' }, { status: 409 });
      this.participants.set(participantId, record);

      const responsePayload: JoinChatRoomResponse = {
        status: 'ADMITTED',
        participantId,
        sessionToken,
        role: 'GUEST',
        keyEpoch: this.meta!.keyEpoch,
        wrappedRoomKey: this.wrappedKey?.ciphertext,
        wrappedKeyIv: this.wrappedKey?.iv,
        saltWrap: this.wrappedKey?.saltWrap
      };

      return new Response(JSON.stringify(responsePayload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // 6. Approval Mode (Enqueued for Creator Authorization)
    const requestId = crypto.randomUUID();
    const claimSecret = generateRandomToken(32);
    const requestRecord: PendingRequestRecord = {
      claimHash: await hashToken(claimSecret),
      requestId,
      roomId: this.meta!.roomId,
      displayName: sanitizedName,
      ecdhPublicKey: body.ecdhPublicKey || '',
      passwordVerifierHash: await hashToken(body.passwordVerifier),
      createdAt: now
    };

    this.pendingRequests.set(requestId, requestRecord);
    await this.ctx.storage.put(`pending_request:${requestId}`, requestRecord);

    // Broadcast notification to active Creator WebSockets
    this.broadcastToRole('CREATOR', {
      type: 'JOIN_REQUEST',
      requestId,
      displayName: sanitizedName,
      ecdhPublicKey: requestRecord.ecdhPublicKey
    });

    const pendingResponse: JoinChatRoomResponse = {
      status: 'PENDING_APPROVAL',
      claimSecret,
      requestId
    };

    return new Response(JSON.stringify(pendingResponse), { status: 202, headers: { 'Content-Type': 'application/json' } });
  }

  /**
   * Finalize the decision for the guest possessing this request secret.
   */
  private async claimApproval(request: Request): Promise<Response> {
    const body = await request.json<{requestId?: string; claimSecret?: string}>().catch(() => null);
    if (!body || typeof body.requestId !== 'string') return new Response(null, { status: 400 });
    const { requestId, claimSecret } = body;
    if (typeof claimSecret !== 'string' || !/^[0-9a-f]{64}$/.test(claimSecret)) return new Response(null, { status: 403 });
    const hash = await hashToken(claimSecret);
    const result = await this.ctx.storage.transaction(async tx => {
      const key = `pending_request:${requestId}`;
      const pending = await tx.get<PendingRequestRecord>(key);
      const meta = await tx.get<PrivateRoomMeta>('meta');
      if (!pending?.claimHash || !timingSafeEqualHex(hash, pending.claimHash)) return { status: 403 };
      if (!meta || meta.status !== 'ACTIVE' || Date.now() >= Math.min(meta.expiresAt, pending.createdAt + 120000)) return { status: 410 };
      if (pending.decision === 'REJECT') return { status: 403 };
      if (!pending.decision) return { status: 202 };
      if (pending.epoch !== meta.keyEpoch || !pending.envelope) return { status: 409 };
      let participant: ParticipantRecord;
      if (pending.admittedId) {
        const stored = await tx.get<ParticipantRecord>(`participant:${pending.admittedId}`);
        if (stored?.status !== 'ACTIVE') return { status: 403 };
        participant = stored;
      } else {
        const records = await tx.list<ParticipantRecord>({ prefix: 'participant:' });
        const active = [...records.values()].filter(p => p.status === 'ACTIVE');
        if (active.length >= meta.maxCapacity || active.some(p => p.displayName.toLowerCase() === pending.displayName.toLowerCase())) return { status: 409 };
        participant = {
          id: crypto.randomUUID(), roomId: meta.roomId, displayName: pending.displayName,
          role: 'GUEST', status: 'ACTIVE', joinedAt: Date.now(),
          sessionTokenHash: hash, ecdhPublicKey: pending.ecdhPublicKey
        };
        await tx.put(`participant:${participant.id}`, participant);
        await tx.put(key, { ...pending, admittedId: participant.id });
      }
      return { status: 200, participant, envelope: pending.envelope, keyEpoch: meta.keyEpoch };
    });
    if (!result.participant) return new Response(null, { status: result.status });
    this.participants.set(result.participant.id, result.participant);
    return Response.json({ status: 'ADMITTED', participantId: result.participant.id, keyEpoch: result.keyEpoch, envelope: result.envelope }, { headers: { 'Cache-Control': 'no-store' } });
  }

  private async handleReclaimAuthority(request: Request): Promise<Response> {
    const body = await request.json() as ReclaimAuthorityRequest;
    if (!body.recoverySecret) {
      return new Response(JSON.stringify({ error: 'Recovery secret is required.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    const candidateHash = await hashToken(body.recoverySecret);
    if (!timingSafeEqualHex(candidateHash, this.meta!.creatorRecoveryHash)) {
      return new Response(JSON.stringify({ error: 'Invalid recovery secret.' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
    }

    // Locate or create creator participant record
    let creatorParticipant: ParticipantRecord | undefined;
    for (const p of this.participants.values()) {
      if (p.role === 'CREATOR') {
        creatorParticipant = p;
        break;
      }
    }

    const newCreatorToken = generateRandomToken(32);
    const newCreatorTokenHash = await hashToken(newCreatorToken);

    if (!creatorParticipant) return new Response('Creator unavailable', { status: 409 });
    const id = creatorParticipant.id;
    const rotated = await this.ctx.storage.transaction(async tx => {
      const meta = await tx.get<PrivateRoomMeta>('meta');
      const participant = await tx.get<ParticipantRecord>(`participant:${id}`);
      if (!meta || meta.status !== 'ACTIVE' || Date.now() >= meta.expiresAt || participant?.role !== 'CREATOR') return null;
      const pointer = `active_ticket:${id}`;
      const ticketHash = await tx.get<string>(pointer);
      if (ticketHash) {
        await tx.delete(`ticket:${ticketHash}`);
        await tx.delete(`pending_attempt:${ticketHash}`);
        await tx.delete(pointer);
      }
      const updated = { ...participant, ecdhPublicKey: body.ecdhPublicKey || participant.ecdhPublicKey, sessionTokenHash: newCreatorTokenHash, status: 'ACTIVE' as const };
      await tx.put('meta', { ...meta, creatorTokenHash: newCreatorTokenHash });
      await tx.put(`participant:${id}`, updated);
      return updated;
    });
    if (!rotated) return new Response('Creator unavailable', { status: 409 });
    this.meta!.creatorTokenHash = newCreatorTokenHash;
    this.participants.set(id, rotated);

    // Sever any stale existing creator WebSocket connections
    for (const ws of this.ctx.getWebSockets('role:creator')) {
      try { ws.close(4003, 'Authority reclaimed elsewhere'); } catch {}
    }

    const responsePayload: ReclaimAuthorityResponse = {
      participantId: creatorParticipant ? creatorParticipant.id : 'creator',
      newCreatorToken,
      role: 'CREATOR',
      wrappedRoomKey: this.wrappedKey?.ciphertext,
      wrappedKeyIv: this.wrappedKey?.iv,
      saltWrap: this.wrappedKey?.saltWrap
    };

    return new Response(JSON.stringify(responsePayload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  /**
   * Stage 30F/30F2: Issue Short-Lived Single-Use WebSocket Ticket
   * POST /internal/ws-ticket
   *
   * Rate Limiting Architecture & Limitations (Stage 30F2 P3):
   * - Enforces a sliding 10-second rolling window allowing at most 5 requests per participant.
   * - Best-effort local throttling held in isolate memory; does NOT survive isolate eviction or restart.
   * - Not a durable distributed rate limiter; must not be represented as protection against a determined distributed attacker.
   * - Designed strictly to throttle accidental client reconnect loops within the same active isolate.
   *
   * Durable Active Ticket Tracking (Stage 30F2 P1 & P2):
   * - Participant active ticket tracking is persisted durably under `active_ticket:${participantId}`.
   * - Old ticket invalidation, new ticket storage, and active pointer update are executed atomically inside
   *   a single Durable Object storage transaction, guaranteeing strict serialization and zero partial state.
   * - Full ticket enumeration (`list({ prefix: 'ticket:' })`) is eliminated; prior ticket cleanup is targeted and O(1).
   */
  private async handleWsTicket(request: Request): Promise<Response> {
    if (!this.meta) {
      return new Response(JSON.stringify({ error: 'Room not found.' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const now = Date.now();
    if (now >= this.meta.expiresAt || this.meta.status === 'EXPIRED' || this.meta.status === 'EXPIRED_PENDING_SYNC') {
      return new Response(JSON.stringify({ error: 'Room expired.' }), {
        status: 410,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (this.meta.status === 'ENDED') {
      return new Response(JSON.stringify({ error: 'Room ended by creator.' }), {
        status: 410,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // 1. Enforce payload size limit (max 1024 bytes)
    const contentLength = request.headers.get('Content-Length');
    if (contentLength && parseInt(contentLength, 10) > 1024) {
      return new Response(JSON.stringify({ error: 'Payload too large.' }), {
        status: 413,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // 2. Parse request body
    let body: WsTicketRequest;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: 'Invalid JSON request body.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // 3. Validate sessionToken format (strictly 64 lowercase hex)
    if (!body || typeof body.sessionToken !== 'string' || !/^[0-9a-f]{64}$/.test(body.sessionToken.trim())) {
      return new Response(JSON.stringify({ error: 'Valid 64-hex sessionToken required.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Validate clientPublicKey if present (Stage 30I Proof-of-Possession)
    let publicKeyJwk: JsonWebKey | undefined = undefined;
    let publicKeyFingerprint: string | undefined = undefined;
    if (body.clientPublicKey !== undefined) {
      if (typeof body.clientPublicKey !== 'object' || body.clientPublicKey === null || !validateClientPublicKeyJwk(body.clientPublicKey)) {
        return new Response(JSON.stringify({ error: 'Invalid clientPublicKey format. Must be a valid ECDSA P-256 JWK.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      try {
        publicKeyJwk = body.clientPublicKey;
        publicKeyFingerprint = await computePublicKeyFingerprint(publicKeyJwk);
      } catch (err: any) {
        return new Response(JSON.stringify({ error: 'Invalid clientPublicKey.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    const rawSessionToken = body.sessionToken.trim();
    const tokenHash = await hashToken(rawSessionToken);

    // 4. Authenticate participant (strictly ACTIVE, timing-safe hash comparison)
    let matchedParticipant: ParticipantRecord | null = null;
    for (const p of this.participants.values()) {
      if (p.status === 'ACTIVE' && timingSafeEqualHex(p.sessionTokenHash, tokenHash)) {
        matchedParticipant = p;
        break;
      }
    }

    if (!matchedParticipant) {
      return new Response(JSON.stringify({ error: 'Unauthorized: Invalid session token.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // 5. Rate limiting: max 5 ticket requests per 10-second rolling window per participant
    const ticketRateWindowMs = 10_000;
    const maxTicketsPerWindow = 5;
    const participantHistory = this.ticketRateLimits.get(matchedParticipant.id) || [];
    const recentRequests = participantHistory.filter(ts => now - ts < ticketRateWindowMs);
    if (recentRequests.length >= maxTicketsPerWindow) {
      return new Response(JSON.stringify({ error: 'Too many ticket requests. Please try again shortly.' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '10' }
      });
    }
    recentRequests.push(now);
    this.ticketRateLimits.set(matchedParticipant.id, recentRequests);

    // 6. Generate cryptographically random 256-bit ticket (32 bytes -> 64 lowercase hex)
    const rawTicket = generateRandomToken(32);
    const ticketHash = await hashToken(rawTicket);

    const ticketRecord: WsTicketRecord = {
      roomId: this.meta.roomId,
      participantId: matchedParticipant.id,
      role: matchedParticipant.role,
      createdAt: now,
      expiresAt: now + WS_TICKET_TTL_MS,
      purpose: 'ws_auth',
      ...(publicKeyJwk ? { publicKeyJwk, publicKeyFingerprint } : {})
    };

    // 7. Durable active-ticket tracking and transactional ticket replacement (Stage 30F2 / 30I)
    // All operations executed atomically inside one Durable Object storage transaction:
    // Step 1: Read the participant's existing active-ticket reference.
    // Step 2: If one exists, delete the corresponding old ticket record and old pending attempt.
    // Step 3: Store the new ticket record under its hash-based key. Plaintext ticket is NEVER stored.
    // Step 4: Update the active-ticket reference to point to the new hash.
    const activeKey = `active_ticket:${matchedParticipant.id}`;
    let priorTicketHashToTerminate: string | null = null;
    const issued = await this.ctx.storage.transaction(async (tx) => {
      const current = await tx.get<ParticipantRecord>(`participant:${matchedParticipant.id}`);
      if (!current || current.status !== 'ACTIVE' || !timingSafeEqualHex(current.sessionTokenHash, tokenHash)) return false;
      const priorTicketHash = await tx.get<string>(activeKey);
      if (priorTicketHash && typeof priorTicketHash === 'string') {
        priorTicketHashToTerminate = priorTicketHash;
        await tx.delete(`ticket:${priorTicketHash}`);
        await tx.delete(`pending_attempt:${priorTicketHash}`);
      }
      await tx.put(`ticket:${ticketHash}`, ticketRecord);
      await tx.put(activeKey, ticketHash);
      return true;
    });
    if (!issued) return new Response('Session changed', { status: 401 });

    // Commit-then-terminate ordering (Stage 30H5 / 30I):
    // Sever any pending socket holding the superseded ticket
    if (priorTicketHashToTerminate) {
      for (const [attemptId, pending] of this.pendingSockets.entries()) {
        if (pending.ticketHash === priorTicketHashToTerminate) {
          if (pending.timeoutId) clearTimeout(pending.timeoutId);
          this.pendingSockets.delete(attemptId);
          try {
            pending.ws.close(4010, 'Superseded by New Ticket');
          } catch {}
        }
      }
    }

    // 8. Return plaintext ticket once in response body with no-store cache headers
    const responsePayload: WsTicketResponse = {
      ticket: rawTicket,
      expiresInSeconds: 15
    };

    return new Response(JSON.stringify(responsePayload), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate'
      }
    });
  }

  /**
   * Stage 30F/30F4: WebSocket Upgrade and Hibernation Attachment
   * Authenticated strictly via short-lived, single-use ticket in X-Txtli-Chat-Ticket
   *
   * Security Invariant (Stage 30F4 P1):
   * active_ticket:${participantId} === presentedTicketHash
   *
   * Transaction 2 validates the ticket and reserves a PoP attempt before socket acceptance.
   * The legacy path consumes its ticket here. A PoP ticket stays active until replacement
   * or successful proof verification and final durable authorization in Transaction 3.
   */
  private async handleWebSocketUpgrade(request: Request): Promise<Response> {
    if (!this.meta) {
      return new Response('Not Found: Room uninitialized', { status: 404 });
    }

    // 1. Extract short-lived ticket from internal ticket header
    const rawTicket = request.headers.get(WS_TICKET_HEADER);
    if (!rawTicket || typeof rawTicket !== 'string' || !/^[0-9a-f]{64}$/.test(rawTicket.trim())) {
      return new Response('Unauthorized: WebSocket ticket required', { status: 401 });
    }

    const ticket = rawTicket.trim();
    const ticketHash = await hashToken(ticket);

    // 2. ATOMIC VALIDATION AND RESERVATION / CONSUMPTION TRANSACTION (Stage 30F4 / Stage 30I / Stage 30I.1)
    type UpgradeTxResult =
      | {
          success: true;
          participant: ParticipantRecord;
          isPoP: boolean;
          attemptId?: string;
          attemptExpiresAt?: number;
          oldAttemptIdToSever?: string;
          record: WsTicketRecord;
        }
      | { success: false; status: number; error: string };

    let txResult: UpgradeTxResult;
    try {
      txResult = await this.ctx.storage.transaction(async (tx) => {
        // Step 1: Read ticket record from transactional DO storage
        const record = await tx.get<WsTicketRecord>(`ticket:${ticketHash}`);
        if (!record) {
          return { success: false, status: 403, error: 'Forbidden: Invalid or already consumed ticket' };
        }

        // Step 2: Read active-ticket pointer for the participant
        const activeKey = `active_ticket:${record.participantId}`;
        const activeHash = await tx.get<string>(activeKey);

        // Step 3: Strictly enforce active pointer invariant (active_ticket === ticketHash)
        if (!activeHash || activeHash !== ticketHash) {
          return {
            success: false,
            status: 403,
            error: 'Forbidden: Ticket superseded by newer active ticket or active pointer missing'
          };
        }

        // Step 4: Validate ticket expiration using server-side clock (Stage 30F6 P2)
        const now = Date.now();
        if (now >= record.expiresAt) {
          return { success: false, status: 403, error: 'Forbidden: Ticket expired' };
        }

        // Step 5: Validate authoritative room status strictly from transactional storage (Stage 30F6 P1)
        const roomMeta = await tx.get<PrivateRoomMeta>('meta');
        if (!roomMeta) {
          return { success: false, status: 404, error: 'Not Found: Room metadata missing from storage' };
        }
        if (roomMeta.status === 'ENDED') {
          return { success: false, status: 403, error: 'Forbidden: Room ended by creator' };
        }
        if (roomMeta.status === 'EXPIRED' || roomMeta.status === 'EXPIRED_PENDING_SYNC' || now >= roomMeta.expiresAt) {
          return { success: false, status: 403, error: 'Forbidden: Room expired' };
        }

        // Step 6: Validate room and purpose bindings against durable storage
        if (record.roomId !== roomMeta.roomId) {
          return { success: false, status: 403, error: 'Forbidden: Ticket scope mismatch' };
        }
        if (record.purpose !== 'ws_auth') {
          return { success: false, status: 403, error: 'Forbidden: Ticket purpose invalid' };
        }

        // Step 7: Validate participant status and role binding strictly from transactional storage (Stage 30F6 P1)
        const participantKey = `participant:${record.participantId}`;
        const participantRecord = await tx.get<ParticipantRecord>(participantKey);
        if (!participantRecord || participantRecord.status !== 'ACTIVE' || participantRecord.role !== record.role) {
          return { success: false, status: 403, error: 'Forbidden: Participant not active or role mismatch' };
        }

        // Step 8: Branch on Proof-of-Possession vs Legacy immediate consumption (Stage 30I / Stage 30I.1)
        if (record.publicKeyJwk) {
          // Check for existing pending reservation
          const attemptKey = `pending_attempt:${ticketHash}`;
          const existingAttempt = await tx.get<PendingAttemptRecord>(attemptKey);
          let oldAttemptIdToSever: string | undefined = undefined;

          if (existingAttempt) {
            if (now < existingAttempt.expiresAt) {
              return {
                success: false,
                status: 429,
                error: 'Too Many Requests: Connection attempt in progress for this ticket'
              };
            }
            // Existing attempt reached its deadline; capture attemptId to sever old socket post-commit
            oldAttemptIdToSever = existingAttempt.attemptId;
          }

          // Atomic reservation with 2.0s bounded TTL
          const attemptId = crypto.randomUUID();
          const attemptExpiresAt = now + WS_RESERVATION_TTL_MS;
          const reservationRecord: PendingAttemptRecord = {
            attemptId,
            ticketHash,
            participantId: record.participantId,
            roomId: record.roomId,
            reservedAt: now,
            expiresAt: attemptExpiresAt
          };
          await tx.put(attemptKey, reservationRecord);

          return {
            success: true,
            participant: participantRecord,
            isPoP: true,
            attemptId,
            attemptExpiresAt,
            oldAttemptIdToSever,
            record
          };
        } else {
          // Legacy backward compatibility: atomically consume ticket immediately
          await tx.delete(`ticket:${ticketHash}`);
          await tx.delete(activeKey);
          return {
            success: true,
            participant: participantRecord,
            isPoP: false,
            record
          };
        }
      });
    } catch (err) {
      emitChatDiagnostic('ws_storage_transaction_failed');
      return new Response('Internal Server Error: Transaction failure', { status: 500 });
    }

    if (!txResult.success) {
      return new Response(txResult.error, { status: txResult.status });
    }

    // Invalidate old pending socket if an expired attempt was replaced (Commit-then-terminate ordering)
    if (txResult.oldAttemptIdToSever) {
      const oldPending = this.pendingSockets.get(txResult.oldAttemptIdToSever);
      if (oldPending) {
        if (oldPending.timeoutId) clearTimeout(oldPending.timeoutId);
        this.pendingSockets.delete(txResult.oldAttemptIdToSever);
        try {
          oldPending.ws.close(4408, 'Attempt expired and replaced');
        } catch {}
      }
    }

    if (txResult.isPoP && txResult.attemptId && txResult.attemptExpiresAt) {
      const now = Date.now();
      const remainingTimeMs = txResult.attemptExpiresAt - now;

      // Handle delayed upgrade beyond the attempt deadline
      if (remainingTimeMs <= 0) {
        const attemptKey = `pending_attempt:${ticketHash}`;
        await this.ctx.storage.transaction(async (tx) => {
          const current = await tx.get<PendingAttemptRecord>(attemptKey);
          if (current && current.attemptId === txResult.attemptId) {
            await tx.delete(attemptKey);
          }
        }).catch(() => {});
        return new Response('Challenge Timeout: Upgrade delayed beyond attempt deadline', { status: 408 });
      }

      // Coordinate challenge deadline: cannot extend beyond overall attempt deadline
      const challengeExpiresAt = Math.min(now + WS_CHALLENGE_TTL_MS, txResult.attemptExpiresAt);
      const challengeDurationMs = challengeExpiresAt - now;
      const attemptId = txResult.attemptId;
      const challengeNonce = generateRandomToken(32);

      const matchedParticipant = txResult.participant;
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];

      const tags = [
        `participantId:${matchedParticipant.id}`,
        `role:${matchedParticipant.role.toLowerCase()}`
      ];

      this.ctx.acceptWebSocket(server, tags);

      const subprotocolHeader = request.headers.get('Sec-WebSocket-Protocol');
      const offeredProtocols = subprotocolHeader
        ? subprotocolHeader.split(',').map(s => s.trim())
        : [];
      const shouldNegotiateTxtliChat = offeredProtocols.includes(TXTLI_CHAT_SUBPROTOCOL);

      const responseInit: ResponseInit = {
        status: 101,
        webSocket: client
      };

      if (shouldNegotiateTxtliChat) {
        responseInit.headers = {
          'Sec-WebSocket-Protocol': TXTLI_CHAT_SUBPROTOCOL
        };
      }

      const attachment: WebSocketAttachment = {
        state: 'PENDING_PROOF',
        roomId: this.meta.roomId,
        participantId: matchedParticipant.id,
        role: matchedParticipant.role,
        ticketHash,
        attemptId,
        challengeNonce,
        challengeExpiresAt,
        attemptExpiresAt: txResult.attemptExpiresAt,
        publicKeyFingerprint: txResult.record.publicKeyFingerprint
      };

      if (typeof (server as any).serializeAttachment === 'function') {
        (server as any).serializeAttachment(attachment);
      }

      const timeoutId = setTimeout(async () => {
        await this.handleChallengeTimeout(server, attemptId, ticketHash);
      }, challengeDurationMs);

      this.pendingSockets.set(attemptId, {
        ws: server,
        ticketHash,
        attemptId,
        timeoutId
      });

      const challengeFrame: ChallengeFrame = {
        type: 'CHALLENGE',
        nonce: challengeNonce,
        attemptId,
        expiresAt: challengeExpiresAt
      };
      server.send(JSON.stringify(challengeFrame));
      // In-band quarantine: do NOT broadcast PARTICIPANT_JOINED yet

      return new Response(null, responseInit);
    } else {
      // Legacy flow (non-PoP)
      const matchedParticipant = txResult.participant;
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];

      const tags = [
        `participantId:${matchedParticipant.id}`,
        `role:${matchedParticipant.role.toLowerCase()}`
      ];

      this.ctx.acceptWebSocket(server, tags);

      const subprotocolHeader = request.headers.get('Sec-WebSocket-Protocol');
      const offeredProtocols = subprotocolHeader
        ? subprotocolHeader.split(',').map(s => s.trim())
        : [];
      const shouldNegotiateTxtliChat = offeredProtocols.includes(TXTLI_CHAT_SUBPROTOCOL);

      const responseInit: ResponseInit = {
        status: 101,
        webSocket: client
      };

      if (shouldNegotiateTxtliChat) {
        responseInit.headers = {
          'Sec-WebSocket-Protocol': TXTLI_CHAT_SUBPROTOCOL
        };
      }

      const attachment: WebSocketAttachment = {
        state: 'AUTHENTICATED',
        roomId: this.meta.roomId,
        participantId: matchedParticipant.id,
        role: matchedParticipant.role,
        ticketHash,
        attemptId: 'legacy',
        challengeNonce: '',
        challengeExpiresAt: 0
      };
      if (typeof (server as any).serializeAttachment === 'function') {
        (server as any).serializeAttachment(attachment);
      }

      let activeCount = 0;
      for (const p of this.participants.values()) {
        if (p.status === 'ACTIVE') activeCount++;
      }

      this.broadcast({
        type: 'PARTICIPANT_JOINED',
        participantId: matchedParticipant.id,
        displayName: matchedParticipant.displayName,
        role: matchedParticipant.role,
        activeCount
      });

      return new Response(null, responseInit);
    }
  }

  /**
   * Voice Note Upload via Streaming
   */
  private async handleVoiceUpload(request: Request): Promise<Response> {
    const authHeader = request.headers.get('Authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
    const tokenHash = await hashToken(token);

    let sender: ParticipantRecord | null = null;
    for (const p of this.participants.values()) {
      if (p.status === 'ACTIVE' && timingSafeEqualHex(p.sessionTokenHash, tokenHash)) {
        sender = p;
        break;
      }
    }

    if (!sender) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }

    const durationSeconds = parseInt(request.headers.get('X-Audio-Duration') || '0', 10);
    const nonce = request.headers.get('X-Audio-Nonce') || '';

    if (durationSeconds < 1 || durationSeconds > 60) {
      return new Response(JSON.stringify({ error: 'Audio duration must be between 1 and 60 seconds.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    if (!nonce || nonce.length < 12) {
      return new Response(JSON.stringify({ error: 'Valid encryption nonce required.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    const epoch = Number(request.headers.get('X-Key-Epoch') || 1);
    if (epoch !== this.meta!.keyEpoch) return new Response('Key epoch changed', { status: 409 });
    const noteId = crypto.randomUUID();
    const r2Key = `voice/${this.meta!.roomId}/${noteId}.enc`;

    if (!this.env.VOICE_BUCKET) {
      return new Response(JSON.stringify({ error: 'Storage bucket not configured' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }

    const audioBytes = await request.arrayBuffer();
    if (audioBytes.byteLength > 2097152) { // 2 MB
      return new Response(JSON.stringify({ error: 'Audio exceeds 2 MB limit.' }), { status: 413, headers: { 'Content-Type': 'application/json' } });
    }

    await this.env.VOICE_BUCKET.put(r2Key, audioBytes, {
      customMetadata: {
        roomId: this.meta!.roomId,
        noteId,
        senderId: sender.id,
        keyEpoch: String(epoch),
        durationSeconds: String(durationSeconds),
        nonce
      }
    });

    const isoDate = new Date().toISOString();
    const voiceRecord: VoiceNoteRecord = {
      keyEpoch: epoch,
      id: noteId,
      roomId: this.meta!.roomId,
      senderId: sender.id,
      r2ObjectKey: r2Key,
      nonce,
      durationSeconds,
      sizeBytes: audioBytes.byteLength,
      createdAt: isoDate
    };
    await this.ctx.storage.put(`voice:${noteId}`, voiceRecord);
    await this.ctx.storage.put(`outbox:voice:${noteId}`, voiceRecord);

    // Schedule debounced batch write to PostgreSQL
    this.schedulePostgresSync();

    this.broadcast({
      type: 'VOICE_NOTE',
      keyEpoch: epoch,
      id: noteId,
      senderId: sender.id,
      displayName: sender.displayName,
      durationSeconds,
      sizeBytes: audioBytes.byteLength,
      createdAt: isoDate
    });

    return new Response(JSON.stringify({ success: true, noteId }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  /**
   * Voice Note Download
   */
  private async handleVoiceDownload(noteId: string, request: Request): Promise<Response> {
    const authHeader = request.headers.get('Authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
    const tokenHash = await hashToken(token);

    let isAuthorized = false;
    for (const p of this.participants.values()) {
      if (p.status === 'ACTIVE' && timingSafeEqualHex(p.sessionTokenHash, tokenHash)) {
        isAuthorized = true;
        break;
      }
    }

    if (!isAuthorized) {
      return new Response('Unauthorized', { status: 401 });
    }

    if (!this.env.VOICE_BUCKET) {
      return new Response('Bucket unavailable', { status: 500 });
    }

    const r2Key = `voice/${this.meta!.roomId}/${noteId}.enc`;
    const object = await this.env.VOICE_BUCKET.get(r2Key);

    if (!object) {
      return new Response('Voice note not found', { status: 404 });
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('Cache-Control', 'no-store');
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('X-Key-Epoch', object.customMetadata?.keyEpoch || '1');
    headers.set('X-Audio-Nonce', object.customMetadata?.nonce || '');
    headers.set('X-Audio-Duration', object.customMetadata?.durationSeconds || '0');

    return new Response(object.body, { status: 200, headers });
  }

  /**
   * Challenge Timeout Callback for In-Band Proof-of-Possession
   */
  private async handleChallengeTimeout(ws: WebSocket, attemptId: string, ticketHash: string): Promise<void> {
    const pending = this.pendingSockets.get(attemptId);
    if (!pending) return;

    this.pendingSockets.delete(attemptId);

    try {
      await this.ctx.storage.transaction(async (tx) => {
        const attemptKey = `pending_attempt:${ticketHash}`;
        const currentAttempt = await tx.get<PendingAttemptRecord>(attemptKey);
        if (currentAttempt && currentAttempt.attemptId === attemptId) {
          await tx.delete(attemptKey);
        }
      });
    } catch {}

    try {
      ws.close(4408, 'Challenge timeout');
    } catch {}
  }

  /**
   * Closes a pending socket and clears its reservation if attemptId still matches
   */
  private closePendingSocket(ws: WebSocket, attemptId: string, ticketHash: string, code: number, reason: string): void {
    const pending = this.pendingSockets.get(attemptId);
    if (pending) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      this.pendingSockets.delete(attemptId);
    }

    this.ctx.storage.transaction(async (tx) => {
      const attemptKey = `pending_attempt:${ticketHash}`;
      const currentAttempt = await tx.get<PendingAttemptRecord>(attemptKey);
      if (currentAttempt && currentAttempt.attemptId === attemptId) {
        await tx.delete(attemptKey);
      }
    }).catch(() => {});

    try {
      ws.close(code, reason);
    } catch {}
  }

  /**
   * Handles in-band PROOF messages during the connection admission challenge window
   */
  private async handlePendingProofMessage(ws: WebSocket, message: string, attachment: WebSocketAttachment): Promise<void> {
    // 1. Concurrency guard: drop duplicate frame if already verifying
    if (attachment.state === 'VERIFYING') {
      return;
    }

    // 2. Parse frame JSON
    let frame: any;
    try {
      frame = JSON.parse(message);
    } catch {
      this.closePendingSocket(ws, attachment.attemptId, attachment.ticketHash, 4003, 'Malformed JSON frame');
      return;
    }

    // 3. Strict frame type check
    if (!frame || frame.type !== 'PROOF' || typeof frame.signature !== 'string' || !frame.signature) {
      this.closePendingSocket(ws, attachment.attemptId, attachment.ticketHash, 4003, 'Expected PROOF frame');
      return;
    }

    // 4. Set state to VERIFYING to drop any duplicate frame while crypto/tx runs
    attachment.state = 'VERIFYING';
    if (typeof (ws as any).serializeAttachment === 'function') {
      (ws as any).serializeAttachment(attachment);
    }

    // 5. Clear timeout from pendingSockets
    const pendingEntry = this.pendingSockets.get(attachment.attemptId);
    if (pendingEntry && pendingEntry.timeoutId) {
      clearTimeout(pendingEntry.timeoutId);
      pendingEntry.timeoutId = undefined;
    }

    // The challenge deadline governs proof receipt. Verification may finish later.
    const now = Date.now();
    const effectiveDeadline = Math.min(
      attachment.challengeExpiresAt || Infinity,
      attachment.attemptExpiresAt || Infinity
    );
    if (now >= effectiveDeadline) {
      this.closePendingSocket(ws, attachment.attemptId, attachment.ticketHash, 4408, 'Challenge expired');
      return;
    }

    // 7. Retrieve registered ticket record for public key
    const ticketRecord = await this.ctx.storage.get<WsTicketRecord>(`ticket:${attachment.ticketHash}`);
    if (!ticketRecord || !ticketRecord.publicKeyJwk) {
      this.closePendingSocket(ws, attachment.attemptId, attachment.ticketHash, 4003, 'Ticket not found or missing public key');
      return;
    }

    // 8. Reconstruct canonical CLP-POP-v1 payload
    const canonicalPayload = buildCanonicalPopPayload({
      protocol: POP_PROTOCOL_TAG,
      roomId: attachment.roomId,
      participantId: attachment.participantId,
      role: attachment.role,
      ticketHash: attachment.ticketHash,
      attemptId: attachment.attemptId,
      challengeNonce: attachment.challengeNonce || '',
      expiresAt: attachment.challengeExpiresAt || 0
    });

    // 9. Verify ECDSA P-256 signature
    let isValid = false;
    try {
      isValid = await verifyEcdsaPopSignature(ticketRecord.publicKeyJwk, frame.signature, canonicalPayload);
    } catch {
      isValid = false;
    }

    if (!isValid) {
      this.closePendingSocket(ws, attachment.attemptId, attachment.ticketHash, 4003, 'Invalid proof signature');
      return;
    }

    // 10. Atomic Final Authorization Transaction (Transaction 3)
    type AuthTxResult =
      | { success: true; participant: ParticipantRecord }
      | { success: false; status: number; reason: string };

    let authResult: AuthTxResult;
    try {
      authResult = await this.ctx.storage.transaction(async (tx) => {
        // Ticket TTL governs reservation creation. Once reserved, require the live
        // ticket, its active pointer, and the same unexpired attempt through admission.
        const record = await tx.get<WsTicketRecord>(`ticket:${attachment.ticketHash}`);
        if (!record) {
          return { success: false, status: 4003, reason: 'Ticket no longer exists' };
        }

        // Re-read active ticket pointer
        const activeKey = `active_ticket:${attachment.participantId}`;
        const activeHash = await tx.get<string>(activeKey);
        if (activeHash !== attachment.ticketHash) {
          return { success: false, status: 4010, reason: 'Ticket superseded by new ticket' };
        }

        // Re-read pending attempt reservation
        const attemptKey = `pending_attempt:${attachment.ticketHash}`;
        const currentAttempt = await tx.get<PendingAttemptRecord>(attemptKey);
        if (!currentAttempt || currentAttempt.attemptId !== attachment.attemptId) {
          return { success: false, status: 4003, reason: 'Pending attempt mismatched or superseded' };
        }

        // Authoritative durable deadline check:
        // An attempt whose durable deadline has passed can NEVER authenticate
        const nowInTx = Date.now();
        if (nowInTx >= currentAttempt.expiresAt) {
          await tx.delete(attemptKey);
          return { success: false, status: 4408, reason: 'Attempt deadline expired' };
        }

        // Re-validate room status
        const roomMeta = await tx.get<PrivateRoomMeta>('meta');
        if (!roomMeta || roomMeta.status === 'ENDED' || roomMeta.status === 'EXPIRED' || roomMeta.status === 'EXPIRED_PENDING_SYNC' || Date.now() >= roomMeta.expiresAt) {
          return { success: false, status: 4003, reason: 'Room ended or expired' };
        }

        // Re-validate participant status
        const participantKey = `participant:${attachment.participantId}`;
        const participantRecord = await tx.get<ParticipantRecord>(participantKey);
        if (!participantRecord || participantRecord.status !== 'ACTIVE' || participantRecord.role !== attachment.role) {
          return { success: false, status: 4003, reason: 'Participant inactive or role mismatch' };
        }

        // All checks pass -> ATOMIC CONSUMPTION
        await tx.delete(`ticket:${attachment.ticketHash}`);
        await tx.delete(activeKey);
        await tx.delete(attemptKey);

        return { success: true, participant: participantRecord };
      });
    } catch (err) {
      emitChatDiagnostic('proof_storage_transaction_failed');
      this.closePendingSocket(ws, attachment.attemptId, attachment.ticketHash, 1011, 'Internal storage error');
      return;
    }

    if (!authResult.success) {
      this.closePendingSocket(ws, attachment.attemptId, attachment.ticketHash, authResult.status, authResult.reason);
      return;
    }

    // 11. Transaction 3 committed! Promote socket to AUTHENTICATED
    this.pendingSockets.delete(attachment.attemptId);
    attachment.state = 'AUTHENTICATED';
    if (typeof (ws as any).serializeAttachment === 'function') {
      (ws as any).serializeAttachment(attachment);
    }

    // Send AUTHENTICATED frame to client
    const authFrame: AuthenticatedFrame = {
      type: 'AUTHENTICATED',
      participants: [...this.participants.values()].filter(p => p.status === 'ACTIVE').map(({ id, displayName, role, status, ecdhPublicKey }) => ({ id, displayName, role, status, ecdhPublicKey })),
      participantId: authResult.participant.id,
      role: authResult.participant.role
    };
    ws.send(JSON.stringify(authFrame));

    // Broadcast PARTICIPANT_JOINED to existing authenticated sockets
    let activeCount = 0;
    for (const p of this.participants.values()) {
      if (p.status === 'ACTIVE') activeCount++;
    }
    this.broadcast({
      type: 'PARTICIPANT_JOINED',
      participantId: authResult.participant.id,
      displayName: authResult.participant.displayName,
      ecdhPublicKey: authResult.participant.ecdhPublicKey,
      role: authResult.participant.role,
      activeCount
    });
  }

  /**
   * Incoming WebSocket Frame Handler (Hibernation Event)
   */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;

    // Authoritative Inline Expiry Check
    if (Date.now() >= this.meta!.expiresAt) {
      await this.sealRoom('EXPIRED');
      return;
    }

    // Check if socket is in pending proof state
    let attachment: WebSocketAttachment | null = null;
    if (typeof (ws as any).deserializeAttachment === 'function') {
      attachment = (ws as any).deserializeAttachment() as WebSocketAttachment | null;
    }

    if (attachment && (attachment.state === 'PENDING_PROOF' || attachment.state === 'VERIFYING')) {
      await this.handlePendingProofMessage(ws, message, attachment);
      return;
    }

    let frame: ClientWebSocketFrame;
    try {
      frame = JSON.parse(message);
    } catch {
      this.sendError(ws, 'MALFORMED_FRAME', 'Invalid JSON message frame.');
      return;
    }

    // Identify sender via WebSocket tag
    const tags = this.ctx.getTags(ws);
    const participantTag = tags.find(t => t.startsWith('participantId:'));
    const participantId = participantTag ? participantTag.replace('participantId:', '') : null;
    const participant = participantId ? this.participants.get(participantId) : null;

    if (!participant || participant.status !== 'ACTIVE') {
      this.sendError(ws, 'UNAUTHORIZED', 'Participant inactive or revoked.');
      try { ws.close(4003, 'Participant inactive'); } catch {}
      return;
    }

    // 1. Send Message Handling
    if (frame.type === 'SEND_MESSAGE') {
      // Outbox Capacity Backpressure Gate
      const uncommittedCount = this.msgSeq - this.lastSyncedSeq;
      if (uncommittedCount >= MAX_OUTBOX_MESSAGES) {
        this.sendError(
          ws,
          'STORAGE_BACKPRESSURE',
          'Database synchronization backlog exceeded. Message sending temporarily paused.'
        );
        return;
      }

      if (frame.keyEpoch !== this.meta!.keyEpoch) {
        this.sendError(ws, 'EPOCH_MISMATCH', `Message key epoch ${frame.keyEpoch} does not match room epoch ${this.meta!.keyEpoch}.`);
        return;
      }

      this.msgSeq++;
      const currentSeq = this.msgSeq;
      const messageId = crypto.randomUUID();
      const isoDate = new Date().toISOString();

      const record: MessageRecord = {
        id: messageId,
        roomId: this.meta!.roomId,
        senderId: participant.id,
        seq: currentSeq,
        encryptedPayload: frame.encryptedPayload,
        nonce: frame.nonce,
        keyEpoch: frame.keyEpoch,
        createdAt: isoDate
      };

      // Atomic write to DO Storage outbox
      await this.ctx.storage.put(this.getOutboxKey(currentSeq), record);
      await this.ctx.storage.put('msg_seq', currentSeq);

      // Broadcast to all active sockets
      this.broadcast({
        type: 'MESSAGE',
        id: messageId,
        seq: currentSeq,
        senderId: participant.id,
        displayName: participant.displayName,
        encryptedPayload: frame.encryptedPayload,
        nonce: frame.nonce,
        keyEpoch: frame.keyEpoch,
        createdAt: isoDate
      });

      // Schedule debounced batch write to PostgreSQL
      this.schedulePostgresSync();
      return;
    }

    // 2. Reconnect Catch-up Handling
    if (frame.type === 'RECONNECT') {
      if (participant.role === 'CREATOR') {
        for (const request of this.pendingRequests.values()) {
          if (!request.decision && Date.now() < request.createdAt + 120000) ws.send(JSON.stringify({
            type: 'JOIN_REQUEST', requestId: request.requestId, displayName: request.displayName, ecdhPublicKey: request.ecdhPublicKey
          }));
        }
      }
      // Deliver keys in epoch order before replaying ciphertext from those epochs.
      if (Number.isSafeInteger(frame.currentEpoch) && frame.currentEpoch >= 1) {
        for (let epoch = frame.currentEpoch + 1; epoch <= this.meta!.keyEpoch; epoch++) {
          const keyEnvelope = await this.ctx.storage.get<RekeyEnvelopeItem>(`key_envelope:${epoch}:${participant.id}`);
          if (keyEnvelope) ws.send(JSON.stringify({ type: 'KEY_ROTATION', epoch, keyEnvelope }));
        }
      }
      const fromSeq = frame.lastSeenSeq || 0;
      if (fromSeq < this.msgSeq) {
        // Stream replay from DO storage outbox
        const entries = await this.ctx.storage.list<MessageRecord>({
          prefix: 'outbox:msg:',
          start: this.getOutboxKey(fromSeq + 1)
        });

        for (const msg of entries.values()) {
          const sender = this.participants.get(msg.senderId);
          ws.send(JSON.stringify({
            type: 'MESSAGE',
            id: msg.id,
            seq: msg.seq,
            senderId: msg.senderId,
            displayName: sender?.displayName || 'Unknown',
            encryptedPayload: msg.encryptedPayload,
            nonce: msg.nonce,
            keyEpoch: msg.keyEpoch,
            createdAt: msg.createdAt
          }));
        }
      }

      const notes = await this.ctx.storage.list<VoiceNoteRecord>({ prefix: 'voice:' });
      for (const note of notes.values()) {
        ws.send(JSON.stringify({
          type: 'VOICE_NOTE', id: note.id, senderId: note.senderId,
          displayName: this.participants.get(note.senderId)?.displayName,
          keyEpoch: note.keyEpoch || 1, durationSeconds: note.durationSeconds,
          sizeBytes: note.sizeBytes, createdAt: note.createdAt
        }));
      }
      return;
    }

    // 3. Resolve Request (Creator Only)
    if (frame.type === 'RESOLVE_REQUEST') {
      if (participant.role !== 'CREATOR') {
        this.sendError(ws, 'FORBIDDEN', 'Creator privileges required.');
        return;
      }

      let envelope: RekeyEnvelopeItem | undefined;
      if (frame.decision === 'APPROVE') {
        try { envelope = JSON.parse(frame.encryptedKeyEnvelope || ''); } catch {}
        if (!envelope?.ephemeralPublicKey || !envelope.ciphertext || !envelope.iv || frame.epoch !== this.meta!.keyEpoch) {
          this.sendError(ws, 'INVALID_ENVELOPE', 'Approval needs a current room key envelope.');
          return;
        }
      } else if (frame.decision !== 'REJECT') return;
      await this.ctx.storage.transaction(async tx => {
        const key = `pending_request:${frame.requestId}`;
        const pending = await tx.get<PendingRequestRecord>(key);
        if (!pending?.claimHash || pending.decision || Date.now() >= pending.createdAt + 120000) return;
        await tx.put(key, { ...pending, decision: frame.decision, envelope, epoch: frame.epoch });
      });
      this.pendingRequests.delete(frame.requestId);
      return;
    }

    // 4. Eject & Rekey Transaction (Creator Only)
    if (frame.type === 'EJECT_AND_REKEY') {
      if (participant.role !== 'CREATOR') {
        this.sendError(ws, 'FORBIDDEN', 'Creator privileges required.');
        return;
      }

      await this.handleEjectAndRekey(ws, frame);
      return;
    }
  }

  /**
   * Cryptographic Rekeying & Participant Ejection Transaction
   */
  private async handleEjectAndRekey(ws: WebSocket, frame: any): Promise<void> {
    const { targetParticipantId, expectedCurrentEpoch, nextEpoch, rekeyedEnvelopes } = frame;

    // 1. Monotonic Epoch Check
    if (expectedCurrentEpoch !== this.meta!.keyEpoch || nextEpoch !== this.meta!.keyEpoch + 1) {
      this.sendError(ws, 'EPOCH_CONFLICT', `Expected current epoch ${this.meta!.keyEpoch}, next ${this.meta!.keyEpoch + 1}.`);
      return;
    }

    // 2. Target Check
    const target = this.participants.get(targetParticipantId);
    if (!target || target.status !== 'ACTIVE' || target.role === 'CREATOR') {
      this.sendError(ws, 'INVALID_TARGET', 'Cannot eject invalid or non-guest participant.');
      return;
    }

    // 3. Rekey Bundle Completeness & Exclusion Check
    if (!rekeyedEnvelopes || typeof rekeyedEnvelopes !== 'object') {
      this.sendError(ws, 'INVALID_REKEY_BUNDLE', 'Rekeyed envelopes bundle required.');
      return;
    }

    if (rekeyedEnvelopes[targetParticipantId]) {
      this.sendError(ws, 'TARGET_NOT_EXCLUDED', 'Target participant cannot be included in rekeyed envelopes.');
      return;
    }

    // Verify all active guests are present in bundle
    for (const [pId, p] of this.participants.entries()) {
      if (p.status === 'ACTIVE' && p.role === 'GUEST' && pId !== targetParticipantId) {
        if (!rekeyedEnvelopes[pId]) {
          this.sendError(ws, 'INCOMPLETE_REKEY_BUNDLE', `Active participant ${pId} missing from rekey bundle.`);
          return;
        }
      }
    }

    // 4. Validate Envelope Formats
    for (const [pId, envelope] of Object.entries(rekeyedEnvelopes)) {
      const item = envelope as RekeyEnvelopeItem;
      if (!item || typeof item.ephemeralPublicKey !== 'string' || !item.ephemeralPublicKey || typeof item.ciphertext !== 'string' || !item.ciphertext || typeof item.iv !== 'string' || item.iv.length < 12) {
        this.sendError(ws, 'MALFORMED_ENVELOPE', `Malformed key envelope for participant ${pId}.`);
        return;
      }
    }

    // Publish the new membership and key epoch in memory only after durable commit.
    const committed = await this.ctx.storage.transaction(async tx => {
      const meta = await tx.get<PrivateRoomMeta>('meta');
      if (!meta || meta.status !== 'ACTIVE' || meta.keyEpoch !== expectedCurrentEpoch || Date.now() >= meta.expiresAt) return null;
      const records = await tx.list<ParticipantRecord>({ prefix: 'participant:' });
      const currentTarget = records.get(`participant:${targetParticipantId}`);
      if (currentTarget?.status !== 'ACTIVE' || currentTarget.role !== 'GUEST') return null;
      for (const participant of records.values()) {
        if (participant.role === 'GUEST' && participant.status === 'ACTIVE' && participant.id !== targetParticipantId && !rekeyedEnvelopes[participant.id]) return null;
      }
      const removed: ParticipantRecord = { ...currentTarget, status: 'REMOVED' };
      const updated: PrivateRoomMeta = { ...meta, joinMode: 'APPROVAL', keyEpoch: nextEpoch };
      await tx.put(`participant:${targetParticipantId}`, removed);
      await tx.delete('wrapped_key');
      await tx.put('meta', updated);
      for (const [pId, envelope] of Object.entries(rekeyedEnvelopes)) {
        await tx.put(`key_envelope:${nextEpoch}:${pId}`, envelope);
      }
      return { removed, updated };
    });
    if (!committed) {
      this.sendError(ws, 'EPOCH_CONFLICT', 'Room membership changed. Refresh and retry.');
      return;
    }
    this.participants.set(targetParticipantId, committed.removed);
    this.meta = committed.updated;
    this.wrappedKey = null;

    // 6. Sever Target WebSocket
    for (const targetWs of this.ctx.getWebSockets(`participantId:${targetParticipantId}`)) {
      try { targetWs.close(4003, 'Participant ejected by creator'); } catch {}
    }

    // 7. Broadcast Ejection and Distribute New Keys to Remaining Active Sockets
    let activeCount = 0;
    for (const p of this.participants.values()) {
      if (p.status === 'ACTIVE') activeCount++;
    }

    this.broadcast({
      type: 'PARTICIPANT_LEFT',
      participantId: targetParticipantId,
      displayName: target.displayName,
      status: 'REMOVED',
      activeCount
    });

    for (const [pId, envelope] of Object.entries(rekeyedEnvelopes)) {
      for (const guestWs of this.ctx.getWebSockets(`participantId:${pId}`)) {
        if (typeof (guestWs as any).deserializeAttachment === 'function') {
          const att = (guestWs as any).deserializeAttachment() as WebSocketAttachment | null;
          if (att && att.state !== 'AUTHENTICATED') continue;
        }
        guestWs.send(JSON.stringify({
          type: 'KEY_ROTATION',
          epoch: nextEpoch,
          keyEnvelope: envelope
        }));
      }
    }

    ws.send(JSON.stringify({
      type: 'EJECT_SUCCESS',
      targetParticipantId,
      newEpoch: nextEpoch
    }));
  }

  /**
   * WebSocket Disconnect Handler
   */
  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    let attachment: WebSocketAttachment | null = null;
    if (typeof (ws as any).deserializeAttachment === 'function') {
      attachment = (ws as any).deserializeAttachment() as WebSocketAttachment | null;
    }

    if (attachment && (attachment.state === 'PENDING_PROOF' || attachment.state === 'VERIFYING')) {
      const pending = this.pendingSockets.get(attachment.attemptId);
      if (pending) {
        if (pending.timeoutId) clearTimeout(pending.timeoutId);
        this.pendingSockets.delete(attachment.attemptId);
      }
      try {
        await this.ctx.storage.transaction(async (tx) => {
          const attemptKey = `pending_attempt:${attachment!.ticketHash}`;
          const currentAttempt = await tx.get<PendingAttemptRecord>(attemptKey);
          if (currentAttempt && currentAttempt.attemptId === attachment!.attemptId) {
            await tx.delete(attemptKey);
          }
        });
      } catch {}
      return; // Do not broadcast PARTICIPANT_LEFT for unauthenticated socket
    }

    const tags = this.ctx.getTags(ws);
    const participantTag = tags.find(t => t.startsWith('participantId:'));
    if (!participantTag) return;

    const participantId = participantTag.replace('participantId:', '');
    const participant = this.participants.get(participantId);

    if (participant && participant.status === 'ACTIVE') {
      // Participant disconnected but not removed
      let activeCount = 0;
      for (const p of this.participants.values()) {
        if (p.status === 'ACTIVE') activeCount++;
      }

      this.broadcast({
        type: 'PARTICIPANT_LEFT',
        participantId: participant.id,
        displayName: participant.displayName,
        status: 'DISCONNECTED',
        activeCount
      });
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    let attachment: WebSocketAttachment | null = null;
    if (typeof (ws as any).deserializeAttachment === 'function') {
      attachment = (ws as any).deserializeAttachment() as WebSocketAttachment | null;
    }
    if (attachment && (attachment.state === 'PENDING_PROOF' || attachment.state === 'VERIFYING')) {
      const pending = this.pendingSockets.get(attachment.attemptId);
      if (pending) {
        if (pending.timeoutId) clearTimeout(pending.timeoutId);
        this.pendingSockets.delete(attachment.attemptId);
      }
      try {
        await this.ctx.storage.transaction(async (tx) => {
          const attemptKey = `pending_attempt:${attachment!.ticketHash}`;
          const currentAttempt = await tx.get<PendingAttemptRecord>(attemptKey);
          if (currentAttempt && currentAttempt.attemptId === attachment!.attemptId) {
            await tx.delete(attemptKey);
          }
        });
      } catch {}
    }
    try { ws.close(1011, 'Unexpected socket error'); } catch {}
  }

  /**
   * Scheduled Alarm Callback: Immediate Lockdown, Outbox Drain & Voice Cleanup
   */
  async alarm(): Promise<void> {
    if (!this.meta) return;

    const now = Date.now();

    if (this.meta.status === 'ACTIVE' && now < this.meta.expiresAt) {
      await this.ctx.storage.setAlarm(this.meta.expiresAt);
      return;
    }
    // 1. Natural Room Expiration
    if (now >= this.meta.expiresAt && this.meta.status !== 'ENDED') {
      if (this.meta.status === 'ACTIVE') {
        await this.sealRoom('EXPIRED');
      }

      // Attempt to drain remaining outbox to PostgreSQL
      const drain = await this.finishTerminalBatch();
      if (drain === 'complete') {
        // Purge R2 voice notes before deleting storage
        const voiceCleanup = await this.cleanupR2VoiceNotes();
        if (!voiceCleanup.allSuccess) {
          // Retain failed R2 keys in DO storage; preserve state and re-arm alarm
          this.meta.status = 'EXPIRED_PENDING_SYNC';
          await this.ctx.storage.put('meta', this.meta);
          await this.ctx.storage.setAlarm(now + 60000); // 1 min retry backoff
          emitChatDiagnostic('voice_cleanup_retry');
          return;
        }

        // Verify no pending voice notes or outbox records remain before final wipe
        const remainingVoice = await this.ctx.storage.list({ prefix: 'voice:', limit: 1 });
        const remainingOutbox = await this.ctx.storage.list({ prefix: 'outbox:', limit: 1 });
        if (remainingVoice.size > 0 || remainingOutbox.size > 0) {
          this.meta.status = 'EXPIRED_PENDING_SYNC';
          await this.ctx.storage.put('meta', this.meta);
          await this.ctx.storage.setAlarm(now + 60000);
          return;
        }

        // Complete storage purge ONLY when all R2 deletions and outbox syncs have succeeded
        await this.ctx.storage.deleteAll();
        this.meta = null;
        return;
      } else {
        // Prolonged Outage: Never delete uncommitted outbox data.
        this.meta.status = 'EXPIRED_PENDING_SYNC';
        this.outboxDrained = false;
        await this.ctx.storage.put('meta', this.meta);
        await this.ctx.storage.put('outbox_drained', false);
        await this.ctx.storage.setAlarm(now + (drain === 'remaining' ? 1000 : 60000)); // Back off on storage failure retry
        emitChatDiagnostic('outbox_pending_retry');
        return;
      }
    }

    // 2. Retry outbox drain for ENDED or EXPIRED_PENDING_SYNC rooms
    const uncommittedEntries = await this.ctx.storage.list<MessageRecord>({
      prefix: 'outbox:msg:',
      start: this.getOutboxKey(this.lastSyncedSeq + 1),
      limit: 1
    });
    const uncommittedVoice = await this.ctx.storage.list<VoiceNoteRecord>({
      prefix: 'outbox:voice:',
      limit: 1
    });

    if (uncommittedEntries.size > 0 || uncommittedVoice.size > 0 || !this.outboxDrained) {
      const drain = await this.finishTerminalBatch();
      if (drain === 'complete') {
        if (this.meta.status === 'ENDED') {
          const deadline = this.tombstoneDeadline || Math.min(this.meta.expiresAt, now + 10 * 60 * 1000);
          if (now >= deadline) {
            const voiceCleanup = await this.cleanupR2VoiceNotes();
            if (!voiceCleanup.allSuccess) {
              await this.ctx.storage.setAlarm(now + 60000); // Retry R2 cleanup
              return;
            }
            const remainingVoice = await this.ctx.storage.list({ prefix: 'voice:', limit: 1 });
            if (remainingVoice.size > 0) {
              await this.ctx.storage.setAlarm(now + 60000);
              return;
            }
            await this.ctx.storage.deleteAll();
            this.meta = null;
          } else {
            await this.ctx.storage.setAlarm(deadline);
          }
        } else if (this.meta.status === 'EXPIRED' || this.meta.status === 'EXPIRED_PENDING_SYNC') {
          const voiceCleanup = await this.cleanupR2VoiceNotes();
          if (!voiceCleanup.allSuccess) {
            this.meta.status = 'EXPIRED_PENDING_SYNC';
            await this.ctx.storage.put('meta', this.meta);
            await this.ctx.storage.setAlarm(now + 60000); // Retry R2 cleanup
            return;
          }
          const remainingVoice = await this.ctx.storage.list({ prefix: 'voice:', limit: 1 });
          if (remainingVoice.size > 0) {
            this.meta.status = 'EXPIRED_PENDING_SYNC';
            await this.ctx.storage.put('meta', this.meta);
            await this.ctx.storage.setAlarm(now + 60000);
            return;
          }
          await this.ctx.storage.deleteAll();
          this.meta = null;
        }
        return;
      } else {
        // Still degraded: schedule backoff alarm; NEVER delete uncommitted data
        await this.ctx.storage.setAlarm(now + (drain === 'remaining' ? 1000 : 5 * 60 * 1000));
        emitChatDiagnostic('outbox_pending_retry');
        return;
      }
    }

    // 3. Tombstone cleanup deadline reached for an already-drained ENDED room
    if (this.meta.status === 'ENDED' && this.tombstoneDeadline && now >= this.tombstoneDeadline) {
      // CRITICAL GUARD: Ensure no uncommitted messages or voice notes exist before deleteAll()
      const remainingOutbox = await this.ctx.storage.list({ prefix: 'outbox:msg:', limit: 1 });
      const remainingVoice = await this.ctx.storage.list({ prefix: 'outbox:voice:', limit: 1 });
      if (remainingOutbox.size === 0 && remainingVoice.size === 0 && this.outboxDrained) {
        const voiceCleanup = await this.cleanupR2VoiceNotes();
        if (!voiceCleanup.allSuccess) {
          await this.ctx.storage.setAlarm(now + 60000);
          return;
        }
        const remainingStoredVoice = await this.ctx.storage.list({ prefix: 'voice:', limit: 1 });
        if (remainingStoredVoice.size > 0) {
          await this.ctx.storage.setAlarm(now + 60000);
          return;
        }
        await this.ctx.storage.deleteAll();
        this.meta = null;
      } else {
        // Uncommitted data exists: do not delete; re-arm alarm
        await this.ctx.storage.setAlarm(now + 60000);
      }
      return;
    }

    // 4. Retry R2 Voice Note Cleanup for rooms whose outbox is drained but have pending voice purges
    const pendingVoiceCleanup = await this.ctx.storage.list<VoiceNoteRecord>({
      prefix: 'voice:',
      limit: 1
    });

    if (pendingVoiceCleanup.size > 0 && (this.meta.status === 'EXPIRED' || this.meta.status === 'EXPIRED_PENDING_SYNC')) {
      const voiceCleanup = await this.cleanupR2VoiceNotes();
      if (!voiceCleanup.allSuccess) {
        this.meta.status = 'EXPIRED_PENDING_SYNC';
        await this.ctx.storage.put('meta', this.meta);
        await this.ctx.storage.setAlarm(now + 60000); // Retry R2 cleanup in 1 min
        return;
      }
      const remainingVoice = await this.ctx.storage.list({ prefix: 'voice:', limit: 1 });
      if (remainingVoice.size > 0) {
        this.meta.status = 'EXPIRED_PENDING_SYNC';
        await this.ctx.storage.put('meta', this.meta);
        await this.ctx.storage.setAlarm(now + 60000);
        return;
      }
      // All voice notes purged successfully: complete final storage wipe
      await this.ctx.storage.deleteAll();
      this.meta = null;
      return;
    }
  }

  /**
   * Directly purges all R2 voice note objects belonging to this room upon expiration.
   * Idempotent: R2 delete handles non-existent or already-deleted keys gracefully.
   * Tracks successful and failed deletions separately:
   * - Successfully deleted keys are removed from DO storage immediately so they are never retried.
   * - Failed keys remain in DO storage for bounded alarm retries and isolate recovery.
   */
  async cleanupR2VoiceNotes(): Promise<VoiceCleanupResult> {
    if (!this.env.VOICE_BUCKET || !this.meta) {
      return { allSuccess: true, totalKeys: 0, succeededKeys: [], failedKeys: [] };
    }

    const voiceEntries = await this.ctx.storage.list<VoiceNoteRecord>({ prefix: 'voice:' });
    if (voiceEntries.size === 0) {
      return { allSuccess: true, totalKeys: 0, succeededKeys: [], failedKeys: [] };
    }

    const succeededKeys: string[] = [];
    const failedKeys: string[] = [];
    const storageKeysToDelete: string[] = [];

    for (const [storageKey, rec] of voiceEntries.entries()) {
      if (!rec.r2ObjectKey) {
        storageKeysToDelete.push(storageKey);
        continue;
      }

      try {
        await this.env.VOICE_BUCKET.delete(rec.r2ObjectKey);
        succeededKeys.push(rec.r2ObjectKey);
        storageKeysToDelete.push(storageKey);
      } catch (err: any) {
        emitChatDiagnostic('voice_r2_delete_failed');
        failedKeys.push(rec.r2ObjectKey);
      }
    }

    // Immediately remove successfully deleted objects from DO storage
    // so they are never retried unnecessarily
    if (storageKeysToDelete.length > 0) {
      await this.ctx.storage.delete(storageKeysToDelete);
    }

    return {
      allSuccess: failedKeys.length === 0,
      totalKeys: voiceEntries.size,
      succeededKeys,
      failedKeys
    };
  }

  /**
   * Room Lockdown: Immediately severs all connections
   */
  private async sealRoom(status: 'EXPIRED' | 'ENDED'): Promise<void> {
    if (!this.meta) return;
    this.meta.status = status;
    await this.ctx.storage.put('meta', this.meta);

    const closeCode = status === 'EXPIRED' ? 4001 : 4002;
    const closeReason = status === 'EXPIRED' ? 'Room Expired' : 'Room Ended by Creator';

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(JSON.stringify({ type: 'ROOM_EXPIRED', status }));
        ws.close(closeCode, closeReason);
      } catch {}
    }
  }

  /**
   * Schedules a debounced synchronization turn to PostgreSQL
   */
  private schedulePostgresSync(): void {
    if (this.syncTimeout) return;
    this.syncTimeout = setTimeout(async () => {
      this.syncTimeout = null;
      await this.drainOutboxToPostgres();
    }, 2000);
  }

  /**
   * Drains persistent DO storage outbox messages to PostgreSQL within an atomic,
   * non-regressing transaction that self-heals missing parent rows and detects conflicts.
   */
  private async finishTerminalBatch(): Promise<'complete' | 'remaining' | 'failed'> {
    if (!await this.drainOutboxToPostgres()) return 'failed';
    const replay = await this.ctx.storage.list<MessageRecord>({ prefix: 'outbox:msg:', limit: 50 });
    const committed = [...replay].filter(([, record]) => record.seq <= this.lastSyncedSeq).map(([key]) => key);
    if (committed.length) await this.ctx.storage.delete(committed);
    const remaining = await this.ctx.storage.list({ prefix: 'outbox:', limit: 1 });
    if (remaining.size > 0) return 'remaining';
    try {
      // This checkpoint precedes terminal projection so a later PG cleanup can
      // never race with an unacknowledged message or voice archive batch.
      await this.ctx.storage.put('archive_data_drained', true);
    } catch {
      return 'failed';
    }
    if (!await this.projectTerminalState()) return 'failed';
    try {
      await this.ctx.storage.put('outbox_drained', true);
      this.outboxDrained = true;
      return 'complete';
    } catch {
      return 'failed';
    }
  }

  /** Project lifecycle state independently of message/voice batch contents. */
  private async projectTerminalState(): Promise<boolean> {
    if (!this.meta || !this.env.CHAT_HYPERDRIVE?.connectionString) return false;
    const status = this.meta.status === 'ENDED' ? 'ENDED'
      : this.meta.status === 'EXPIRED' || this.meta.status === 'EXPIRED_PENDING_SYNC' ? 'EXPIRED' : null;
    if (!status) return false;

    let participants: Map<string, ParticipantRecord>;
    try {
      if (await this.ctx.storage.get<boolean>('terminal_projection_committed')) return true;
      participants = await this.ctx.storage.list<ParticipantRecord>({ prefix: 'participant:' });
    } catch {
      return false;
    }
    const client = new Client({
      connectionString: this.env.CHAT_HYPERDRIVE.connectionString,
      connectionTimeoutMillis: 5000,
      query_timeout: 6000
    });
    let transactionOpen = false;
    let commitStarted = false;
    try {
      await client.connect();
      await client.query('BEGIN');
      transactionOpen = true;
      await client.query("SET LOCAL statement_timeout = '5000ms'");
      await client.query("SET LOCAL lock_timeout = '2000ms'");
      const room = await client.query(
        'SELECT status FROM public.private_rooms WHERE id = $1 FOR UPDATE', [this.meta.roomId]
      );
      // The room might already have been physically purged. Never recreate it
      // on a terminal-only retry when that history cannot be proven.
      if (room.rows.length !== 1) throw new Error('Terminal parent unavailable');
      if (room.rows[0].status === 'ACTIVE' || room.rows[0].status === 'EXPIRED_PENDING_SYNC') {
        await client.query('UPDATE public.private_rooms SET status = $1 WHERE id = $2', [status, this.meta.roomId]);
      }

      for (const participant of participants.values()) {
        if (participant.roomId !== this.meta.roomId) throw new Error('Participant parent conflict');
        const existing = await client.query(
          `SELECT room_id, session_token_hash, display_name, role, ecdh_public_key, joined_at, status
           FROM public.private_participants WHERE id = $1 FOR UPDATE`, [participant.id]
        );
        if (existing.rows.length === 0) {
          await client.query(
            `INSERT INTO public.private_participants
             (id, room_id, session_token_hash, display_name, role, ecdh_public_key, joined_at, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [participant.id, this.meta.roomId, participant.sessionTokenHash,
              participant.displayName, participant.role, participant.ecdhPublicKey || null,
              new Date(participant.joinedAt).toISOString(), participant.status]
          );
        } else {
          const row = existing.rows[0];
          const storedJoinTime = new Date(row.joined_at).getTime();
          const durableJoinTime = new Date(participant.joinedAt).getTime();
          const immutableMatch = row.room_id === this.meta.roomId
            && row.session_token_hash === participant.sessionTokenHash
            && row.display_name === participant.displayName
            && row.role === participant.role
            && (row.ecdh_public_key || null) === (participant.ecdhPublicKey || null)
            && Number.isFinite(storedJoinTime) && Number.isFinite(durableJoinTime)
            && storedJoinTime === durableJoinTime;
          if (!immutableMatch) throw new Error('Participant immutable conflict');
          const nextStatus = row.status === 'REMOVED' ? 'REMOVED' : participant.status;
          if (nextStatus !== row.status) {
            await client.query('UPDATE public.private_participants SET status = $1 WHERE id = $2',
              [nextStatus, participant.id]);
          }
        }
      }
      commitStarted = true;
      await client.query('COMMIT');
      transactionOpen = false;
      // A successful COMMIT without this durable checkpoint remains retryable.
      await this.ctx.storage.put('terminal_projection_committed', true);
      return true;
    } catch {
      if (transactionOpen && !commitStarted) await boundedPostgresRollback(client);
      if (commitStarted) abandonPostgresClient(client);
      emitChatDiagnostic('outbox_pg_sync_failed');
      return false;
    } finally {
      await boundedPostgresEnd(client);
    }
  }

  private archiveBatch: Promise<boolean> | null = null;

  private async drainOutboxToPostgres(): Promise<boolean> {
    if (!this.archiveBatch) {
      this.archiveBatch = this.commitArchiveBatch().finally(() => { this.archiveBatch = null; });
    }
    return this.archiveBatch;
  }

  private async commitArchiveBatch(): Promise<boolean> {
    if (!this.env.CHAT_HYPERDRIVE?.connectionString) {
      return false; // Dedicated CHAT_HYPERDRIVE not configured (fails closed; never falls back to Paste HYPERDRIVE)
    }

    if (!this.meta) {
      return false;
    }

    const uncommittedEntries = await this.ctx.storage.list<MessageRecord>({
      prefix: 'outbox:msg:',
      start: this.getOutboxKey(this.lastSyncedSeq + 1),
      limit: 50
    });

    const uncommittedVoiceEntries = await this.ctx.storage.list<VoiceNoteRecord>({
      prefix: 'outbox:voice:',
      limit: 50
    });

    if (uncommittedEntries.size === 0 && uncommittedVoiceEntries.size === 0) {
      return true; // Caught up
    }

    const messages: MessageRecord[] = Array.from(uncommittedEntries.values());
    const voiceRecords: VoiceNoteRecord[] = Array.from(uncommittedVoiceEntries.values());

    // Resolve all distinct senders for this batch (messages and voice notes)
    const senderIds = Array.from(new Set([
      ...messages.map((m) => m.senderId),
      ...voiceRecords.map((v) => v.senderId)
    ]));
    const sendersToSync: ParticipantRecord[] = [];
    for (const sId of senderIds) {
      let p = this.participants.get(sId);
      if (!p) {
        p = await this.ctx.storage.get<ParticipantRecord>(`participant:${sId}`);
        if (p) this.participants.set(sId, p);
      }
      if (p) {
        sendersToSync.push(p);
      } else {
        emitChatDiagnostic('outbox_sender_missing');
        return false; // Quarantine batch; retry
      }
    }

    const client = new Client({
      connectionString: this.env.CHAT_HYPERDRIVE.connectionString,
      connectionTimeoutMillis: 5000,
      query_timeout: 6000
    });

    let transactionOpen = false;
    let commitStarted = false;
    try {
      await client.connect();
      await client.query('BEGIN');
      transactionOpen = true;
      await client.query("SET LOCAL statement_timeout = '5000ms'");
      await client.query("SET LOCAL lock_timeout = '2000ms'");

      // 1. Non-regressing parent room upsert
      const roomRes = await client.query(
        'SELECT status, join_mode, wrapped_room_key FROM public.private_rooms WHERE id = $1 FOR UPDATE',
        [this.meta.roomId]
      );

      if (roomRes.rows.length === 0) {
        // A terminal retry cannot distinguish a delayed initial insert from a
        // room already purged by cleanup. Retain the outbox and fail closed.
        if (this.meta.status !== 'ACTIVE') throw new Error('Terminal parent unavailable');
        await client.query(
          `INSERT INTO public.private_rooms (
            id, creator_token_hash, creator_recovery_hash, password_verifier_hash,
            password_salt, client_salt_wrap, wrapped_room_key, join_mode,
            max_participants, expires_at, created_at, status
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            this.meta.roomId,
            this.meta.creatorTokenHash,
            this.meta.creatorRecoveryHash,
            this.meta.passwordVerifierHash,
            this.meta.passwordSalt,
            this.meta.clientSaltWrap,
            this.wrappedKey?.ciphertext || null,
            this.meta.joinMode,
            this.meta.maxCapacity,
            new Date(this.meta.expiresAt).toISOString(),
            new Date(this.meta.createdAt).toISOString(),
            'ACTIVE'
          ]
        );
      } else {
        const existing = roomRes.rows[0];
        // Terminal states (ENDED, EXPIRED) can never revert to ACTIVE
        // Publish terminal state only after every archive batch is drained.
        // Otherwise cleanup could delete a room between batches.
        const targetStatus = existing.status;

        // One-way escalation: once APPROVAL, cannot revert to DIRECT
        const targetJoinMode = existing.join_mode === 'APPROVAL' ? 'APPROVAL' : this.meta.joinMode;

        // Forward secrecy: once key is cleared or room is in APPROVAL, never restore key
        const targetWrappedKey = targetJoinMode === 'APPROVAL' || existing.wrapped_room_key === null
          ? null
          : (this.wrappedKey?.ciphertext || existing.wrapped_room_key);

        const needsRoomUpdate = (
          targetStatus !== existing.status ||
          targetJoinMode !== existing.join_mode ||
          targetWrappedKey !== existing.wrapped_room_key
        );

        if (needsRoomUpdate) {
          await client.query(
            `UPDATE public.private_rooms SET
              status = $1,
              join_mode = $2,
              wrapped_room_key = $3
            WHERE id = $4`,
            [targetStatus, targetJoinMode, targetWrappedKey, this.meta.roomId]
          );
        }
      }

      // 2. Non-regressing sender participants upsert
      for (const p of sendersToSync) {
        const pRes = await client.query(
          'SELECT status FROM public.private_participants WHERE id = $1 FOR UPDATE',
          [p.id]
        );

        if (pRes.rows.length === 0) {
          await client.query(
            `INSERT INTO public.private_participants (
              id, room_id, session_token_hash, display_name, role, ecdh_public_key, joined_at, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              p.id,
              this.meta.roomId,
              p.sessionTokenHash,
              p.displayName,
              p.role,
              p.ecdhPublicKey || null,
              new Date(p.joinedAt).toISOString(),
              p.status
            ]
          );
        } else {
          const existingP = pRes.rows[0];
          // REMOVED status is irreversible
          const targetPStatus = existingP.status === 'REMOVED' ? 'REMOVED' : p.status;
          if (targetPStatus !== existingP.status) {
            await client.query(
              'UPDATE public.private_participants SET status = $1 WHERE id = $2',
              [targetPStatus, p.id]
            );
          }
        }
      }

      // 3. Side-effect-free conflict verification for messages in sequence range
      if (messages.length > 0) {
        const minSeq = messages[0].seq;
        const maxSeq = messages[messages.length - 1].seq;

        const existingMsgsRes = await client.query(
          `SELECT id, room_id, seq, sender_id, nonce, key_epoch, created_at, encrypted_payload
           FROM public.private_messages
           WHERE room_id = $1 AND seq >= $2 AND seq <= $3
           ORDER BY seq ASC`,
          [this.meta.roomId, minSeq, maxSeq]
        );

        const existingBySeq = new Map<number, any>();
        for (const row of existingMsgsRes.rows) {
          existingBySeq.set(Number(row.seq), row);
        }

        const freshMessages: MessageRecord[] = [];

        for (const msg of messages) {
          const existingRow = existingBySeq.get(msg.seq);
          if (existingRow) {
            // Compare all 8 persisted fields defining identity and content
            const idMatch = existingRow.id === msg.id;
            const roomMatch = existingRow.room_id === msg.roomId;
            const seqMatch = Number(existingRow.seq) === msg.seq;
            const senderMatch = existingRow.sender_id === msg.senderId;
            const nonceMatch = existingRow.nonce === msg.nonce;
            const epochMatch = Number(existingRow.key_epoch) === msg.keyEpoch;
            // Exact timestamp comparison (allowing at most 1ms for database microsecond rounding)
            const timeMatch = Math.abs(new Date(existingRow.created_at).getTime() - new Date(msg.createdAt).getTime()) <= 1;
            const payloadMatch = existingRow.encrypted_payload === msg.encryptedPayload;

            if (idMatch && roomMatch && seqMatch && senderMatch && nonceMatch && epochMatch && timeMatch && payloadMatch) {
              // Safe idempotent deduplication: identical row already committed
              continue;
            } else {
              // Conflict detected: anomalous sequence collision or payload mismatch
              emitChatDiagnostic('outbox_message_conflict');
              if (!await boundedPostgresRollback(client)) throw new Error('Archive rollback unconfirmed');
              transactionOpen = false;
              await this.ctx.storage.put(`quarantine:msg:${msg.seq}`, msg);
              return false;
            }
          } else {
            freshMessages.push(msg);
          }
        }

        // 4. Clean batch insert for fresh messages
        if (freshMessages.length > 0) {
          const valuePlaceholders: string[] = [];
          const values: any[] = [];
          let paramIdx = 1;

          for (const msg of freshMessages) {
            valuePlaceholders.push(
              `($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++})`
            );
            values.push(msg.id, msg.roomId, msg.senderId, msg.seq, msg.encryptedPayload, msg.nonce, msg.keyEpoch, msg.createdAt);
          }

          await client.query(
            `INSERT INTO public.private_messages (
              id, room_id, sender_id, seq, encrypted_payload, nonce, key_epoch, created_at
            ) VALUES ${valuePlaceholders.join(', ')}`,
            values
          );
        }
      }

      // 5. Archival insert for voice notes
      if (voiceRecords.length > 0) {
        const voicePlaceholders: string[] = [];
        const voiceValues: any[] = [];
        let vIdx = 1;

        for (const vr of voiceRecords) {
          voicePlaceholders.push(
            `($${vIdx++}, $${vIdx++}, $${vIdx++}, $${vIdx++}, $${vIdx++}, $${vIdx++}, $${vIdx++}, $${vIdx++})`
          );
          voiceValues.push(
            vr.id,
            vr.roomId,
            vr.senderId,
            vr.r2ObjectKey,
            vr.nonce,
            vr.durationSeconds,
            vr.sizeBytes,
            vr.createdAt
          );
        }

        await client.query(
          `INSERT INTO public.private_voice_notes (
            id, room_id, sender_id, r2_object_key, nonce, duration_seconds, size_bytes, created_at
          ) VALUES ${voicePlaceholders.join(', ')}
          ON CONFLICT (id) DO NOTHING`,
          voiceValues
        );

        // Read after INSERT so a concurrent conflicting insert is visible too.
        // Append-only archive grants allow this read without an UPDATE lock.
        const archivedVoice = await client.query(
          `SELECT id, room_id, sender_id, r2_object_key, nonce, duration_seconds, size_bytes, created_at
           FROM public.private_voice_notes
           WHERE id = ANY($1::uuid[])`,
          [voiceRecords.map(record => record.id)]
        );
        const archivedById = new Map(archivedVoice.rows.map(row => [row.id, row]));
        for (const record of voiceRecords) {
          const existing = archivedById.get(record.id);
          const matches = existing &&
            existing.room_id === record.roomId &&
            existing.sender_id === record.senderId &&
            existing.r2_object_key === record.r2ObjectKey &&
            existing.nonce === record.nonce &&
            Number(existing.duration_seconds) === record.durationSeconds &&
            Number(existing.size_bytes) === record.sizeBytes &&
            new Date(existing.created_at).getTime() === new Date(record.createdAt).getTime();
          if (!matches) {
            if (!await boundedPostgresRollback(client)) throw new Error('Archive rollback unconfirmed');
            transactionOpen = false;
            await this.ctx.storage.put(`quarantine:voice:${record.id}`, record);
            emitChatDiagnostic('outbox_voice_conflict');
            return false;
          }
        }
      }

      commitStarted = true;
      await client.query('COMMIT');
      transactionOpen = false;

      if (messages.length > 0) {
        const maxSynced = messages[messages.length - 1].seq;
        await this.ctx.storage.put('last_synced_seq', maxSynced);
        this.lastSyncedSeq = maxSynced;
      }

      if (voiceRecords.length > 0) {
        const voiceKeysToDelete = Array.from(uncommittedVoiceEntries.keys());
        await this.ctx.storage.delete(voiceKeysToDelete);
      }

      return true;
    } catch (err: any) {
      if (transactionOpen && !commitStarted) await boundedPostgresRollback(client);
      if (commitStarted) abandonPostgresClient(client);
      emitChatDiagnostic('outbox_pg_sync_failed');
      return false;
    } finally {
      await boundedPostgresEnd(client);
    }
  }

  /**
   * Broadcast helper to all connected WebSockets (quarantines unauthenticated sockets)
   */
  private broadcast(frame: ServerWebSocketFrame): void {
    const payload = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        if (typeof (ws as any).deserializeAttachment === 'function') {
          const attachment = (ws as any).deserializeAttachment() as WebSocketAttachment | null;
          if (attachment && attachment.state !== 'AUTHENTICATED') {
            continue;
          }
        }
        ws.send(payload);
      } catch {}
    }
  }

  /**
   * Broadcast helper to a specific role tag (quarantines unauthenticated sockets)
   */
  private broadcastToRole(role: 'CREATOR' | 'GUEST', frame: ServerWebSocketFrame): void {
    const payload = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets(`role:${role.toLowerCase()}`)) {
      try {
        if (typeof (ws as any).deserializeAttachment === 'function') {
          const attachment = (ws as any).deserializeAttachment() as WebSocketAttachment | null;
          if (attachment && attachment.state !== 'AUTHENTICATED') {
            continue;
          }
        }
        ws.send(payload);
      } catch {}
    }
  }

  private sendError(ws: WebSocket, code: string, message: string): void {
    try {
      ws.send(JSON.stringify({ type: 'ERROR', code, message }));
    } catch {}
  }
}
