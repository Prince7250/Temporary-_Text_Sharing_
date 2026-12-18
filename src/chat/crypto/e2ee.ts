/**
 * Txtli Private Chat — Client-Side End-to-End Cryptography Engine (Web Crypto)
 * 
 * Provides:
 * - HKDF key separation: Password Verifier vs. Key-Wrapping Key
 * - AES-256-GCM message & voice encryption with unique 96-bit nonces
 * - P-256 ECDH ephemeral key agreement for pairwise key distribution
 * - Forward-secure key rotation bundling for participant ejection
 */

export const AES_GCM_KEY_LENGTH = 256;
export const NONCE_BYTES = 12; // 96 bits

// --- Utility Functions ---

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bufToHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  return Array.prototype.map.call(bytes, (x: number) => ('00' + x.toString(16)).slice(-2)).join('');
}

export function hexToBuf(hex: string): Uint8Array {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error('Invalid hexadecimal string.');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

// --- Key Derivation via HKDF ---

/**
 * Derives both the Server Auth Verifier and the Client Key-Wrapping Key from a password.
 * The Server Verifier is sent to the server; the Key-Wrapping Key is NEVER sent to the server.
 */
export async function deriveKeysFromPassword(
  password: string,
  saltAuthHex: string,
  saltWrapHex: string
): Promise<{ authVerifierHex: string; keyWrapKey: CryptoKey }> {
  const enc = new TextEncoder();
  const passwordKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    { name: 'HKDF' },
    false,
    ['deriveBits', 'deriveKey']
  );

  const saltAuth = hexToBuf(saltAuthHex);
  const saltWrap = hexToBuf(saltWrapHex);

  // 1. Derive K_auth_verifier (for server authentication)
  const authBits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltAuth.buffer as ArrayBuffer,
      info: enc.encode('txtli-auth-verifier-v1')
    },
    passwordKey,
    256
  );
  const authVerifierHex = bufToHex(authBits);

  // 2. Derive K_key_wrap (for AES-256-GCM key wrapping, stays on client)
  const keyWrapKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltWrap.buffer as ArrayBuffer,
      info: enc.encode('txtli-client-key-wrap-v1')
    },
    passwordKey,
    { name: 'AES-GCM', length: AES_GCM_KEY_LENGTH },
    false,
    ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']
  );

  return { authVerifierHex, keyWrapKey };
}

// --- Symmetric Room Master Key Management ---

/**
 * Generates a cryptographically random 256-bit AES-GCM room key.
 */
export async function generateRoomMasterKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey(
    { name: 'AES-GCM', length: AES_GCM_KEY_LENGTH },
    true, // Extractable so it can be wrapped or distributed via ECDH
    ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']
  );
}

/**
 * Wraps the Room Master Key under the password-derived K_key_wrap.
 */
export async function wrapRoomMasterKey(
  roomKey: CryptoKey,
  wrapKey: CryptoKey
): Promise<{ ciphertext: string; iv: string }> {
  const iv = new Uint8Array(NONCE_BYTES);
  crypto.getRandomValues(iv);

  const rawRoomKey = await crypto.subtle.exportKey('raw', roomKey);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    wrapKey,
    rawRoomKey
  );

  return {
    ciphertext: uint8ArrayToBase64(new Uint8Array(ciphertext)),
    iv: uint8ArrayToBase64(iv)
  };
}

/**
 * Unwraps the Room Master Key using the client-side K_key_wrap.
 */
export async function unwrapRoomMasterKey(
  wrapped: { ciphertext: string; iv: string },
  wrapKey: CryptoKey
): Promise<CryptoKey> {
  const iv = base64ToUint8Array(wrapped.iv);
  const ciphertext = base64ToUint8Array(wrapped.ciphertext);

  const rawDecrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    wrapKey,
    ciphertext.buffer as ArrayBuffer
  );

  return crypto.subtle.importKey(
    'raw',
    rawDecrypted,
    { name: 'AES-GCM', length: AES_GCM_KEY_LENGTH },
    true,
    ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']
  );
}

// --- Ephemeral ECDH Key Agreement ---

/**
 * Generates an ephemeral P-256 ECDH keypair for approval mode or key rotation.
 */
export async function generateEcdhKeypair(): Promise<{
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  publicKeyBase64: string;
}> {
  const keypair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );

  const exportedPublic = await crypto.subtle.exportKey('spki', keypair.publicKey);
  const publicKeyBase64 = uint8ArrayToBase64(new Uint8Array(exportedPublic));

  return {
    publicKey: keypair.publicKey,
    privateKey: keypair.privateKey,
    publicKeyBase64
  };
}

/**
 * Imports a peer's Base64 SPKI ECDH public key.
 */
export async function importEcdhPublicKey(base64Spki: string): Promise<CryptoKey> {
  const keyBytes = base64ToUint8Array(base64Spki);
  return crypto.subtle.importKey(
    'spki',
    keyBytes.buffer as ArrayBuffer,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    []
  );
}

/**
 * Derives a pairwise AES-256-GCM transport key between private key and peer public key.
 */
export async function deriveEcdhTransportKey(
  privateKey: CryptoKey,
  peerPublicKey: CryptoKey
): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPublicKey },
    privateKey,
    { name: 'AES-GCM', length: AES_GCM_KEY_LENGTH },
    false,
    ['encrypt', 'decrypt']
  );
}

// --- Message & Audio Encryption / Decryption ---

/**
 * Encrypts a text message with the Room Master Key using AES-256-GCM and a fresh 96-bit nonce.
 */
