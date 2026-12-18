import { useState, useEffect, useRef, useCallback } from 'react';
import {
  encryptChatMessage,
  decryptChatMessage,
  encryptAudioBlob,
  importEcdhPublicKey,
  deriveEcdhTransportKey,
  generateRekeyBundle,
  generateRoomMasterKey,
  unwrapRoomMasterKey,
  generateEcdsaKeypair,
  buildCanonicalPopPayload,
  signPopPayload
} from '../crypto/e2ee';

export interface DecryptedChatMessage {
  id: string;
  seq: number;
  senderId: string;
  displayName: string;
  text?: string;
  isVoiceNote?: boolean;
  voiceNoteId?: string;
  keyEpoch?: number;
  durationSeconds?: number;
  createdAt: string;
  isSelf: boolean;
}

export interface ChatParticipant {
  id: string;
  displayName: string;
  role: 'CREATOR' | 'GUEST';
  status: 'ACTIVE' | 'REMOVED' | 'DISCONNECTED';
  ecdhPublicKey?: string;
}

export interface PendingJoinRequest {
  requestId: string;
  displayName: string;
  ecdhPublicKey: string;
}

export interface UseChatRoomProps {
  roomId: string;
  participantId: string;
  sessionToken: string;
  role: 'CREATOR' | 'GUEST';
  initialRoomKey: CryptoKey;
  initialEpoch?: number;
  previousKeys?: Record<number, CryptoKey>;
  ecdhPrivateKey?: CryptoKey;
  onRoomTerminated?: (reason: 'EXPIRED' | 'ENDED' | 'REMOVED') => void;
}

const TOKEN_HEX_REGEX = /^[0-9a-f]{64}$/;

/**
 * Safely constructs the clean WebSocket connection URL without query-string authentication tokens.
 * Emits wss://<host>/api/chat/ws/<roomId> (or ws:// for non-HTTPS protocols).
 */
export function constructChatWebSocketUrl(host: string, protocol: string, roomId: string): string {
  if (typeof roomId !== 'string' || roomId.trim().length === 0) {
    throw new Error('Valid non-empty roomId required to construct WebSocket URL.');
  }
  const wsProtocol = protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProtocol}//${host}/api/chat/ws/${encodeURIComponent(roomId.trim())}`;
}

/**
 * Constructs the standard WebSocket subprotocols array for browser-to-Worker authentication.
 * Validates that the authentication ticket or token is exactly 64 lowercase hexadecimal characters.
 * Returns ['txtli-chat', 'txtli-auth.<64-hex-ticket>'].
 */
export function constructChatSubprotocols(ticketOrToken: string): string[] {
  if (typeof ticketOrToken !== 'string' || !TOKEN_HEX_REGEX.test(ticketOrToken.trim())) {
    throw new Error('Valid 64-character lowercase hex session token required for WebSocket subprotocols.');
  }
  return ['txtli-chat', `txtli-auth.${ticketOrToken.trim()}`];
}

