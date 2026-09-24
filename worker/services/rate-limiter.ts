/**
 * Development-only rate limiter.
 *
 * PRODUCTION NOTE: In production, rate limiting should be configured using
 * Cloudflare's native Rate Limiting rules in the dashboard or via API:
 *
 * Rule 1 (Creation):
 * - Rule: Match POST /api/pastes
 * - Rate: 20 requests per minute per IP
 * - Action: Block with 429 response
 *
 * Rule 2 (Unlock/Brute-force protection):
 * - Rule: Match POST /api/pastes/:id/unlock
 * - Rate: 5 requests per 10 seconds per IP
 * - Action: Block for 10 seconds with 429 response
 *
 * This in-memory limiter is only for local development with `wrangler dev`.
 * It does NOT work reliably in production because Workers are stateless
 * and distributed across many isolates.
 */

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const DEV_RATE_LIMIT = 30; // requests per window
const DEV_RATE_WINDOW_MS = 60_000; // 1 minute

const store = new Map<string, RateLimitEntry>();

export function checkRateLimit(ip: string): { allowed: boolean; retryAfterSeconds?: number } {
  const now = Date.now();
  const entry = store.get(ip);

  if (!entry || now >= entry.resetAt) {
    store.set(ip, { count: 1, resetAt: now + DEV_RATE_WINDOW_MS });
    return { allowed: true };
  }

  entry.count++;
  if (entry.count > DEV_RATE_LIMIT) {
    const retryAfterSeconds = Math.ceil((entry.resetAt - now) / 1000);
    return { allowed: false, retryAfterSeconds };
  }

  return { allowed: true };
}

export function resetRateLimitStore(): void {
  store.clear();
}
