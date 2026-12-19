import { isParticipantId } from '../sessionIdentity';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import {
  deriveKeysFromPassword,
  generateRoomMasterKey,
  wrapRoomMasterKey,
  generateEcdhKeypair,
  bufToHex,
  uint8ArrayToBase64
} from '../crypto/e2ee';

interface CreateRoomModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export function CreateRoomModal({ isOpen, onClose }: CreateRoomModalProps) {
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(isOpen, dialogRef, onClose);

  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [joinMode, setJoinMode] = useState<'DIRECT' | 'APPROVAL'>('DIRECT');
  const [expiration, setExpiration] = useState<'5m' | '10m' | '30m' | '1h'>('10m');
  const [capacity, setCapacity] = useState(5);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Recovery Key step after successful creation
  const [createdRoomId, setCreatedRoomId] = useState<string | null>(null);
  const [recoverySecret, setRecoverySecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  if (!isOpen) return null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedName = displayName.trim();
    if (trimmedName.length < 2 || trimmedName.length > 30) {
      setError('Display name must be between 2 and 30 characters.');
      return;
    }

    if (password.length < 8) {
      setError('Room password must be at least 8 characters.');
      return;
    }

    setLoading(true);

    try {
      // 1. Generate 16-byte random salts
      const saltAuthBytes = new Uint8Array(16);
      const saltWrapBytes = new Uint8Array(16);
      crypto.getRandomValues(saltAuthBytes);
      crypto.getRandomValues(saltWrapBytes);

      const saltAuthHex = bufToHex(saltAuthBytes);
      const saltWrapHex = bufToHex(saltWrapBytes);

      // 2. Derive Server Auth Verifier and Client Key-Wrap Key via HKDF
      const { authVerifierHex, keyWrapKey } = await deriveKeysFromPassword(password, saltAuthHex, saltWrapHex);

      // 3. Generate Random 256-bit Room Master Key
      const roomMasterKey = await generateRoomMasterKey();

      // 4. Wrap Room Master Key for Direct Join
      const wrapped = await wrapRoomMasterKey(roomMasterKey, keyWrapKey);

      // 5. Generate Creator Ephemeral P-256 ECDH Keypair
      const ecdhKp = await generateEcdhKeypair();

      // 6. Submit Room Creation to Server
      const res = await fetch('/api/chat/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          passwordVerifier: authVerifierHex,
          passwordSalt: saltAuthHex,
          clientSaltWrap: saltWrapHex,
          wrappedRoomKey: wrapped.ciphertext,
          wrappedKeyIv: wrapped.iv,
          joinMode,
          capacity,
          expiration,
          creatorDisplayName: trimmedName,
          creatorEcdhPublicKey: ecdhKp.publicKeyBase64
        })
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to create private room.');
      }

      if (!isParticipantId(data.creatorParticipantId)) {
        throw new Error('Room creation returned an invalid creator identity.');
      }
      // 7. Store Creator Session Credentials in browser sessionStorage
      const rawRoomKey = await crypto.subtle.exportKey('raw', roomMasterKey);
      const rawEcdhPriv = await crypto.subtle.exportKey('pkcs8', ecdhKp.privateKey);

      const sessionData = {
        roomId: data.roomId,
        sessionToken: data.creatorToken,
        participantId: data.creatorParticipantId,
        displayName: trimmedName,
        role: 'CREATOR',
        roomKeyBase64: uint8ArrayToBase64(new Uint8Array(rawRoomKey)),
        ecdhPrivateKeyBase64: uint8ArrayToBase64(new Uint8Array(rawEcdhPriv)),
        expiresAt: data.expiresAt
      };

      sessionStorage.setItem(`txtli_chat_session_${data.roomId}`, JSON.stringify(sessionData));

