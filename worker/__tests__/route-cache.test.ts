import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleGetPaste } from '../routes/pastes';
import * as PasteService from '../services/paste-service';
import type { Env, GetPasteResponse } from '../types';

describe('Edge Caching Logic (handleGetPaste)', () => {
  let mockEnv: Env;
  let mockCtx: ExecutionContext;
  let cacheStore: Map<string, Response>;

  beforeEach(() => {
    mockEnv = {} as Env;
    
    // Mock the global caches object
    cacheStore = new Map();
    const mockCache = {
      match: vi.fn(async (req: Request) => cacheStore.get(req.url)),
      put: vi.fn(async (req: Request, res: Response) => {
        cacheStore.set(req.url, res.clone());
      }),
    };
    (global as any).caches = { default: mockCache };

    mockCtx = {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    vi.spyOn(PasteService, 'getPaste').mockClear();
  });

  it('A. Unlimited + no password + no expiration -> cached and served', async () => {
    const pasteRes: GetPasteResponse = {
      id: 'uNLiM123',
      content: 'test content',
      createdAt: new Date().toISOString(),
      expiresAt: null,
      viewsRemaining: null,
    };
    
    vi.spyOn(PasteService, 'getPaste').mockResolvedValue({ paste: pasteRes });

    const req = new Request('https://txtli.in/api/pastes/uNLiM123');

    // First request -> Cache Miss
    let res = await handleGetPaste('uNLiM123', req, mockEnv, mockCtx);
    expect(res.headers.get('X-Cache')).toBe('MISS');
    expect(res.headers.get('Cache-Control')).toContain('public, max-age=31536000, immutable');
    
    expect(mockCtx.waitUntil).toHaveBeenCalled();
    // Simulate what waitUntil does (resolves the promise)
    await (mockCtx.waitUntil as any).mock.calls[0][0];

    // Second request -> Cache Hit
    res = await handleGetPaste('uNLiM123', req, mockEnv, mockCtx);
    expect(res.headers.get('X-Cache')).toBe('HIT');
    expect(PasteService.getPaste).toHaveBeenCalledTimes(1); // Only called once!
  });

  it('B. Password protected -> never cached (BYPASS)', async () => {
    vi.spyOn(PasteService, 'getPaste').mockResolvedValue({ error: 'PASSWORD_REQUIRED', status: 401 });

    const req = new Request('https://txtli.in/api/pastes/pAsS1234');
    const res = await handleGetPaste('pAsS1234', req, mockEnv, mockCtx);
    
    expect(res.status).toBe(401);
    expect(res.headers.get('X-Cache')).toBe('BYPASS');
    expect(mockCtx.waitUntil).not.toHaveBeenCalled();
  });

  it('C. max_views = 1 -> never cached (BYPASS)', async () => {
    const pasteRes: GetPasteResponse = {
      id: 'mAxX1234',
      content: 'burn after reading',
      createdAt: new Date().toISOString(),
      expiresAt: null,
      viewsRemaining: 0, // In our implementation it becomes 0 when consumed
    };
    
    vi.spyOn(PasteService, 'getPaste').mockResolvedValue({ paste: pasteRes });

    const req = new Request('https://txtli.in/api/pastes/mAxX1234');
    const res = await handleGetPaste('mAxX1234', req, mockEnv, mockCtx);
    
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache')).toBe('BYPASS');
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(mockCtx.waitUntil).not.toHaveBeenCalled();
  });

  it('F. Expiring paste -> never cached (BYPASS)', async () => {
    const pasteRes: GetPasteResponse = {
      id: 'eXpP1234',
      content: 'short lived',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 100000).toISOString(),
      viewsRemaining: null,
    };
    
    vi.spyOn(PasteService, 'getPaste').mockResolvedValue({ paste: pasteRes });

    const req = new Request('https://txtli.in/api/pastes/eXpP1234');
    const res = await handleGetPaste('eXpP1234', req, mockEnv, mockCtx);
    
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache')).toBe('BYPASS');
    expect(res.headers.get('Cache-Control')).toContain('no-store');
  });

  it('G. Missing paste -> 404 is never cached (BYPASS)', async () => {
    vi.spyOn(PasteService, 'getPaste').mockResolvedValue({ error: 'Paste not found.', status: 404 });

    const req = new Request('https://txtli.in/api/pastes/mIsS1234');
    const res = await handleGetPaste('mIsS1234', req, mockEnv, mockCtx);
    
    expect(res.status).toBe(404);
    expect(res.headers.get('X-Cache')).toBe('BYPASS');
  });

  it('does not log database error details or change the response when logging fails', async () => {
    const secret = 'private-paste-content-and-connection-secret';
    vi.spyOn(PasteService, 'getPaste').mockRejectedValue(
      new Error(`Database failure: ${secret}`, { cause: new Error(`nested: ${secret}`) })
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('logger failed'); });
    const req = new Request('https://txtli.in/api/pastes/tEsT1234');
    const res = await handleGetPaste('tEsT1234', req, mockEnv, mockCtx);
    expect(res.status).toBe(503);
    expect(log).toHaveBeenCalledWith('[getPaste] failed');
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    log.mockRestore();
  });
});
