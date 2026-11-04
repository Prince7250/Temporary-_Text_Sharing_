import { handleCreatePaste, handleGetPaste, handleUnlockPaste } from './routes/pastes';
import { addSecurityHeaders, errorResponse } from './utils/response';
import { cleanupExpired } from './services/paste-service';
import type { Env } from './types';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname.startsWith('/api/')) {
      // Handle CORS preflight for API routes (same-origin, but just in case)
      if (request.method === 'OPTIONS') {
        const corsResponse = new Response(null, { status: 204 });
        return addSecurityHeaders(corsResponse);
      }

      if (pathname === '/api/pastes' && request.method === 'POST') {
        return handleCreatePaste(request, env);
      }

      if (pathname.startsWith('/api/dr/')) {
        const { authenticateDrRequest } = await import('./routes/dr');
        const authFailure = await authenticateDrRequest(request, env);
        if (authFailure) return authFailure;

        if (pathname === '/api/dr/test-integration-pg') {
          const { checkStagingState } = await import('./routes/integration2');
          return checkStagingState(request, env);
        }
        if (pathname === '/api/dr/test-integration') {
          const { runIntegrationTests } = await import('./routes/integration');
          return runIntegrationTests(request, env);
        }
        if (pathname === '/api/dr/counts') {
          const { handleDrCounts } = await import('./routes/dr-counts');
          return handleDrCounts(request, env);
        }

        if (pathname === '/api/dr/run-sync') {
          const { runReconciliation } = await import('./services/reconciliation-service');
          const stats = await runReconciliation(env);
          return new Response(JSON.stringify(stats), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        if (pathname === '/api/dr/test-queue') {
          if (!env.DB_SYNC_QUEUE) return errorResponse('Queue not configured', 500);
          await env.DB_SYNC_QUEUE.send({ test: true });
          return new Response(JSON.stringify({ sent: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        const drRoutes = await import('./routes/dr');
        if (pathname === '/api/dr/advance-epoch') return drRoutes.handleDrAdvanceEpoch(request, env);
        if (pathname === '/api/dr/state') return drRoutes.handleDrGetState(request, env);
      }

      const unlockMatch = pathname.match(/^\/api\/pastes\/([^/]+)\/unlock$/);
      if (unlockMatch && request.method === 'POST') {
        return handleUnlockPaste(unlockMatch[1], request, env);
      }

      const pasteMatch = pathname.match(/^\/api\/pastes\/([^/]+)$/);
      if (pasteMatch && request.method === 'GET') {
        return handleGetPaste(pasteMatch[1], request, env, ctx);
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
    } else if (response.ok && (
      pathname === '/' || 
      pathname === '/index.html' || 
      pathname === '/favicon.png' || 
      pathname === '/apple-touch-icon.png' || 
      pathname === '/logo.png' ||
      pathname === '/robots.txt' ||
      pathname === '/sitemap.xml' ||
      pathname === '/og-image.png'
    )) {
      response = new Response(response.body, response);
      response.headers.set('Cache-Control', 'public, max-age=3600');
      
      // Ensure specific content types for SEO files served directly from public/
      if (pathname === '/robots.txt') response.headers.set('Content-Type', 'text/plain');
      if (pathname === '/sitemap.xml') response.headers.set('Content-Type', 'application/xml');
    }
    
    // SEO Whitelist Strategy
    const INDEXABLE_PATHS = new Set(['/', '/faq', '/terms', '/privacy']);
    const robotsTag = INDEXABLE_PATHS.has(pathname) 
      ? 'index, follow' 
      : 'noindex, nofollow, noarchive';

    return addSecurityHeaders(response, robotsTag);
  },

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    try {
      const { runOutboxSweeper } = await import('./services/outbox-sweeper');
      await runOutboxSweeper(env);
      console.log('Scheduled outbox sweep completed.');
    } catch (error) {
      console.error('Scheduled outbox sweep failed:', error);
    }
    try {
      const deleted = await cleanupExpired(env);
      console.log(`Cleanup: deleted ${deleted} expired paste(s).`);
    } catch (error) {
      console.error('Cleanup failed:', error);
    }

    try {
      const { runReconciliation } = await import('./services/reconciliation-service');
      const stats = await runReconciliation(env);
      console.log(`Reconciliation stats:`, stats);
    } catch (error) {
      console.error('Reconciliation failed:', error);
    }
  },
  async queue(batch: MessageBatch<any>, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (!env.DB) return;
    const { D1Adapter } = await import('./db/d1');
    const d1Adapter = new D1Adapter(env.DB);

    for (const message of batch.messages) {
      try {
        const event = message.body;
        
        if (!event || event.version !== 1) {
          console.warn(`[sync] Dropping unsupported or malformed event:`, event);
          message.ack();
          continue;
        }

        if (!event.epoch && event.source !== 'WAKEUP') {
          console.warn(`[sync] Dropping event without epoch:`, event);
          message.ack();
          continue;
        }

        if (event.source === 'D1') {
          // --- Phase 5I.3: Process D1 outbox event to PG ---
          if (!env.HYPERDRIVE) {
            throw new Error(`[sync] PG database required to process D1 outbox event`);
          }
          const { PostgresAdapter } = await import('./db/postgres');
          const pgAdapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
          const { processD1OutboxEvent } = await import('./services/outbox-sweeper');
          await processD1OutboxEvent(event, env, d1Adapter, pgAdapter);
          message.ack();
        } else if (event.source === 'WAKEUP') {
          const { runOutboxSweeper } = await import('./services/outbox-sweeper');
          await runOutboxSweeper(env);
          message.ack();
        } else {
          // --- STAGE 1: Explicit Authority State Validation (PG -> D1 path) ---
          const d1State = await d1Adapter.getAuthorityState();
          if (!d1State) {
            throw new Error(`[sync] D1 authority state unavailable`);
          }

          if (event.epoch < d1State.epoch) {
            console.warn(`[sync] Dropping stale event (epoch ${event.epoch} < local ${d1State.epoch})`);
            message.ack();
            continue;
          }

          if (event.epoch > d1State.epoch) {
            throw new Error(`[sync] D1 lagging behind producer (epoch ${event.epoch} > local ${d1State.epoch})`);
          }

          if (d1State.status !== 'STANDBY') {
            throw new Error(`[sync] Configuration conflict: D1 is at epoch ${d1State.epoch} but status is '${d1State.status}' (expected 'STANDBY')`);
          }
          // ----------------------------------------------------

          switch (event.operation) {
            case 'CREATE':
              if (event.payload) {
                await d1Adapter.syncCreatePaste(event.payload, event.epoch);
              }
              break;
            case 'UPDATE_VIEWS':
              if (event.payload?.views_remaining !== undefined) {
                await d1Adapter.syncUpdateViews(event.pasteId, event.payload.views_remaining, event.epoch);
              }
              break;
            case 'DELETE':
              await d1Adapter.syncDeletePaste(event.pasteId, Math.floor(event.timestamp / 1000), event.epoch);
              break;
            default:
              console.warn(`[sync] Unknown operation: ${event.operation}`);
              break;
          }

          message.ack();
        }
      } catch (error) {
        console.error(`[sync] Error processing event ${message.body?.eventId || message.body?.sequence_id}:`, error);
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env, any, any>;
