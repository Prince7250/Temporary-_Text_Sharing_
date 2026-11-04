import { validateContent, validateExpiration, validateId, validatePassword, validateViewLimit } from '../utils/validation';
import { MAX_CONTENT_SIZE } from '../config';
import { jsonResponse, errorResponse } from '../utils/response';
import { createPaste, getPaste, unlockPaste } from '../services/paste-service';
import { checkRateLimit } from '../services/rate-limiter';
import { readJsonBody } from '../utils/body-parser';
import { timingSafeEqualWebCrypto } from './dr';
import type { Env, CreatePasteRequest, UnlockPasteRequest } from '../types';

/** Log only the error name/message and cause chain. Never log stack traces,
 *  which may contain SQL-bound values (content, passwords, hashes). */
function logSafeError(operation: string, error: unknown): void {
  if (error instanceof Error) {
    let msg = error.message;
    if (msg.includes('postgres://') || msg.includes('postgresql://') || msg.includes('password')) {
      msg = 'Database error (sanitized)';
    }
    const cause = error.cause instanceof Error ? ` | cause: ${error.cause.message}` : '';
    console.error(`[${operation}] ${error.name}: ${msg}${cause}`);
  } else {
    console.error(`[${operation}] Unknown error`);
  }
}

export async function handleCreatePaste(request: Request, env: Env): Promise<Response> {
  const rawContentType = request.headers.get('Content-Type') || '';
  const contentType = rawContentType.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return errorResponse('Unsupported Media Type. Expected application/json.', 415);
  }

  // Reject obviously oversized requests before parsing the body
  const contentLength = request.headers.get('Content-Length');
  if (contentLength && parseInt(contentLength, 10) > MAX_CONTENT_SIZE + 1024) {
    return errorResponse('Request body too large.', 413);
  }

  // Dev-only rate limiting (production uses Cloudflare Rate Limiting rules)
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  
  // SECURITY NOTE: This is a temporary bypass STRICTLY for staging load tests (Grafana Cloud k6).
  // This must never be configured in production to prevent DDoS.
  const bypassToken = request.headers.get('X-Bypass-Token');
  const isStaging = new URL(request.url).hostname === 'pastedrop-staging.princeagrawal7250.workers.dev';
  let isLoadTestBypass = false;
  if (isStaging && env.LOAD_TEST_BYPASS_TOKEN && bypassToken) {
    isLoadTestBypass = await timingSafeEqualWebCrypto(bypassToken, env.LOAD_TEST_BYPASS_TOKEN);
  }

  if (!isLoadTestBypass) {
    const rateCheck = checkRateLimit(ip);
    if (!rateCheck.allowed) {
      return errorResponse('Too many requests. Please try again later.', 429);
    }
  }

  let body: CreatePasteRequest;
  try {
    body = await readJsonBody<CreatePasteRequest>(request, MAX_CONTENT_SIZE + 1024);
  } catch (err: any) {
    if (err.message === 'Payload too large') {
      return errorResponse('Request body too large.', 413);
    }
    return errorResponse('Invalid JSON body.', 400);
  }

  const contentValidation = validateContent(body.content);
  if (!contentValidation.valid) {
    return errorResponse(contentValidation.error!, 400);
  }

  const expirationValidation = validateExpiration(body.expiration);
  if (!expirationValidation.valid) {
    return errorResponse(expirationValidation.error!, 400);
  }

  const passwordValidation = validatePassword(body.password);
  if (!passwordValidation.valid) {
    return errorResponse(passwordValidation.error!, 400);
  }

  const viewLimitValidation = validateViewLimit(body.viewLimit);
  if (!viewLimitValidation.valid) {
    return errorResponse(viewLimitValidation.error!, 400);
  }

  try {
    const result = await createPaste(env, body.content, body.expiration, body.password, body.viewLimit);
    if ('error' in result) {
      return errorResponse(result.error, result.status);
    }
    return jsonResponse(result, 201);
  } catch (error) {
    logSafeError('createPaste', error);
    return errorResponse('Service Unavailable', 503);
  }
}

export async function handleGetPaste(id: string, request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!validateId(id)) {
    const res = errorResponse('Paste not found.', 404); res.headers.set('X-Cache', 'BYPASS'); return res;
  }

  // Define a deterministic cache key using the full request URL
  const cacheKey = new Request(request.url);
  const cache = (caches as any).default;

  try {
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      const response = new Response(cachedResponse.body, cachedResponse);
      response.headers.set('X-Cache', 'HIT');
      return response;
    }
  } catch (err) {
    // Ignore cache lookup errors, fallback to DB
    console.error('Cache match error:', err);
  }

  try {
    const result = await getPaste(env, id);
    if ('error' in result) {
      const res = errorResponse(result.error, result.status);
      res.headers.set('X-Cache', 'BYPASS');
      return res;
    }

    const res = jsonResponse(result.paste);

    // Cache Eligibility: No password, no expiration, no view limit
    // Note: getPaste returns 401 if a password exists, so if we reach here it has no password.
    const isEligible = result.paste.expiresAt === null && result.paste.viewsRemaining === null;

    if (isEligible) {
      // These pastes are completely immutable and public
      res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      res.headers.set('X-Cache', 'MISS');
      
      const cacheResponse = res.clone();
      ctx.waitUntil(cache.put(cacheKey, cacheResponse).catch((err: any) => {
        console.error('Cache put error:', err);
      }));
    } else {
      res.headers.set('X-Cache', 'BYPASS');
      res.headers.set('Cache-Control', 'no-store, max-age=0');
    }

    return res;
  } catch (error) {
    logSafeError('getPaste', error);
    return errorResponse('Service Unavailable', 503);
  }
}

export async function handleUnlockPaste(id: string, request: Request, env: Env): Promise<Response> {
  const rawContentType = request.headers.get('Content-Type') || '';
  const contentType = rawContentType.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return errorResponse('Unsupported Media Type. Expected application/json.', 415);
  }

  if (!validateId(id)) {
    return errorResponse('Paste not found.', 404);
  }

  // Dev-only rate limiting for unlock (recommend strict WAF rules in prod)
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  const rateCheck = checkRateLimit(`${ip}_unlock`); // separate bucket
  if (!rateCheck.allowed) {
    return errorResponse('Too many unlock attempts. Please try again later.', 429);
  }

  let body: UnlockPasteRequest;
  try {
    body = await readJsonBody<UnlockPasteRequest>(request, 10 * 1024); // 10KB max
  } catch (err: any) {
    if (err.message === 'Payload too large') {
      return errorResponse('Request body too large.', 413);
    }
    return errorResponse('Invalid JSON body.', 400);
  }

  try {
    const result = await unlockPaste(env, id, body.password);
    if ('error' in result) {
      return errorResponse(result.error, result.status);
    }
    return jsonResponse(result.paste);
  } catch (error) {
    logSafeError('unlockPaste', error);
    return errorResponse('Service Unavailable', 503);
  }
}
