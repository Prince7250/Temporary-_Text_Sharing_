import { isParticipantId } from '../chat/sessionIdentity';
import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { JoinRoomScreen } from '../chat/components/JoinRoomScreen';
import { ChatRoomView } from '../chat/components/ChatRoomView';
import { base64ToUint8Array } from '../chat/crypto/e2ee';

export interface ChatSessionData {
  roomId: string;
  participantId: string;
  sessionToken: string;
  role: 'CREATOR' | 'GUEST';
  displayName: string;
  roomKey: CryptoKey;
  ecdhPrivateKey?: CryptoKey;
  expiresAt?: string;
  [key: string]: unknown;
}

/**
 * Normalizes session authentication tokens with backward compatibility for legacy creator sessions.
 * Rule:
 * 1. If rawSession.sessionToken is a valid non-empty string, preserve it.
 * 2. Otherwise, if rawSession.role === 'CREATOR' and rawSession.creatorToken is a valid non-empty string, use that value as sessionToken.
 * 3. Guest sessions NEVER receive creator-token fallback.
 */
export function normalizeSessionToken(rawSession: {
  sessionToken?: unknown;
  creatorToken?: unknown;
  role?: unknown;
}): string | undefined {
  if (typeof rawSession.sessionToken === 'string' && rawSession.sessionToken.trim().length > 0) {
    return rawSession.sessionToken.trim();
  }
  if (rawSession.role === 'CREATOR' && typeof rawSession.creatorToken === 'string' && rawSession.creatorToken.trim().length > 0) {
    return rawSession.creatorToken.trim();
  }
  return undefined;
}

export function ChatRoomPage() {
  const { roomId } = useParams<{ roomId: string }>();
  const navigate = useNavigate();

  const [session, setSession] = useState<ChatSessionData | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!roomId) {
      navigate('/');
      return;
    }

    const storedJson = sessionStorage.getItem(`txtli_chat_session_${roomId}`);
    if (storedJson) {
      try {
        const parsed = JSON.parse(storedJson);
        initializeSession(parsed);
      } catch {
        setLoading(false);
      }
    } else {
      setLoading(false);
    }
  }, [roomId, navigate]);

  const initializeSession = async (rawSession: any) => {
    try {
      if (rawSession.role === 'CREATOR' && !isParticipantId(rawSession.participantId)) {
        // Let the owner use the recovery-secret form to obtain the authoritative identity.
        setSession(null);
        setLoading(false);
        return;
      }
      let roomKey: CryptoKey | null = null;
      let ecdhPrivateKey: CryptoKey | undefined = undefined;

      if (rawSession.roomKeyBase64) {
        const rawBytes = base64ToUint8Array(rawSession.roomKeyBase64);
        roomKey = await crypto.subtle.importKey(
          'raw',
          rawBytes.buffer as ArrayBuffer,
          { name: 'AES-GCM', length: 256 },
          true,
          ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']
        );
      }

      if (rawSession.ecdhPrivateKeyBase64) {
        const privBytes = base64ToUint8Array(rawSession.ecdhPrivateKeyBase64);
        ecdhPrivateKey = await crypto.subtle.importKey(
          'pkcs8',
          privBytes.buffer as ArrayBuffer,
          { name: 'ECDH', namedCurve: 'P-256' },
          true,
          ['deriveKey', 'deriveBits']
        );
      }

      const sessionToken = normalizeSessionToken(rawSession);

      const previousKeys: Record<number, CryptoKey> = {};
      for (const [epoch, encoded] of Object.entries(rawSession.previousKeys || {})) {
        if (typeof encoded === 'string') previousKeys[Number(epoch)] = await crypto.subtle.importKey('raw', base64ToUint8Array(encoded).buffer as ArrayBuffer, 'AES-GCM', false, ['decrypt']);
      }
      setSession({
        ...rawSession,
        previousKeys,
        sessionToken,
        roomKey,
        ecdhPrivateKey
      });
      setLoading(false);
    } catch (err) {
      console.error('Failed to import session keys:', err);
      setLoading(false);
    }
  };

  const handleJoined = (newSessionData: any) => {
    initializeSession(newSessionData);
  };

  const handleLeave = () => {
    if (roomId) {
      sessionStorage.removeItem(`txtli_chat_session_${roomId}`);
    }
    navigate('/');
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-32 text-txtli-muted text-sm">
        Loading private chat session...
      </div>
    );
  }

  if (!roomId) return null;

  return (
    <div className="chat-room-page">
      {!session ? (
        <JoinRoomScreen roomId={roomId} onJoined={handleJoined} />
      ) : (
        <ChatRoomView key={session.roomId + session.participantId} session={session} onLeave={handleLeave} />
      )}
    </div>
  );
}
