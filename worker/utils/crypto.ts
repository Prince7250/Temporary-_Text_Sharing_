export const PBKDF2_ITERATIONS = 100000;
export const SALT_BYTES = 16;
export const HASH_BYTES = 32;

// Utility to convert ArrayBuffer to Hex string
function bufToHex(buffer: ArrayBuffer): string {
  return Array.prototype.map.call(new Uint8Array(buffer), (x: number) => ('00' + x.toString(16)).slice(-2)).join('');
}

// Utility to convert Hex string to Uint8Array
function hexToBuf(hex: string): Uint8Array {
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
      salt: saltBuffer,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    passwordKey,
    HASH_BYTES * 8 // deriveBits takes length in bits
  );

  return {
    hash: bufToHex(hashBuffer),
    salt: bufToHex(saltBuffer)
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
