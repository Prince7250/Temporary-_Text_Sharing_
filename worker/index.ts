import { handleCreatePaste, handleGetPaste, handleUnlockPaste } from './routes/pastes';
import { addSecurityHeaders, errorResponse } from './utils/response';
import { cleanupExpired } from './services/paste-service';
import type { Env } from './types';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    // Handle API routes
    if (pathname.startsWith('/api/')) {
      // Handle CORS preflight for API routes (same-origin, but just in case)
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204 });
      }

      if (pathname === '/api/pastes' && request.method === 'POST') {
        return handleCreatePaste(request, env);
      }

      const unlockMatch = pathname.match(/^\/api\/pastes\/([^/]+)\/unlock$/);
      if (unlockMatch && request.method === 'POST') {
        return handleUnlockPaste(unlockMatch[1], request, env);
      }

      const pasteMatch = pathname.match(/^\/api\/pastes\/([^/]+)$/);
      if (pasteMatch && request.method === 'GET') {
        return handleGetPaste(pasteMatch[1], env);
      }

      return errorResponse('Not found.', 404);
    }

    // Serve static assets for all non-API routes
    // The ASSETS binding with SPA fallback handles returning index.html
    // for unknown paths, enabling client-side routing
    let response = await env.ASSETS.fetch(request);
    
    // Vite puts all bundled, hashed static assets in /assets/
    if (response.ok && pathname.startsWith('/assets/')) {
      response = new Response(response.body, response);
      response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (response.ok && (pathname === '/' || pathname === '/index.html' || pathname === '/favicon.png' || pathname === '/apple-touch-icon.png' || pathname === '/logo.png')) {
      response = new Response(response.body, response);
      response.headers.set('Cache-Control', 'public, max-age=3600');
    }
    
    return addSecurityHeaders(response);
  },

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    try {
      const deleted = await cleanupExpired(env.DB);
      console.log(`Cleanup: deleted ${deleted} expired paste(s).`);
    } catch (error) {
      console.error('Cleanup failed:', error);
    }
  },
} satisfies ExportedHandler<Env>;
