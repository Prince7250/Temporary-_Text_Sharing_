/**
 * Txtli Private Chat — Core Type Definitions
 */

export type RoomJoinMode = 'DIRECT' | 'APPROVAL';
export type RoomStatus = 'ACTIVE' | 'ENDED' | 'EXPIRED' | 'EXPIRED_PENDING_SYNC';
export type ParticipantRole = 'CREATOR' | 'GUEST';
export type ParticipantStatus = 'ACTIVE' | 'REMOVED' | 'DISCONNECTED';

export interface PrivateRoomMeta {
  roomId: string;
  creatorTokenHash: string;
  creatorRecoveryHash: string;
  passwordVerifierHash: string;
  passwordSalt: string;
  clientSaltWrap: string;
  joinMode: RoomJoinMode;
  maxCapacity: number;
  expiresAt: number; // Unix timestamp in ms
  createdAt: number; // Unix timestamp in ms
  status: RoomStatus;
  keyEpoch: number;
}

export interface WrappedKeyRecord {
  ciphertext: string;
  iv: string;
  saltWrap: string;
}

export interface ParticipantRecord {
  id: string;
  roomId: string;
  displayName: string;
  role: ParticipantRole;
  sessionTokenHash: string;
  ecdhPublicKey?: string;
  joinedAt: number; // Unix ms
  status: ParticipantStatus;
}

export interface PendingRequestRecord {
  claimHash?: string;
  decision?: 'APPROVE' | 'REJECT';
  envelope?: RekeyEnvelopeItem;
  epoch?: number;
  admittedId?: string;
  requestId: string;
  roomId: string;
  displayName: string;
  ecdhPublicKey: string;
  passwordVerifierHash: string;
  createdAt: number;
}

export interface MessageRecord {
  id: string;
  roomId: string;
  senderId: string;
  seq: number;
  encryptedPayload: string; // Base64 AES-GCM ciphertext
  nonce: string;            // Base64 96-bit IV
  keyEpoch: number;
  createdAt: string;        // ISO timestamp
}

export interface VoiceNoteRecord {
  keyEpoch?: number;
  id: string;
  roomId: string;
  senderId: string;
  r2ObjectKey: string;
  nonce: string;
  durationSeconds: number;
  sizeBytes: number;
  createdAt: string;
}

// --- WebSocket Frame Contracts ---

export interface AuthFrame {
  type: 'AUTH';
  token: string;
  currentEpoch: number;
}

export interface SendMessageFrame {
  type: 'SEND_MESSAGE';
  encryptedPayload: string;
  nonce: string;
  keyEpoch: number;
}

export interface ReconnectFrame {
  type: 'RECONNECT';
  lastSeenSeq: number;
  currentEpoch: number;
}

export interface ResolveRequestFrame {
  epoch?: number;
  type: 'RESOLVE_REQUEST';
  requestId: string;
  decision: 'APPROVE' | 'REJECT';
  encryptedKeyEnvelope?: string; // Base64 ECDH ciphertext for approved guest
}

export interface RekeyEnvelopeItem {
  ciphertext: string;
  iv: string;
  ephemeralPublicKey?: string;
}

export interface EjectAndRekeyFrame {
  type: 'EJECT_AND_REKEY';
  targetParticipantId: string;
  expectedCurrentEpoch: number;
  nextEpoch: number;
  rekeyedEnvelopes: Record<string, RekeyEnvelopeItem>;
}

export interface ProofFrame {
  type: 'PROOF';
  signature: string; // Base64 IEEE P1363 raw signature (64 bytes)
}

export type ClientWebSocketFrame =
  | AuthFrame
  | SendMessageFrame
  | ReconnectFrame
  | ResolveRequestFrame
  | EjectAndRekeyFrame
  | ProofFrame;

export interface MessageBroadcastFrame {
  type: 'MESSAGE';
  id: string;
  seq: number;
  senderId: string;
  displayName: string;
  encryptedPayload: string;
  nonce: string;
  keyEpoch: number;
  createdAt: string;
}

export interface KeyRotationFrame {
  type: 'KEY_ROTATION';
  epoch: number;
  keyEnvelope: string | RekeyEnvelopeItem;
}

export interface JoinRequestNotificationFrame {
  type: 'JOIN_REQUEST';
  requestId: string;
  displayName: string;
  ecdhPublicKey: string;
}

export interface ParticipantJoinedFrame {
  ecdhPublicKey?: string;
  type: 'PARTICIPANT_JOINED';
  participantId: string;
  displayName: string;
  role: ParticipantRole;
  activeCount: number;
}

export interface ParticipantLeftFrame {
  type: 'PARTICIPANT_LEFT';
  participantId: string;
  displayName: string;
  status: ParticipantStatus;
  activeCount: number;
}

export interface VoiceNoteBroadcastFrame {
  keyEpoch?: number;
  type: 'VOICE_NOTE';
  id: string;
  senderId: string;
  displayName: string;
  durationSeconds: number;
  sizeBytes: number;
  createdAt: string;
}

export interface ErrorFrame {
  type: 'ERROR';
  code: string;
  message: string;
}

