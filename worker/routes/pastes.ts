import { validateContent, validateExpiration, validateId } from '../utils/validation';
import { MAX_CONTENT_SIZE } from '../config';
import { jsonResponse, errorResponse } from '../utils/response';
import { createPaste, getPaste } from '../services/paste-service';
import { checkRateLimit } from '../services/rate-limiter';
import type { Env, CreatePasteRequest } from '../types';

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
    body = await request.json() as CreatePasteRequest;
  } catch {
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

  try {
    const result = await createPaste(env.DB, body.content, body.expiration);
    return jsonResponse(result, 201);
  } catch {
    return errorResponse('An internal error occurred. Please try again.', 500);
  }
}

export async function handleGetPaste(id: string, env: Env): Promise<Response> {
  if (!validateId(id)) {
    return errorResponse('Invalid paste ID format.', 400);
  }

  try {
    const result = await getPaste(env.DB, id);
    if ('error' in result) {
      return errorResponse(result.error, result.status);
    }
    return jsonResponse(result.paste);
  } catch {
    return errorResponse('An internal error occurred. Please try again.', 500);
  }
}
