import type { Env } from '../types';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import { errorResponse } from '../utils/response';

/**
 * Constant-time string comparison using Web Crypto SHA-256 and bitwise XOR.
 * Compatible with Cloudflare Workers edge runtime and Node.js environments.
 * 
 * Side-Channel Defense Properties:
 * 1. Hashes both inputs to SHA-256, normalizing input lengths to 32 bytes to eliminate length leakage.
 * 2. Compares the 32-byte digests in a fixed 32-iteration loop using bitwise XOR and OR.
 * 3. Never early-exits on mismatch.
 * 4. Relies exclusively on standard Web Crypto API (crypto.subtle), avoiding Node.js-only APIs.
 */
export async function timingSafeEqualWebCrypto(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const digestA = await crypto.subtle.digest('SHA-256', encoder.encode(a));
  const digestB = await crypto.subtle.digest('SHA-256', encoder.encode(b));

  const viewA = new Uint8Array(digestA);
  const viewB = new Uint8Array(digestB);

  let mismatch = 0;
  for (let i = 0; i < 32; i++) {
    mismatch |= viewA[i] ^ viewB[i];
  }
  return mismatch === 0;
}

/**
 * Enforces environment lockdown and validates administrative Bearer token authentication.
 * 
 * Invariants:
 * 1. Environment Lockdown: Rejects any non-staging environment with HTTP 403.
 * 2. Secret Configuration Guard: Fails closed with HTTP 401 if DR_ADMIN_TOKEN is missing or empty.
 * 3. Header Extraction: Requires 'Authorization: Bearer <token>' with non-empty token.
 * 4. Timing-Safe Matching: Compares provided token with configured secret in constant time.
 * 5. Secret Hygiene: Never logs tokens or headers and returns generic error messages.
 */
export async function authenticateDrRequest(request: Request, env: Env): Promise<Response | null> {
  // 1. Environment Lockdown Guard (fail closed: only staging permitted)
  if (env.ENVIRONMENT !== 'staging') {
    return errorResponse('DR operations are only permitted in the staging environment.', 403);
  }

  // 2. Server Secret Configuration Guard (fail closed if secret missing or empty)
  const expectedToken = env.DR_ADMIN_TOKEN;
  if (!expectedToken || typeof expectedToken !== 'string' || expectedToken.trim() === '') {
    return errorResponse('Unauthorized.', 401);
  }

  // 3. Authorization Header Presence & Format Validation
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || typeof authHeader !== 'string') {
    return errorResponse('Unauthorized.', 401);
  }

  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) {
    return errorResponse('Unauthorized.', 401);
  }

  const providedToken = authHeader.slice(prefix.length).trim();
  if (!providedToken) {
    return errorResponse('Unauthorized.', 401);
  }

  // 4. Constant-Time Token Comparison
  const isValid = await timingSafeEqualWebCrypto(providedToken, expectedToken);
  if (!isValid) {
    return errorResponse('Unauthorized.', 401);
  }

  return null;
}

export async function handleDrAdvanceEpoch(request: Request, env: Env): Promise<Response> {
  const authFailure = await authenticateDrRequest(request, env);
  if (authFailure) {
    return authFailure;
  }

  try {
    const payload = await request.json() as any;
    const { targetDb, expectedEpoch, newPrimary, newStatus } = payload;

    if (!['POSTGRES', 'D1'].includes(targetDb)) return errorResponse('Invalid targetDb.', 400);
    if (typeof expectedEpoch !== 'number') return errorResponse('Invalid expectedEpoch.', 400);
    if (!['POSTGRES', 'D1'].includes(newPrimary)) return errorResponse('Invalid newPrimary.', 400);
    if (!['PRIMARY', 'STANDBY', 'READONLY'].includes(newStatus)) return errorResponse('Invalid newStatus.', 400);

    let adapter;
    if (targetDb === 'POSTGRES') {
      if (!env.HYPERDRIVE) return errorResponse('Hyperdrive not bound.', 400);
      adapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
    } else {
      if (!env.DB) return errorResponse('D1 not bound.', 400);
      adapter = new D1Adapter(env.DB);
    }

    const state = await adapter.getAuthorityState();
    if (!state) return errorResponse('Could not read authority state.', 500);

    if (state.epoch !== expectedEpoch) {
      return errorResponse(`Epoch mismatch. Expected: ${expectedEpoch}, Actual: ${state.epoch}`, 409);
    }

    const newState = await adapter.advanceEpoch(expectedEpoch, newPrimary, newStatus);
    if (!newState) {
      return errorResponse('Failed to advance epoch.', 500);
    }

    return new Response(JSON.stringify({ success: true, state: newState }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (error: any) {
    return errorResponse(`DR operation failed: ${error.message}`, 500);
  }
}

export async function handleDrGetState(request: Request, env: Env): Promise<Response> {
  const authFailure = await authenticateDrRequest(request, env);
  if (authFailure) {
    return authFailure;
  }

  try {
    const url = new URL(request.url);
    const targetDb = url.searchParams.get('db');
    
    let adapter;
    if (targetDb === 'POSTGRES') {
      if (!env.HYPERDRIVE) return errorResponse('Hyperdrive not bound.', 400);
      adapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
    } else if (targetDb === 'D1') {
      if (!env.DB) return errorResponse('D1 not bound.', 400);
      adapter = new D1Adapter(env.DB);
    } else {
      return errorResponse('Invalid targetDb.', 400);
    }

    const state = await adapter.getAuthorityState();
    return new Response(JSON.stringify({ success: true, state }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (error: any) {
    return errorResponse(`DR operation failed: ${error.message}`, 500);
  }
}