export function useChatRoom({
  roomId,
  participantId,
  sessionToken,
  role,
  initialRoomKey, initialEpoch = 1, previousKeys,
  ecdhPrivateKey,
  onRoomTerminated
}: UseChatRoomProps) {
  const [connectionStatus, setConnectionStatus] = useState<'CONNECTING' | 'CONNECTED' | 'RECONNECTING' | 'CLOSED'>('CONNECTING');
  const [messages, setMessages] = useState<DecryptedChatMessage[]>([]);
  const [participants, setParticipants] = useState<Map<string, ChatParticipant>>(new Map());
  const [pendingRequests, setPendingRequests] = useState<PendingJoinRequest[]>([]);
  const [error, setError] = useState<string | null>(null);

  const socketRef = useRef<WebSocket | null>(null);
  const roomKeyRef = useRef<CryptoKey>(initialRoomKey);
  const keyEpochRef = useRef(initialEpoch);
  const epochKeys = useRef<Record<number, CryptoKey>>({ ...previousKeys, [initialEpoch]: initialRoomKey });
  const [rotationPending, setRotationPending] = useState(false);
  const pendingRotation = useRef<{ epoch: number; key: CryptoKey } | null>(null);
  const installKey = useCallback(async (epoch: number, key: CryptoKey) => {
    const encoded = await crypto.subtle.exportKey('raw', key);
    const storageKey = `txtli_chat_session_${roomId}`;
    const stored = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
    if (!stored || stored.sessionToken !== sessionToken || epoch < keyEpochRef.current) return;
    stored.previousKeys = { ...stored.previousKeys, [stored.keyEpoch || 1]: stored.roomKeyBase64 };
    stored.roomKeyBase64 = btoa(String.fromCharCode(...new Uint8Array(encoded)));
    stored.keyEpoch = epoch;
    sessionStorage.setItem(storageKey, JSON.stringify(stored));
    epochKeys.current[epoch] = key;
    roomKeyRef.current = key;
    keyEpochRef.current = epoch;
  }, [roomId, sessionToken]);
  const highestSeqRef = useRef<number>(0);
  const isManuallyClosedRef = useRef<boolean>(false);
  const reconnectAttemptsRef = useRef<number>(0);
  const reconnectTimerRef = useRef<any>(null);

  // Stage 30I: Ephemeral ECDSA P-256 Keypair in volatile memory
  const ecdsaKeypairRef = useRef<{
    publicKey: CryptoKey;
    privateKey: CryptoKey;
    publicKeyJwk: JsonWebKey;
  } | null>(null);
  const generation = useRef(0);
  const terminationHandler = useRef(onRoomTerminated);
  terminationHandler.current = onRoomTerminated;

  const connect = useCallback(async () => {
    if (isManuallyClosedRef.current) return;

    const attempt = ++generation.current;
    const current = () => generation.current === attempt && !isManuallyClosedRef.current;
    const onRoomTerminated = (reason: 'EXPIRED' | 'ENDED' | 'REMOVED') => terminationHandler.current?.(reason);
    let ticketHash: string;
    // Validate that sessionToken is a non-empty 64-hex string before requesting ticket
    if (typeof sessionToken !== 'string' || !TOKEN_HEX_REGEX.test(sessionToken.trim())) {
      setConnectionStatus('CLOSED');
      setError('Authentication token missing or invalid. Please rejoin the room.');
      return;
    }

    setConnectionStatus(prev => prev === 'CLOSED' ? 'CLOSED' : (reconnectAttemptsRef.current > 0 ? 'RECONNECTING' : 'CONNECTING'));

    // Step 0: Ensure ephemeral ECDSA keypair exists in volatile memory
    try {
      if (!ecdsaKeypairRef.current) {
        const keys = await generateEcdsaKeypair();
        if (!current()) return;
        ecdsaKeypairRef.current = keys;
      }
    } catch {
      if (!current()) return;
      setConnectionStatus('CLOSED');
      setError('Failed to initialize cryptographic authentication key.');
      return;
    }

    // Step 1: Request short-lived single-use WebSocket ticket with client public key via HTTPS POST body
    let ticket: string;
    try {
      const ticketRes = await fetch(`/api/chat/rooms/${encodeURIComponent(roomId)}/ws-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionToken: sessionToken.trim(),
          clientPublicKey: ecdsaKeypairRef.current.publicKeyJwk
        })
      });

      if (!current()) return;
      if (!ticketRes.ok) {
        if (ticketRes.status === 410) {
          isManuallyClosedRef.current = true;
          setConnectionStatus('CLOSED');
          if (onRoomTerminated) onRoomTerminated('EXPIRED');
          return;
        }
        if (ticketRes.status === 429) {
          // Handshake in progress or rate-limited; retry via backoff
          const nextDelay = Math.min(10000, 1000 * Math.pow(1.5, reconnectAttemptsRef.current));
          reconnectAttemptsRef.current++;
          reconnectTimerRef.current = setTimeout(connect, nextDelay);
          return;
        }
        setConnectionStatus('CLOSED');
        setError('Failed to obtain WebSocket authentication ticket.');
        return;
      }

      const ticketData = await ticketRes.json() as { ticket?: string; expiresInSeconds?: number };
      if (!current()) return;
      if (!ticketData || typeof ticketData.ticket !== 'string' || !TOKEN_HEX_REGEX.test(ticketData.ticket.trim())) {
        setConnectionStatus('CLOSED');
        setError('Received malformed WebSocket authentication ticket.');
        return;
      }
      ticket = ticketData.ticket.trim();

      // Compute ticket hash for binding into canonical CLP-POP-v1 payload
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ticket));
      ticketHash = Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      if (!current()) return;
      // Network failure requesting ticket; retry via exponential backoff reconnect timer
      const nextDelay = Math.min(10000, 1000 * Math.pow(1.5, reconnectAttemptsRef.current));
      reconnectAttemptsRef.current++;
      reconnectTimerRef.current = setTimeout(connect, nextDelay);
      return;
    }

    if (!current()) return;

    // Step 2: Construct subprotocols using the short-lived ticket
    let subprotocols: string[];
    try {
      subprotocols = constructChatSubprotocols(ticket);
    } catch {
      setConnectionStatus('CLOSED');
      setError('Failed to construct WebSocket subprotocols.');
      return;
    }

    // Step 3: Connect with clean URL and ticket-bearing subprotocol
    const wsUrl = constructChatWebSocketUrl(window.location.host, window.location.protocol, roomId);

    const ws = new WebSocket(wsUrl, subprotocols);
    socketRef.current = ws;

    ws.onopen = () => {
      if (!current() || socketRef.current !== ws) return;
      // Socket transport is open, awaiting in-band cryptographic challenge
      setConnectionStatus('CONNECTING');
    };

    const handleMessage = async (event: MessageEvent) => {
      if (!current() || socketRef.current !== ws) return;
      try {
        const frame = JSON.parse(event.data);

        // Stage 30I: In-band Proof-of-Possession Challenge Handling
        if (frame.type === 'CHALLENGE') {
          if (!ecdsaKeypairRef.current) return;

          try {
            const canonicalPayload = buildCanonicalPopPayload({
              protocol: 'txtli-pop-v1',
              roomId,
              participantId,
              role,
              ticketHash,
              attemptId: frame.attemptId,
              challengeNonce: frame.nonce,
              expiresAt: frame.expiresAt
            });

            const signature = await signPopPayload(
              ecdsaKeypairRef.current.privateKey,
              canonicalPayload
            );

            if (!current() || socketRef.current !== ws) return;
            ws.send(JSON.stringify({
              type: 'PROOF',
              signature
            }));
          } catch (signErr) {
            console.error('Failed to sign PoP challenge:', signErr);
            ws.close(4003, 'Proof signature generation failed');
          }
          return;
        }

        // Stage 30I: Authenticated Socket Activation
        if (frame.type === 'AUTHENTICATED') {
          if (frame.participantId !== participantId || frame.role !== role) {
            ws.close(4003, 'Session identity mismatch');
            return;
          }
          if (frame.participants) setParticipants(new Map(frame.participants.map((p: ChatParticipant) => [p.id, p])));
          setConnectionStatus('CONNECTED');
          reconnectAttemptsRef.current = 0;
          setError(null);

          // Reconnect catch-up request
          ws.send(JSON.stringify({
            type: 'RECONNECT',
            lastSeenSeq: highestSeqRef.current,
            currentEpoch: keyEpochRef.current
          }));
          return;
        }

        // 1. Regular Message Frame
        if (frame.type === 'MESSAGE') {
          if (frame.seq > highestSeqRef.current) {
            highestSeqRef.current = frame.seq;
          }

          let decryptedText = '[Unable to decrypt message]';
          try {
            decryptedText = await decryptChatMessage(frame.encryptedPayload, frame.nonce, epochKeys.current[frame.keyEpoch]);
          } catch (decryptErr) {
            console.error('Decryption failed for message seq', frame.seq, decryptErr);
          }

          if (!current()) return;
          const newMsg: DecryptedChatMessage = {
            id: frame.id,
            seq: frame.seq,
            senderId: frame.senderId,
            displayName: frame.displayName,
            text: decryptedText,
            createdAt: frame.createdAt,
            isSelf: frame.senderId === participantId
          };

          setMessages(prev => {
            if (prev.some(m => m.id === newMsg.id || (!m.isVoiceNote && m.seq === newMsg.seq))) return prev;
            return [...prev, newMsg].sort((a, b) => a.seq - b.seq);
          });
          return;
        }

        // 2. Voice Note Frame
        if (frame.type === 'VOICE_NOTE') {
          if (!epochKeys.current[frame.keyEpoch || 1]) return;
          const voiceMsg: DecryptedChatMessage = {
            id: frame.id,
            seq: highestSeqRef.current + 1,
            senderId: frame.senderId,
            displayName: frame.displayName,
            isVoiceNote: true,
            voiceNoteId: frame.id,
            keyEpoch: frame.keyEpoch || 1,
            durationSeconds: frame.durationSeconds,
            createdAt: frame.createdAt,
            isSelf: frame.senderId === participantId
          };

          setMessages(prev => {
            if (prev.some(m => m.id === voiceMsg.id)) return prev;
            return [...prev, voiceMsg];
          });
          return;
        }

        // 3. Key Rotation Frame (Participant Ejection Re-Key)
        if (frame.type === 'KEY_ROTATION') {
          if (frame.epoch > keyEpochRef.current && ecdhPrivateKey && frame.keyEnvelope) {
            try {
              const envelope = typeof frame.keyEnvelope === 'string'
                ? JSON.parse(frame.keyEnvelope)
                : frame.keyEnvelope;

              if (!envelope.ephemeralPublicKey) throw new Error('Missing sender public key');
              const peerPubKey = await importEcdhPublicKey(envelope.ephemeralPublicKey);
              const transportKey = await deriveEcdhTransportKey(ecdhPrivateKey, peerPubKey);
              const newRoomKey = await unwrapRoomMasterKey(envelope, transportKey);
              if (current()) await installKey(frame.epoch, newRoomKey);
            } catch (rekeyErr) {
              if (current()) setError('The new room key is unavailable. Rejoin to restore encryption.');
            }
          }
          return;
        }

        // 4. Join Request Notification (Creator Only)
        if (frame.type === 'EJECT_SUCCESS') {
          const pending = pendingRotation.current;
          if (pending && pending.epoch === frame.newEpoch && keyEpochRef.current < frame.newEpoch) await installKey(pending.epoch, pending.key);
          pendingRotation.current = null;
          setRotationPending(false);
          return;
        }
        if (frame.type === 'JOIN_REQUEST') {
          setPendingRequests(prev => {
            if (prev.some(r => r.requestId === frame.requestId)) return prev;
            return [...prev, {
              requestId: frame.requestId,
              displayName: frame.displayName,
              ecdhPublicKey: frame.ecdhPublicKey
            }];
          });
          return;
        }

        // 5. Participant Presence
        if (frame.type === 'PARTICIPANT_JOINED') {
          setParticipants(prev => {
            const next = new Map(prev);
            next.set(frame.participantId, {
              id: frame.participantId,
              displayName: frame.displayName,
              role: frame.role,
              ecdhPublicKey: frame.ecdhPublicKey,
              status: 'ACTIVE'
            });
            return next;
          });
          return;
        }

        if (frame.type === 'PARTICIPANT_LEFT') {
          setParticipants(prev => {
            const next = new Map(prev);
            const p = next.get(frame.participantId);
            if (p) {
              p.status = frame.status;
              next.set(frame.participantId, { ...p });
            }
            return next;
          });
          return;
        }

        // 6. Error Frame
        if (frame.type === 'ERROR') {
          pendingRotation.current = null;
          setRotationPending(false);
          setError(frame.message);
          return;
        }

        // 7. Room Terminated Frame
        if (frame.type === 'ROOM_EXPIRED') {
          isManuallyClosedRef.current = true;
          setConnectionStatus('CLOSED');
          if (onRoomTerminated) onRoomTerminated('EXPIRED');
          return;
        }
      } catch (err) {
        console.error('Error handling WebSocket frame:', err);
      }
    };

    let received = Promise.resolve();
    ws.onmessage = event => { received = received.then(() => handleMessage(event)); };

    ws.onclose = (event) => {
      if (!current() || socketRef.current !== ws) return;
      socketRef.current = null;
      pendingRotation.current = null;
      setRotationPending(false);
      setConnectionStatus('CLOSED');
      if (event.code === 4001 && onRoomTerminated) onRoomTerminated('EXPIRED');
      if (event.code === 4002 && onRoomTerminated) onRoomTerminated('ENDED');
      if (event.code === 4003 && onRoomTerminated) onRoomTerminated('REMOVED');

      // Attempt automatic reconnection if socket dropped unexpectedly
      if (!isManuallyClosedRef.current && event.code !== 4001 && event.code !== 4002 && event.code !== 4003) {
        const nextDelay = Math.min(10000, 1000 * Math.pow(1.5, reconnectAttemptsRef.current));
        reconnectAttemptsRef.current++;
        reconnectTimerRef.current = setTimeout(connect, nextDelay);
      }
    };

    ws.onerror = () => {
      if (!current() || socketRef.current !== ws) return;
      setError('WebSocket connection error.');
    };
  }, [roomId, sessionToken, participantId, role, ecdhPrivateKey]);

  useEffect(() => {
    isManuallyClosedRef.current = false;
    connect();

    return () => {
      ++generation.current;
      isManuallyClosedRef.current = true;
      pendingRotation.current = null;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (socketRef.current) {
        socketRef.current.close(1000, 'Component unmounted');
        socketRef.current = null;
      }
    };
  }, [connect]);

  // Send Text Message
  const sendMessage = useCallback(async (text: string): Promise<boolean> => {
    if (pendingRotation.current || !socketRef.current || socketRef.current.readyState !== WebSocket.OPEN) {
      setError('Chat is disconnected. Waiting for connection...');
      return false;
    }

    try {
      const epoch = keyEpochRef.current;
      const { ciphertext, nonce } = await encryptChatMessage(text, epochKeys.current[epoch]);
      socketRef.current.send(JSON.stringify({
        type: 'SEND_MESSAGE',
        encryptedPayload: ciphertext,
        nonce,
        keyEpoch: epoch
      }));
      return true;
    } catch (err: any) {
      setError('Failed to encrypt and send message.');
      return false;
    }
  }, []);

  // Send Voice Note
  const sendVoiceNote = useCallback(async (audioBlob: Blob, durationSeconds: number): Promise<boolean> => {
    try {
      const buffer = await audioBlob.arrayBuffer();
      const epoch = keyEpochRef.current;
      const { encryptedBuffer, nonceBase64 } = await encryptAudioBlob(buffer, epochKeys.current[epoch]);

      const res = await fetch(`/api/chat/rooms/${encodeURIComponent(roomId)}/voice`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${sessionToken}`,
          'X-Audio-Duration': String(durationSeconds),
          'X-Key-Epoch': String(epoch),
          'X-Audio-Nonce': nonceBase64,
          'Content-Type': 'application/octet-stream'
        },
        body: encryptedBuffer
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to upload voice note.');
      }
      return true;
    } catch (err: any) {
      setError(err.message || 'Voice note upload failed.');
      return false;
    }
  }, [roomId, sessionToken]);

  // Creator Approves / Rejects Join Request
  const resolveJoinRequest = useCallback(async (requestId: string, decision: 'APPROVE' | 'REJECT'): Promise<void> => {
    if (role !== 'CREATOR' || !socketRef.current) return;

    let encryptedKeyEnvelope: string | undefined;

    if (decision === 'APPROVE') {
      const targetReq = pendingRequests.find(r => r.requestId === requestId);
      if (targetReq && targetReq.ecdhPublicKey && ecdhPrivateKey) {
        const bundle = await generateRekeyBundle(roomKeyRef.current, ecdhPrivateKey, [{id: requestId, ecdhPublicKeyBase64: targetReq.ecdhPublicKey}]);
        encryptedKeyEnvelope = JSON.stringify(bundle[requestId]);
      }
    }

    socketRef.current.send(JSON.stringify({
      type: 'RESOLVE_REQUEST',
      epoch: keyEpochRef.current,
      requestId,
      decision,
      encryptedKeyEnvelope
    }));

    setPendingRequests(prev => prev.filter(r => r.requestId !== requestId));
  }, [role, pendingRequests, ecdhPrivateKey]);

  // Creator Ejects Participant and Rotates Key
  const ejectParticipant = useCallback(async (targetParticipantId: string): Promise<boolean> => {
    if (role !== 'CREATOR' || !socketRef.current || !ecdhPrivateKey) return false;

    try {
      const newRoomKey = await generateRoomMasterKey();
      const nextEpoch = keyEpochRef.current + 1;

      // Filter remaining active guests
      const remainingGuests: Array<{ id: string; ecdhPublicKeyBase64: string }> = [];
      for (const p of participants.values()) {
        if (p.id !== targetParticipantId && p.status === 'ACTIVE' && p.ecdhPublicKey) {
          remainingGuests.push({ id: p.id, ecdhPublicKeyBase64: p.ecdhPublicKey });
        }
      }

      const rekeyedEnvelopes = await generateRekeyBundle(newRoomKey, ecdhPrivateKey, remainingGuests);

      if (pendingRotation.current) return false;
      pendingRotation.current = { epoch: nextEpoch, key: newRoomKey };
      setRotationPending(true);
      socketRef.current.send(JSON.stringify({
        type: 'EJECT_AND_REKEY',
        targetParticipantId,
        expectedCurrentEpoch: keyEpochRef.current,
        nextEpoch,
        rekeyedEnvelopes
      }));


      return true;
    } catch (err: any) {
      pendingRotation.current = null;
      setRotationPending(false);
      setError(err.message || 'Failed to eject participant and rotate key.');
      return false;
    }
  }, [role, ecdhPrivateKey, participants]);

  // Creator Ends Room Early
  const endRoom = useCallback(async (): Promise<boolean> => {
    if (role !== 'CREATOR') return false;

    try {
      const res = await fetch(`/api/chat/rooms/${encodeURIComponent(roomId)}/end`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${sessionToken}`,
          'Content-Type': 'application/json'
        }
      });
      return res.ok;
    } catch {
      return false;
    }
  }, [roomId, sessionToken, role]);

  return {
    connectionStatus, rotationPending,
    epochKeys: epochKeys.current,
    messages,
    participants: Array.from(participants.values()),
    pendingRequests,
    error,
    sendMessage,
    sendVoiceNote,
    resolveJoinRequest,
    ejectParticipant,
    endRoom
  };
}
