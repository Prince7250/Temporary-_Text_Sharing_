import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleCreatePaste, handleGetPaste, handleUnlockPaste } from '../routes/pastes';
import * as PasteService from '../services/paste-service';
import { resetRateLimitStore } from '../services/rate-limiter';
import type { Env, GetPasteResponse } from '../types';

const secret = 'SENTINEL_PRIVATE_VALUE_32';
const request = (path: string, body: object) => new Request(`https://example.test${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const context = () => ({ waitUntil: vi.fn() }) as unknown as ExecutionContext;
const publicPaste: GetPasteResponse = {
  id: 'abc12345', content: 'public', createdAt: new Date(0).toISOString(),
  expiresAt: null, viewsRemaining: null,
};

describe('paste-route diagnostic sanitization', () => {
  let logs: string[];

  beforeEach(() => {
    resetRateLimitStore();
    logs = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => { logs.push(args.join(' ')); });
    (globalThis as any).caches = { default: { match: vi.fn().mockResolvedValue(undefined), put: vi.fn().mockResolvedValue(undefined) } };
  });

  afterEach(() => vi.restoreAllMocks());

  it('never serializes top-level or nested causes on create failure', async () => {
    const error = new Error(`top ${secret}`, { cause: new Error(`nested postgres://user:${secret}@host`) });
    error.name = secret;
    error.stack = secret;
    vi.spyOn(PasteService, 'createPaste').mockRejectedValue(error);
    const response = await handleCreatePaste(request('/api/pastes', { content: 'text', expiration: '1h' }), {} as Env);
    expect(response.status).toBe(503);
    expect(logs.join('')).not.toContain(secret);
    expect(logs.join('')).not.toContain('postgres://');
    expect(logs[0]).toBe('[createPaste] failed');
  });

  it('handles arbitrary and throwing error properties without changing GET response', async () => {
    const strange = Object.create(null);
    Object.defineProperty(strange, 'message', { get() { throw new Error(secret); } });
    Object.defineProperty(strange, 'cause', { get() { throw new Error(secret); } });
    vi.spyOn(PasteService, 'getPaste').mockRejectedValue(strange);
    const response = await handleGetPaste('abc12345', new Request('https://example.test/api/pastes/abc12345'), {} as Env, context());
    expect(response.status).toBe(503);
    expect(logs.join('')).not.toContain(secret);
    expect(logs[0]).toBe('[getPaste] failed');
  });

  it('sanitizes unlock failure and preserves its HTTP status', async () => {
    vi.spyOn(PasteService, 'unlockPaste').mockRejectedValue(new Error(secret));
    const response = await handleUnlockPaste('abc12345', request('/api/pastes/abc12345/unlock', { password: 'wrong-password' }), {} as Env);
    expect(response.status).toBe(503);
    expect(logs.join('')).not.toContain(secret);
    expect(logs[0]).toBe('[unlockPaste] failed');
  });

  it('falls back from a cache-match failure without logging its error', async () => {
    (globalThis as any).caches.default.match.mockRejectedValue(new Error(secret));
    vi.spyOn(PasteService, 'getPaste').mockResolvedValue({ paste: { ...publicPaste, expiresAt: new Date().toISOString() } });
    const response = await handleGetPaste('abc12345', new Request('https://example.test/api/pastes/abc12345'), {} as Env, context());
    expect(response.status).toBe(200);
    expect(logs.join('')).not.toContain(secret);
    expect(logs[0]).toBe('Cache match failed');
  });

  it('swallows a cache-put failure without logging its error', async () => {
    (globalThis as any).caches.default.put.mockRejectedValue(new Error(secret));
    vi.spyOn(PasteService, 'getPaste').mockResolvedValue({ paste: publicPaste });
    const ctx = context();
    const response = await handleGetPaste('abc12345', new Request('https://example.test/api/pastes/abc12345'), {} as Env, ctx);
    expect(response.status).toBe(200);
    await (ctx.waitUntil as any).mock.calls[0][0];
    expect(logs.join('')).not.toContain(secret);
    expect(logs[0]).toBe('Cache put failed');
  });

  it('a throwing logger does not replace a service failure or cache fallback', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => { throw new Error(secret); });
    vi.spyOn(PasteService, 'createPaste').mockRejectedValue(new Error(secret));
    const create = await handleCreatePaste(request('/api/pastes', { content: 'text', expiration: '1h' }), {} as Env);
    expect(create.status).toBe(503);

    (globalThis as any).caches.default.match.mockRejectedValue(new Error(secret));
    vi.spyOn(PasteService, 'getPaste').mockResolvedValue({ paste: { ...publicPaste, expiresAt: new Date().toISOString() } });
    const get = await handleGetPaste('abc12345', new Request('https://example.test/api/pastes/abc12345'), {} as Env, context());
    expect(get.status).toBe(200);

    (globalThis as any).caches.default.match.mockResolvedValue(undefined);
    (globalThis as any).caches.default.put.mockRejectedValue(new Error(secret));
    vi.spyOn(PasteService, 'getPaste').mockResolvedValue({ paste: publicPaste });
    const ctx = context();
    const cached = await handleGetPaste('abc12345', new Request('https://example.test/api/pastes/abc12345'), {} as Env, ctx);
    expect(cached.status).toBe(200);
    await expect((ctx.waitUntil as any).mock.calls[0][0]).resolves.toBeUndefined();
  });
});
