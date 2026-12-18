/**
 * Txtli Private Chat — Server Cryptographic Utilities
 */

export const PBKDF2_ITERATIONS = 100000;
export const SALT_BYTES = 16;
export const HASH_BYTES = 32;

/**
 * Converts an ArrayBuffer to a hex string.
 */
export function bufToHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  return Array.prototype.map.call(bytes, (x: number) => ('00' + x.toString(16)).slice(-2)).join('');
}

/**
 * Converts a hex string to a Uint8Array safely.
 */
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

/**
 * Performs SHA-256 digest of a string or buffer, returning a lowercase hex string.
 */
export async function hashToken(token: string | Uint8Array): Promise<string> {
  const data = typeof token === 'string' ? new TextEncoder().encode(token) : token;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bufToHex(digest);
}

/**
 * Constant-time comparison of two hexadecimal strings.
 * Prevents timing attacks on verifiers and token comparisons.
 */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;

  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

/**
 * Generates a cryptographically secure random hex token.
 */
export function generateRandomToken(byteLength: number = 32): string {
  const buffer = new Uint8Array(byteLength);
  crypto.getRandomValues(buffer);
  return bufToHex(buffer);
}

/**
 * Hashes a client-supplied password verifier using PBKDF2-SHA256 (100k iterations).
 * Stored as `password_verifier_hash` in database and DO storage.
 */
export async function hashPasswordVerifier(verifierHex: string, saltHex: string): Promise<string> {
  const verifierBytes = hexToBuf(verifierHex);
  const saltBytes = hexToBuf(saltHex);

  const key = await crypto.subtle.importKey(
    'raw',
    verifierBytes,
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    key,
    HASH_BYTES * 8
  );

  return bufToHex(derivedBits);
}

/**
 * Validates a client password verifier against the stored hash in constant time.
 */
export async function verifyPasswordVerifier(
  candidateVerifierHex: string,
  storedHashHex: string,
  saltHex: string
): Promise<boolean> {
  try {
    const computedHash = await hashPasswordVerifier(candidateVerifierHex, saltHex);
    return timingSafeEqualHex(computedHash, storedHashHex);
  } catch {
    return false;
  }
}

// --- Stage 30I: Proof-of-Possession Cryptographic Utilities ---

const BASE64URL_COORD_REGEX = /^[A-Za-z0-9_-]{42,44}$/;

/**
 * Validates that an untrusted object is a valid ECDSA P-256 public key in JWK format.
 */
export function validateClientPublicKeyJwk(jwk: unknown): jwk is JsonWebKey {
  if (!jwk || typeof jwk !== 'object') return false;
  const key = jwk as Record<string, unknown>;
  if (key.kty !== 'EC') return false;
  if (key.crv !== 'P-256') return false;
  if (typeof key.x !== 'string' || !BASE64URL_COORD_REGEX.test(key.x)) return false;
  if (typeof key.y !== 'string' || !BASE64URL_COORD_REGEX.test(key.y)) return false;
  return true;
}

/**
 * Decodes a base64url string to a Uint8Array.
 */
export function base64UrlToUint8Array(base64url: string): Uint8Array {
  let base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Converts a Uint8Array to standard base64.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Converts a standard base64 string to a Uint8Array.
 */
export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Computes canonical SHA-256 fingerprint from ECDSA P-256 public key coordinates (x || y).
 * Returns 64 lowercase hexadecimal characters.
 */
export async function computePublicKeyFingerprint(jwk: JsonWebKey): Promise<string> {
  if (!jwk.x || !jwk.y) {
    throw new Error('Invalid public key coordinates for fingerprinting.');
  }
  const xBytes = base64UrlToUint8Array(jwk.x);
  const yBytes = base64UrlToUint8Array(jwk.y);
  const rawCoords = new Uint8Array(xBytes.length + yBytes.length);
  rawCoords.set(xBytes, 0);
  rawCoords.set(yBytes, xBytes.length);

  const digest = await crypto.subtle.digest('SHA-256', rawCoords);
  return bufToHex(digest);
}

/**
 * Constructs the canonical length-prefixed proof-of-possession payload (CLP-POP-v1).
 * Immune to delimiter injection, field confusion, and cross-context signature replay.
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
 * Verifies an ECDSA P-256 signature (IEEE P1363 raw 64-byte format) against a registered JWK.
 */
export async function verifyEcdsaPopSignature(
  publicKeyJwk: JsonWebKey,
  signatureBase64: string,
  payloadString: string
): Promise<boolean> {
  try {
    if (!signatureBase64 || typeof signatureBase64 !== 'string') return false;
    const sigBytes = base64ToUint8Array(signatureBase64);
    // IEEE P1363 raw ECDSA P-256 signature is strictly 64 bytes (32-byte r || 32-byte s)
    if (sigBytes.length !== 64) return false;

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      publicKeyJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );

    const dataBytes = new TextEncoder().encode(payloadString);
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      cryptoKey,
      sigBytes,
      dataBytes
    );
  } catch {
    return false;
  }
}