      setCreatedRoomId(data.roomId);
      setRecoverySecret(data.creatorRecoverySecret);
      setLoading(false);
    } catch (err: any) {
      setLoading(false);
      setError(err.message || 'Error creating private room.');
    }
  };

  const handleCopyRecovery = () => {
    if (!recoverySecret) return;
    navigator.clipboard.writeText(recoverySecret);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleEnterRoom = () => {
    if (createdRoomId) {
      navigate(`/chat/${createdRoomId}`);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-txtli-ink/55 p-4" role="dialog" aria-modal="true" aria-label="Create private room">
      <div ref={dialogRef} className="chat-entry-card relative max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-txtli-border bg-white p-6 shadow-xl sm:p-8">
        <button
          type="button"
          onClick={onClose}
          data-dialog-initial-focus
          className="absolute top-4 right-4 text-slate-400 hover:text-slate-600"
          aria-label="Close"
        >
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>

        {recoverySecret ? (
          <div>
            <div className="w-12 h-12 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center mx-auto mb-4">
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
            </div>

            <h3 className="text-2xl font-bold text-txtli-ink text-center mb-1">
              Private Room Created!
            </h3>
            <p className="text-xs text-slate-500 text-center mb-5">
              Save your Master Recovery Key below. Because Txtli has zero accounts, this is the only way to retain creator privileges if your browser is closed.
            </p>

            <div className="bg-txtli-canvas border border-txtli-border rounded-xl p-3 mb-4">
              <div className="text-[11px] font-mono text-slate-800 break-all select-all font-semibold">
                {recoverySecret}
              </div>
            </div>

            <div className="flex gap-3">
              <button
                type="button"
                onClick={handleCopyRecovery}
                className="btn-secondary flex-1 py-2 text-xs"
              >
                {copied ? 'Copied!' : 'Copy Key'}
              </button>
              <button
                type="button"
                onClick={handleEnterRoom}
                className="btn-primary flex-1 py-2 text-xs"
              >
                Enter Chat Room
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleCreate}>
            <h3 className="text-2xl font-bold text-txtli-ink mb-1">
              Create Private Room
            </h3>
            <p className="text-xs text-slate-500 mb-4">
              End-to-end encrypted text and voice in a temporary room.
            </p>

            {error && (
              <div className="bg-red-50 text-red-700 text-xs p-2.5 rounded mb-3 border border-red-200">
                {error}
              </div>
            )}

            <div className="space-y-3.5">
              <div>
                <label htmlFor="chat-create-name" className="block text-xs font-semibold text-slate-700 mb-1">
                  Your Display Name
                </label>
                <input
                  id="chat-create-name"
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="e.g. Alex"
                  maxLength={30}
                  className="form-input text-sm py-1.5"
                />
              </div>

              <div>
                <label htmlFor="chat-create-password" className="block text-xs font-semibold text-slate-700 mb-1">
                  Room Password <span className="text-slate-400 font-normal">(required for entry)</span>
                </label>
                <input
                  id="chat-create-password"
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Minimum 8 characters"
                  minLength={8}
                  className="form-input text-sm py-1.5"
                />
              </div>

              <fieldset>
                <legend className="block text-xs font-semibold text-slate-700 mb-1">
                  Join Mode
                </legend>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    aria-pressed={joinMode === 'DIRECT'}
                    onClick={() => setJoinMode('DIRECT')}
                    className={`py-1.5 px-3 rounded text-xs font-medium border text-center transition-colors ${
                      joinMode === 'DIRECT'
                        ? 'bg-blue-50 border-blue-600 text-blue-700'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    Direct Join
                  </button>
                  <button
                    type="button"
                    aria-pressed={joinMode === 'APPROVAL'}
                    onClick={() => setJoinMode('APPROVAL')}
                    className={`py-1.5 px-3 rounded text-xs font-medium border text-center transition-colors ${
                      joinMode === 'APPROVAL'
                        ? 'bg-blue-50 border-blue-600 text-blue-700'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    Creator Approval
                  </button>
                </div>
              </fieldset>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="chat-create-expiration" className="block text-xs font-semibold text-slate-700 mb-1">
                    Self-Destruct
                  </label>
                  <select
                    id="chat-create-expiration"
                    value={expiration}
                    onChange={(e: any) => setExpiration(e.target.value)}
                    className="form-select text-xs w-full py-1.5"
                  >
                    <option value="5m">5 Minutes</option>
                    <option value="10m">10 Minutes</option>
                    <option value="30m">30 Minutes</option>
                    <option value="1h">1 Hour</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="chat-create-capacity" className="block text-xs font-semibold text-slate-700 mb-1">
                    Max Capacity: {capacity}
                  </label>
                  <input
                    id="chat-create-capacity"
                    type="range"
                    min={2}
                    max={20}
                    value={capacity}
                    onChange={(e) => setCapacity(parseInt(e.target.value, 10))}
                    className="w-full mt-2"
                  />
                </div>
              </div>
            </div>

            <div className="mt-5 flex gap-2 justify-end">
              <button
                type="button"
                onClick={onClose}
                className="btn-secondary py-1.5 px-3 text-xs"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={loading}
                className="btn-primary py-1.5 px-4 text-xs flex items-center gap-1.5"
              >
                {loading ? 'Creating...' : 'Create Room'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
