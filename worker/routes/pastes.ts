import { validateContent, validateExpiration, validateId, validatePassword, validateViewLimit } from '../utils/validation';
import { MAX_CONTENT_SIZE } from '../config';
import { jsonResponse, errorResponse } from '../utils/response';
import { createPaste, getPaste, unlockPaste } from '../services/paste-service';
import { checkRateLimit } from '../services/rate-limiter';
import { readJsonBody } from '../utils/body-parser';
import type { Env, CreatePasteRequest, UnlockPasteRequest } from '../types';

/** Log only the error name/message and cause chain. Never log stack traces,
 *  which may contain SQL-bound values (content, passwords, hashes). */
function logSafeError(operation: string, error: unknown): void {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` | cause: ${error.cause.message}` : '';
    console.error(`[${operation}] ${error.name}: ${error.message}${cause}`);
  } else {
    console.error(`[${operation}] Unknown error`);
  }
}

export async function handleCreatePaste(request: Request, env: Env): Promise<Response> {
  // Reject obviously oversized requests before parsing the body
  const contentLength = request.headers.get('Content-Length');
  if (contentLength && parseInt(contentLength, 10) > MAX_CONTENT_SIZE + 1024) {
    return errorResponse('Request body too large.', 413);
  }

  // Dev-only rate limiting (production uses Cloudflare Rate Limiting rules)
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  const rateCheck = checkRateLimit(ip);
  if (!rateCheck.allowed) {
    return errorResponse('Too many requests. Please try again later.', 429);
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
    const result = await createPaste(env.DB, body.content, body.expiration, body.password, body.viewLimit);
    return jsonResponse(result, 201);
  } catch (error) {
    logSafeError('createPaste', error);
    return errorResponse('An internal error occurred. Please try again.', 500);
  }
}

export async function handleGetPaste(id: string, env: Env): Promise<Response> {
  if (!validateId(id)) {
    return errorResponse('Paste not found.', 404);
  }

  try {
    const result = await getPaste(env.DB, id);
    if ('error' in result) {
      return errorResponse(result.error, result.status);
    }
    return jsonResponse(result.paste);
  } catch (error) {
    logSafeError('getPaste', error);
    return errorResponse('An internal error occurred. Please try again.', 500);
  }
}

export async function handleUnlockPaste(id: string, request: Request, env: Env): Promise<Response> {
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
    const result = await unlockPaste(env.DB, id, body.password);
    if ('error' in result) {
      return errorResponse(result.error, result.status);
    }
    return jsonResponse(result.paste);
  } catch (error) {
    logSafeError('unlockPaste', error);
    return errorResponse('An internal error occurred. Please try again.', 500);
  }
}
