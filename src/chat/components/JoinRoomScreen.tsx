import { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import {
  deriveKeysFromPassword, deriveEcdhTransportKey, importEcdhPublicKey,
  unwrapRoomMasterKey,
  generateEcdhKeypair,
  uint8ArrayToBase64
} from '../crypto/e2ee';

interface JoinRoomScreenProps {
  roomId: string;
  onJoined: (sessionData: any) => void;
}

interface RoomPublicInfo {
  roomId: string;
  joinMode: string;
  maxCapacity: number;
  activeCount: number;
  passwordSalt: string;
  clientSaltWrap: string;
  expiresAt: string;
  createdAt: string;
  status: string;
}

export function JoinRoomScreen({ roomId, onJoined }: JoinRoomScreenProps) {
  const waiting = useRef<AbortController | null>(null);
  useEffect(() => () => waiting.current?.abort(), [roomId]);
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Room metadata and salts state
  const [roomInfo, setRoomInfo] = useState<RoomPublicInfo | null>(null);
  const [fetchingInfo, setFetchingInfo] = useState(true);
  const [roomTerminated, setRoomTerminated] = useState<'EXPIRED' | 'NOT_FOUND' | null>(null);

  // Approval mode waiting state
  const [isPendingApproval, setIsPendingApproval] = useState(false);
  const [requestId, setRequestId] = useState<string | null>(null);

  // Reclaim Creator authority drawer
  const [showReclaim, setShowReclaim] = useState(false);
  const [recoverySecret, setRecoverySecret] = useState('');
  const [reclaimError, setReclaimError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    async function fetchRoomMetadata() {
      try {
        const res = await fetch(`/api/chat/rooms/${encodeURIComponent(roomId)}`);
        if (!active) return;

        if (res.status === 410) {
          setRoomTerminated('EXPIRED');
          setError('Access to this private room has ended.');
          setFetchingInfo(false);
          return;
        }

        if (res.status === 404) {
          setRoomTerminated('NOT_FOUND');
          setError('Private chat room not found.');
          setFetchingInfo(false);
          return;
        }

        if (!res.ok) {
          setError('Failed to load private room information.');
          setFetchingInfo(false);
          return;
        }

        const data: RoomPublicInfo = await res.json();
        setRoomInfo(data);
        setFetchingInfo(false);
      } catch (err: any) {
        if (!active) return;
        setError(err.message || 'Error connecting to room coordinator.');
        setFetchingInfo(false);
      }
    }

    fetchRoomMetadata();
    return () => { active = false; };
  }, [roomId]);

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedName = displayName.trim();
    if (trimmedName.length < 2 || trimmedName.length > 30) {
      setError('Display name must be between 2 and 30 characters.');
      return;
    }

    if (!password) {
      setError('Room password is required.');
      return;
    }

    if (!roomInfo) {
      setError('Room parameters not loaded. Please refresh.');
      return;
    }

    setLoading(true);

    try {
      // 1. Derive Server Auth Verifier and Client Key-Wrap Key using authentic room salts
      const { authVerifierHex, keyWrapKey } = await deriveKeysFromPassword(
        password,
        roomInfo.passwordSalt,
        roomInfo.clientSaltWrap
      );

      // 2. Generate Ephemeral ECDH Keypair for pairwise forward secrecy
      const ecdhKp = await generateEcdhKeypair();

      // 3. Submit Atomic Join Request
      const res = await fetch(`/api/chat/rooms/${encodeURIComponent(roomId)}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          passwordVerifier: authVerifierHex,
          displayName: trimmedName,
          ecdhPublicKey: ecdhKp.publicKeyBase64
        })
      });

      let data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to join room.');
      }

      if (data.status === 'PENDING_APPROVAL') {
        const { requestId, claimSecret } = data;
        setRequestId(requestId);
        setIsPendingApproval(true);
        const controller = new AbortController();
        waiting.current = controller;
        while (!controller.signal.aborted) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          const claim = await fetch(`/api/chat/rooms/${encodeURIComponent(roomId)}/claim`, {
            method: 'POST', signal: controller.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId, claimSecret })
          });
          if (claim.status === 202) continue;
          if (!claim.ok) throw new Error('Admission declined, expired, or room membership changed.');
          data = await claim.json();
          data.sessionToken = claimSecret;
          break;
        }
        if (controller.signal.aborted) return;
      }

      // If Direct Join admitted immediately:
      if (data.status === 'ADMITTED') {
        let unwrappedRoomKey: CryptoKey | null = null;
        if (data.envelope) {
          const sender = await importEcdhPublicKey(data.envelope.ephemeralPublicKey);
          const transport = await deriveEcdhTransportKey(ecdhKp.privateKey, sender);
          unwrappedRoomKey = await unwrapRoomMasterKey(data.envelope, transport);
        } else if (data.wrappedRoomKey && data.wrappedKeyIv) {
          unwrappedRoomKey = await unwrapRoomMasterKey(
            { ciphertext: data.wrappedRoomKey, iv: data.wrappedKeyIv },
            keyWrapKey
          );
        }

        const rawEcdhPriv = await crypto.subtle.exportKey('pkcs8', ecdhKp.privateKey);
        let rawRoomKeyBase64 = '';
        if (unwrappedRoomKey) {
          const rawRoomKey = await crypto.subtle.exportKey('raw', unwrappedRoomKey);
          rawRoomKeyBase64 = uint8ArrayToBase64(new Uint8Array(rawRoomKey));
        }

        const session = {
          roomId,
          participantId: data.participantId,
          sessionToken: data.sessionToken,
          role: data.role || 'GUEST',
          displayName: trimmedName,
          keyEpoch: data.keyEpoch || 1,
          roomKeyBase64: rawRoomKeyBase64,
          ecdhPrivateKeyBase64: uint8ArrayToBase64(new Uint8Array(rawEcdhPriv))
        };

        sessionStorage.setItem(`txtli_chat_session_${roomId}`, JSON.stringify(session));
        onJoined(session);
        return;
      }

    } catch (err: any) {
      setIsPendingApproval(false);
      setLoading(false);
      setError(err.message || 'Error joining private room.');
    }
  };

  const handleReclaim = async (e: React.FormEvent) => {
    e.preventDefault();
    setReclaimError(null);

    if (!recoverySecret.trim()) {
      setReclaimError('Master Recovery Key required.');
      return;
    }

    setLoading(true);

    try {
      const ecdhKp = await generateEcdhKeypair();
      const res = await fetch(`/api/chat/rooms/${encodeURIComponent(roomId)}/reclaim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recoverySecret: recoverySecret.trim(),
          ecdhPublicKey: ecdhKp.publicKeyBase64,
          displayName: displayName.trim() || 'Creator'
        })
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Invalid recovery key.');
      }

      let rawRoomKeyBase64 = '';
      if (password && data.wrappedRoomKey && data.wrappedKeyIv && (data.saltWrap || roomInfo?.clientSaltWrap)) {
        try {
          const { keyWrapKey } = await deriveKeysFromPassword(
            password,
            roomInfo?.passwordSalt || '00',
            data.saltWrap || roomInfo?.clientSaltWrap || '00'
          );
          const unwrapped = await unwrapRoomMasterKey(
            { ciphertext: data.wrappedRoomKey, iv: data.wrappedKeyIv },
            keyWrapKey
          );
          const raw = await crypto.subtle.exportKey('raw', unwrapped);
          rawRoomKeyBase64 = uint8ArrayToBase64(new Uint8Array(raw));
        } catch {
          // Password optional on recovery
        }
      }

      const session = {
        roomId,
        participantId: data.participantId,
        sessionToken: data.newCreatorToken,
        ecdhPrivateKeyBase64: uint8ArrayToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', ecdhKp.privateKey))),
        role: 'CREATOR',
        displayName: displayName.trim() || 'Creator',
        roomKeyBase64: rawRoomKeyBase64
      };

      sessionStorage.setItem(`txtli_chat_session_${roomId}`, JSON.stringify(session));
      onJoined(session);
    } catch (err: any) {
      setLoading(false);
      setReclaimError(err.message || 'Failed to reclaim creator authority.');
    }
  };

  if (fetchingInfo) {
    return (
      <div className="chat-entry-card mx-auto my-12 max-w-md rounded-2xl border border-txtli-border bg-white p-8 text-center shadow-sm">
        <div className="w-8 h-8 rounded-full border-2 border-blue-600 border-t-transparent animate-spin mx-auto mb-3" />
        <p className="text-xs text-slate-500 font-medium">Connecting to private chat room...</p>
      </div>
    );
  }

  if (roomTerminated) {
    return (
      <div className="chat-entry-card mx-auto my-12 max-w-md rounded-2xl border border-txtli-border bg-white p-8 text-center shadow-sm">
        <div className="w-12 h-12 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center mx-auto mb-4">
          <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m0 0v2m0-2h2m-2 0H10m4-8a4 4 0 11-8 0 4 4 0 018 0z" />
          </svg>
        </div>
        <h3 className="text-base font-bold text-slate-900 mb-1">
          {roomTerminated === 'EXPIRED' ? 'Private Room Expired' : 'Private Room Not Found'}
        </h3>
        <p className="text-xs text-slate-500 mb-6 leading-relaxed">
          {roomTerminated === 'EXPIRED'
            ? 'This ephemeral room has reached its expiration limit. All encryption keys and messages were permanently destroyed.'
            : 'The requested room ID does not exist or may have already been cleaned up.'}
        </p>
        <Link to="/" className="btn-primary py-2 px-4 text-xs font-semibold inline-block">
          Return to Home
        </Link>
      </div>
    );
  }

  if (isPendingApproval) {
    return (
      <div className="chat-entry-card mx-auto my-12 max-w-md rounded-2xl border border-txtli-border bg-white p-8 text-center shadow-sm">
        <div className="w-12 h-12 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center mx-auto mb-4 animate-spin">
          <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </div>
        <h3 className="text-lg font-bold text-slate-900 mb-2">Waiting for Creator Approval</h3>
        <p className="text-xs text-slate-500 mb-4">
          The creator has been notified of your join request. You will be admitted automatically once approved.
        </p>
        <span className="text-[11px] font-mono text-txtli-muted">Request ID: {requestId?.slice(0, 8)}</span>
      </div>
    );
  }

  return (
    <div className="chat-entry-card mx-auto my-12 max-w-md rounded-2xl border border-txtli-border bg-white p-6 shadow-sm sm:p-8">
      <div className="text-center mb-6">
        <h2 className="text-2xl font-bold text-txtli-ink">Join Private Room</h2>
        <p className="text-xs text-slate-500 mt-1">Room ID: <span className="font-mono font-semibold text-slate-700">{roomId}</span></p>
        {roomInfo && (
          <div className="mt-2 flex items-center justify-center gap-2">
            <span className="badge bg-slate-100 text-slate-600 text-[10px]">
              {roomInfo.joinMode === 'DIRECT' ? 'Direct Password Access' : 'Creator Approval Required'}
            </span>
            <span className="badge bg-slate-100 text-slate-600 text-[10px]">
              {roomInfo.activeCount} / {roomInfo.maxCapacity} participants
            </span>
          </div>
        )}
      </div>

      {error && (
        <div className="bg-red-50 text-red-700 text-xs p-3 rounded mb-4 border border-red-200">
          {error}
        </div>
      )}

      <form onSubmit={handleJoin} className="space-y-4">
        <div>
          <label htmlFor="chat-join-name" className="block text-xs font-semibold text-slate-700 mb-1">
            Display Name
          </label>
          <input
            id="chat-join-name"
            type="text"
            required
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="e.g. Jordan"
            maxLength={30}
            className="form-input text-sm py-2"
          />
        </div>

        <div>
          <label htmlFor="chat-join-password" className="block text-xs font-semibold text-slate-700 mb-1">
            Room Password
          </label>
          <input
            id="chat-join-password"
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter room password"
            className="form-input text-sm py-2"
          />
        </div>

        <button
          type="submit"
          disabled={loading}
          className="btn-primary w-full py-2.5 text-sm font-semibold"
        >
          {loading ? 'Joining...' : 'Enter Room'}
        </button>
      </form>

      <div className="mt-6 pt-5 border-t border-slate-100 text-center">
        <button
          type="button"
          onClick={() => setShowReclaim(!showReclaim)}
          className="text-xs text-blue-600 hover:underline"
        >
          {showReclaim ? 'Hide Creator Recovery' : 'Already the creator? Reclaim Authority'}
        </button>

        {showReclaim && (
          <form onSubmit={handleReclaim} className="mt-3 text-left space-y-3">
            {reclaimError && (
              <div className="text-[11px] text-red-600 bg-red-50 p-2 rounded border border-red-200">
                {reclaimError}
              </div>
            )}
            <div>
              <label htmlFor="chat-recovery-key" className="block text-[11px] font-semibold text-slate-600 mb-1">
                Master Recovery Key
              </label>
              <input
                id="chat-recovery-key"
                type="password"
                autoComplete="off"
                required
                value={recoverySecret}
                onChange={(e) => setRecoverySecret(e.target.value)}
                placeholder="txtli-creator-..."
                className="form-input text-xs font-mono py-1.5"
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="btn-secondary w-full py-1.5 text-xs font-semibold"
            >
              Reclaim Creator Status
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
