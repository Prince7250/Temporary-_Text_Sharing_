export const PBKDF2_ITERATIONS = 100000;
export const SALT_BYTES = 16;
export const HASH_BYTES = 32;

function bufToHex(buffer: ArrayBuffer): string {
  return Array.prototype.map.call(new Uint8Array(buffer), (x: number) => ('00' + x.toString(16)).slice(-2)).join('');
}

function hexToBuf(hex: string): Uint8Array {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('Invalid hexadecimal string.');
  }
  const bytes = new Uint8Array(Math.ceil(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export async function hashPassword(password: string, providedSaltHex?: string): Promise<{ hash: string, salt: string }> {
  const enc = new TextEncoder();
  const passwordKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );

  let saltBuffer: Uint8Array;
  if (providedSaltHex) {
    saltBuffer = hexToBuf(providedSaltHex);
  } else {
    saltBuffer = new Uint8Array(SALT_BYTES);
    crypto.getRandomValues(saltBuffer);
  }

  const hashBuffer = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBuffer.buffer as ArrayBuffer,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    passwordKey,
    HASH_BYTES * 8 // deriveBits takes length in bits
  );

  return {
    hash: bufToHex(hashBuffer),
    salt: bufToHex(saltBuffer.buffer as ArrayBuffer)
  };
}

export async function comparePassword(password: string, hash: string, salt: string): Promise<boolean> {
  const { hash: computedHash } = await hashPassword(password, salt);
  // Constant time comparison
  if (computedHash.length !== hash.length) return false;
  
  const a = hexToBuf(computedHash);
  const b = hexToBuf(hash);
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a[i] ^ b[i];
  }
  return result === 0;
}

// Convert Uint8Array to Base64 safely for large arrays without stack overflow
function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// Convert Base64 to Uint8Array
function base64ToUint8Array(base64: string): Uint8Array {
  const binary_string = atob(base64);
  const len = binary_string.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary_string.charCodeAt(i);
  }
  return bytes;
}

async function getEncryptionKey(hexKey: string): Promise<CryptoKey> {
  if (!hexKey || typeof hexKey !== 'string' || hexKey.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(hexKey)) {
    throw new Error('APP_ENCRYPTION_KEY is misconfigured.');
  }
  
  let keyBuffer: Uint8Array;
  try {
    keyBuffer = hexToBuf(hexKey);
  } catch {
    throw new Error('APP_ENCRYPTION_KEY is misconfigured.');
  }

  if (keyBuffer.length !== 32) {
    throw new Error('APP_ENCRYPTION_KEY is misconfigured.');
  }
  
  return await crypto.subtle.importKey(
    'raw',
    keyBuffer.buffer as ArrayBuffer,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptContent(content: string, hexKey: string): Promise<string> {
  const key = await getEncryptionKey(hexKey);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  
  const encoder = new TextEncoder();
  const data = encoder.encode(content);
  
  const ciphertextBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    key,
    data
  );
  
  const ivBase64 = uint8ArrayToBase64(iv);
  const ctBase64 = uint8ArrayToBase64(new Uint8Array(ciphertextBuffer));
  
  return `$v1$${ivBase64}$${ctBase64}`;
}

export async function decryptContent(payload: string, hexKey: string): Promise<string> {
  const parts = payload.split('$');
  if (parts.length !== 4 || parts[1] !== 'v1') throw new Error('Invalid encrypted payload format');
  
  const iv = base64ToUint8Array(parts[2]);
  const ct = base64ToUint8Array(parts[3]);
  const key = await getEncryptionKey(hexKey);
  
  const decryptedBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    key,
    ct.buffer as ArrayBuffer
  );
  
  const decoder = new TextDecoder();
  return decoder.decode(decryptedBuffer);
}