export interface ChallengeFrame {
  type: 'CHALLENGE';
  nonce: string;     // 64-hex 256-bit CSPRNG nonce
  attemptId: string; // Unique connection attempt ID
  expiresAt: number; // Unix ms timestamp (1.5s TTL)
}

export interface AuthenticatedFrame {
  participants?: Array<Pick<ParticipantRecord, 'id' | 'displayName' | 'role' | 'status' | 'ecdhPublicKey'>>;
  type: 'AUTHENTICATED';
  participantId: string;
  role: ParticipantRole;
}

export type ServerWebSocketFrame =
  | MessageBroadcastFrame
  | KeyRotationFrame
  | JoinRequestNotificationFrame
  | ParticipantJoinedFrame
  | ParticipantLeftFrame
  | VoiceNoteBroadcastFrame
  | ErrorFrame
  | ChallengeFrame
  | AuthenticatedFrame;

// --- HTTP Request & Response Types ---

export interface CreateChatRoomRequest {
  passwordVerifier: string;   // Hex derived K_auth_verifier
  passwordSalt: string;       // Hex salt
  clientSaltWrap: string;     // Hex client salt for key wrap
  wrappedRoomKey?: string;    // Base64 ciphertext of K_room (for DIRECT join)
  wrappedKeyIv?: string;      // Base64 IV for wrapped key
  joinMode: RoomJoinMode;
  capacity: number;           // 2 - 20
  expiration: string;         // '5m' | '10m' | '30m' | '1h'
  creatorDisplayName: string; // 2 - 30 chars
  creatorEcdhPublicKey?: string;
}

export interface CreateChatRoomResponse {
  creatorParticipantId: string;
  roomId: string;
  creatorToken: string;
  creatorRecoverySecret: string;
  expiresAt: string; // ISO
  joinMode: RoomJoinMode;
  capacity: number;
}

export interface JoinChatRoomRequest {
  passwordVerifier: string;
  displayName: string;
  ecdhPublicKey?: string;
}

export interface JoinChatRoomResponse {
  claimSecret?: string;
  status: 'ADMITTED' | 'PENDING_APPROVAL';
  participantId?: string;
  sessionToken?: string;
  role?: ParticipantRole;
  keyEpoch?: number;
  wrappedRoomKey?: string;
  wrappedKeyIv?: string;
  saltWrap?: string;
  requestId?: string;
}

export interface ReclaimAuthorityRequest {
  ecdhPublicKey?: string;
  recoverySecret: string;
  displayName?: string;
}

export interface ReclaimAuthorityResponse {
  participantId: string;
  newCreatorToken: string;
  role: 'CREATOR';
  wrappedRoomKey?: string;
  wrappedKeyIv?: string;
  saltWrap?: string;
}

export interface PublicRoomInfoResponse {
  roomId: string;
  joinMode: RoomJoinMode;
  maxCapacity: number;
  activeCount: number;
  passwordSalt: string;
  clientSaltWrap: string;
  expiresAt: string;
  createdAt: string;
  status: RoomStatus;
}

export const TXTLI_CHAT_SUBPROTOCOL = 'txtli-chat';
export const TXTLI_AUTH_SUBPROTOCOL_PREFIX = 'txtli-auth.';

// --- Stage 30F & 30I: Proof-of-Possession WebSocket Ticket Types & Constants ---

export const WS_TICKET_TTL_MS = 15_000; // 15 seconds
export const WS_TICKET_HEADER = 'X-Txtli-Chat-Ticket';
export const WS_CHALLENGE_TTL_MS = 1_500; // 1.5 seconds challenge window
export const WS_RESERVATION_TTL_MS = 2_000; // 2.0 seconds reservation TTL
export const POP_PROTOCOL_TAG = 'txtli-pop-v1';

export interface WsTicketRequest {
  sessionToken: string;
  clientPublicKey?: JsonWebKey;
}

export interface WsTicketResponse {
  ticket: string;
  expiresInSeconds: number;
}

export interface WsTicketRecord {
  roomId: string;
  participantId: string;
  role: ParticipantRole;
  createdAt: number;
  expiresAt: number;
  purpose: 'ws_auth';
  publicKeyJwk?: JsonWebKey;
  publicKeyFingerprint?: string; // 64-hex SHA-256 of raw public key coordinates
}

export interface PendingAttemptRecord {
  attemptId: string;        // 128-bit cryptographically secure random hex
  ticketHash: string;       // SHA-256 of active ticket
  participantId: string;    // Bound participant ID
  roomId: string;           // Bound room ID
  reservedAt: number;       // Date.now()
  expiresAt: number;        // Date.now() + 2000 (2.0s bounded reservation TTL)
}

export interface WebSocketAttachment {
  state: 'PENDING_PROOF' | 'VERIFYING' | 'AUTHENTICATED';
  roomId: string;
  participantId: string;
  role: ParticipantRole;
  ticketHash: string;
  attemptId: string;
  challengeNonce?: string;
  challengeExpiresAt?: number;
  attemptExpiresAt?: number; // Authoritative durable attempt deadline
  publicKeyFingerprint?: string;
}