export async function encryptChatMessage(
  plaintext: string,
  roomKey: CryptoKey
): Promise<{ ciphertext: string; nonce: string }> {
  const iv = new Uint8Array(NONCE_BYTES);
  crypto.getRandomValues(iv);

  const enc = new TextEncoder();
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    roomKey,
    enc.encode(plaintext)
  );

  return {
    ciphertext: uint8ArrayToBase64(new Uint8Array(encrypted)),
    nonce: uint8ArrayToBase64(iv)
  };
}

/**
 * Decrypts a text message with the Room Master Key.
 */
export async function decryptChatMessage(
  ciphertextBase64: string,
  nonceBase64: string,
  roomKey: CryptoKey
): Promise<string> {
  const iv = base64ToUint8Array(nonceBase64);
  const ciphertext = base64ToUint8Array(ciphertextBase64);

  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    roomKey,
    ciphertext.buffer as ArrayBuffer
  );

  return new TextDecoder().decode(decrypted);
}

/**
 * Encrypts an audio array buffer (e.g. voice note) client-side before upload.
 */
export async function encryptAudioBlob(
  audioBuffer: ArrayBuffer,
  roomKey: CryptoKey
): Promise<{ encryptedBuffer: ArrayBuffer; nonceBase64: string }> {
  const iv = new Uint8Array(NONCE_BYTES);
  crypto.getRandomValues(iv);

  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    roomKey,
    audioBuffer
  );

  return {
    encryptedBuffer: encrypted,
    nonceBase64: uint8ArrayToBase64(iv)
  };
}

/**
 * Decrypts an audio array buffer client-side after download.
 */
export async function decryptAudioBlob(
  encryptedBuffer: ArrayBuffer,
  nonceBase64: string,
  roomKey: CryptoKey
): Promise<ArrayBuffer> {
  const iv = base64ToUint8Array(nonceBase64);
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    roomKey,
    encryptedBuffer
  );
}

// --- Forward-Secure Rekeying on Participant Removal ---

/**
 * Generates pairwise encrypted envelopes for each remaining active guest using ECDH.
 */
export async function generateRekeyBundle(
  newRoomKey: CryptoKey,
  creatorPrivateKey: CryptoKey,
  activeGuests: Array<{ id: string; ecdhPublicKeyBase64: string }>
): Promise<Record<string, { ciphertext: string; iv: string; ephemeralPublicKey: string }>> {
  const { x, y, crv, kty } = await crypto.subtle.exportKey('jwk', creatorPrivateKey);
  const senderPublic = await crypto.subtle.importKey('jwk', { x, y, crv, kty }, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  const ephemeralPublicKey = uint8ArrayToBase64(new Uint8Array(await crypto.subtle.exportKey('spki', senderPublic)));
  const rawNewKey = await crypto.subtle.exportKey('raw', newRoomKey);
  const envelopes: Record<string, { ciphertext: string; iv: string; ephemeralPublicKey: string }> = {};

  for (const guest of activeGuests) {
    const peerPubKey = await importEcdhPublicKey(guest.ecdhPublicKeyBase64);
    const transportKey = await deriveEcdhTransportKey(creatorPrivateKey, peerPubKey);

    const iv = new Uint8Array(NONCE_BYTES);
    crypto.getRandomValues(iv);

    const encKey = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
      transportKey,
      rawNewKey
    );

    envelopes[guest.id] = {
      ephemeralPublicKey,
      ciphertext: uint8ArrayToBase64(new Uint8Array(encKey)),
      iv: uint8ArrayToBase64(iv)
    };
  }

  return envelopes;
}

// --- Stage 30I: Browser Proof-of-Possession (ECDSA P-256) Cryptography ---

/**
 * Generates an ephemeral ECDSA P-256 keypair in volatile memory.
 * 
 * SECURITY BOUNDARY:
 * - The private key is created with `extractable: false`, preventing raw key export
 *   via crypto.subtle.exportKey() or serialization leaks.
 * - LIMITATION: Same-origin malicious JavaScript (e.g. XSS or compromised browser extensions
 *   running in the page context) can still invoke crypto.subtle.sign() using the active in-memory
 *   CryptoKey reference. Client endpoint integrity remains an essential prerequisite.
 */
export async function generateEcdsaKeypair(): Promise<{
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  publicKeyJwk: JsonWebKey;
}> {
  const keypair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false, // Private key is non-extractable!
    ['sign', 'verify']
  );

  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keypair.publicKey);

  return {
    publicKey: keypair.publicKey,
    privateKey: keypair.privateKey,
    publicKeyJwk
  };
}

/**
 * Builds the canonical length-prefixed proof-of-possession payload (CLP-POP-v1).
 * Matches server canonical formatting identically.
 */
export function buildCanonicalPopPayload(params: {
  protocol: string;
  roomId: string;
  participantId: string;
  role: string;
  ticketHash: string;
  attemptId: string;
  challengeNonce: string;
  expiresAt: number;
}): string {
  const enc = new TextEncoder();
  const fields = [
    params.protocol,
    params.roomId,
    params.participantId,
    params.role,
    params.ticketHash,
    params.attemptId,
    params.challengeNonce,
    String(params.expiresAt)
  ];
  return 'CLP-POP-v1|' + fields.map(f => `${enc.encode(f).length}:${f}`).join('|') + '|';
}

/**
 * Signs the canonical payload using the non-extractable ECDSA private key.
 * Emits IEEE P1363 raw 64-byte signature encoded as standard base64.
 */
export async function signPopPayload(
  privateKey: CryptoKey,
  payloadString: string
): Promise<string> {
  const dataBytes = new TextEncoder().encode(payloadString);
  const sigBuffer = await crypto.subtle.sign(
    { name: 'ECDSA', hash: { name: 'SHA-256' } },
    privateKey,
    dataBytes
  );
  return uint8ArrayToBase64(new Uint8Array(sigBuffer));
}
