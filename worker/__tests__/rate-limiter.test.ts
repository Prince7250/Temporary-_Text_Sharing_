import { describe, it, expect, beforeEach } from 'vitest';
import { checkRateLimit, resetRateLimitStore } from '../services/rate-limiter';

describe('checkRateLimit (dev mode)', () => {
  beforeEach(() => {
    resetRateLimitStore();
  });

  it('allows requests under the limit', () => {
    for (let i = 0; i < 30; i++) {
      const result = checkRateLimit('127.0.0.1');
      expect(result.allowed).toBe(true);
    }
  });

  it('blocks requests over the limit', () => {
    for (let i = 0; i < 30; i++) {
      checkRateLimit('127.0.0.1');
    }
    const result = checkRateLimit('127.0.0.1');
    expect(result.allowed).toBe(false);
    expect(result.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('tracks different IPs separately', () => {
    for (let i = 0; i < 30; i++) {
      checkRateLimit('1.1.1.1');
    }
    // 1.1.1.1 should be limited
    expect(checkRateLimit('1.1.1.1').allowed).toBe(false);
    // 2.2.2.2 should still be allowed
    expect(checkRateLimit('2.2.2.2').allowed).toBe(true);
  });
});
