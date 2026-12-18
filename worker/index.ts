import { handleCreatePaste, handleGetPaste, handleUnlockPaste } from './routes/pastes';
import { addSecurityHeaders, errorResponse } from './utils/response';
import { cleanupExpired } from './services/paste-service';
import { isSyncOperation } from './services/sync-service';
import type { Env } from './types';
import { emitOutboxDiagnostic, type OutboxDiagnosticContext } from './utils/outbox-diagnostics';
import {
  createScheduledDiagnosticContext, createScheduledStatusAccumulator,
  emitScheduledDiagnostic,
  type ScheduledErrorCategory, type ScheduledStage, type ScheduledStageOutcome
} from './utils/scheduled-diagnostics';

// Export Durable Object class for Cloudflare Workers runtime
export { PrivateChatRoom } from './chat/durable-object';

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

      // --- Private Chat Routes (Gated by Feature Flag) ---
      if (pathname.startsWith('/api/chat/')) {
        if (env.PRIVATE_CHAT_ENABLED !== 'true') {
          return errorResponse('Not found.', 404);
        }

        if (pathname === '/api/chat/capability' && request.method === 'GET') {
          return Response.json({ enabled: true }, { headers: { 'Cache-Control': 'no-store' } });
        }
        const { handleCreateChatRoom, proxyToDurableObject } = await import('./chat/routes');

        if (pathname === '/api/chat/rooms' && request.method === 'POST') {
          return handleCreateChatRoom(request, env, ctx);
        }

        const roomInfoMatch = pathname.match(/^\/api\/chat\/rooms\/([^/]+)$/);
        if (roomInfoMatch && request.method === 'GET') {
          return proxyToDurableObject(roomInfoMatch[1], request, env, 'public-info');
        }

        const wsTicketMatch = pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/ws-ticket$/);
        if (wsTicketMatch && request.method === 'POST') {
          return proxyToDurableObject(wsTicketMatch[1], request, env, 'ws-ticket');
        }

        const claimMatch = pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/claim$/);
        if (claimMatch && request.method === 'POST') return proxyToDurableObject(claimMatch[1], request, env, 'claim');

        const joinMatch = pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/join$/);
        if (joinMatch && request.method === 'POST') {
          return proxyToDurableObject(joinMatch[1], request, env, 'join');
        }

        const reclaimMatch = pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/reclaim$/);
        if (reclaimMatch && request.method === 'POST') {
          return proxyToDurableObject(reclaimMatch[1], request, env, 'reclaim');
        }

        const voiceUploadMatch = pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/voice$/);
        if (voiceUploadMatch && request.method === 'POST') {
          return proxyToDurableObject(voiceUploadMatch[1], request, env, 'voice-upload');
        }

        const voiceDownloadMatch = pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/voice\/([^/]+)$/);
        if (voiceDownloadMatch && request.method === 'GET') {
          return proxyToDurableObject(voiceDownloadMatch[1], request, env, `voice-download/${voiceDownloadMatch[2]}`);
        }

        const endMatch = pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/end$/);
        if (endMatch && request.method === 'POST') {
          return proxyToDurableObject(endMatch[1], request, env, 'end');
        }

        const wsMatch = pathname.match(/^\/api\/chat\/ws\/([^/]+)$/);
        if (wsMatch && request.method === 'GET') {
          return proxyToDurableObject(wsMatch[1], request, env, 'ws');
        }

        return errorResponse('Not found.', 404);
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

  async scheduled(controller: any, env: Env, _ctx: ExecutionContext): Promise<void> {
    let diagnostic: ReturnType<typeof createScheduledDiagnosticContext> | undefined;
    const emit = (
      event: Parameters<typeof emitScheduledDiagnostic>[0],
      detail?: Parameters<typeof emitScheduledDiagnostic>[2]
    ): void => {
      if (diagnostic) emitScheduledDiagnostic(event, diagnostic, detail);
    };
    let failureCount = 0;
    let skipCount = 0;
    let aborted = false;
    let intentionalChatSkip = false;
    let outboxSucceeded = true;
    const completeStage = (
      stage: ScheduledStage, outcome: ScheduledStageOutcome, errorCategory?: ScheduledErrorCategory
    ): void => {
      if (outcome === 'partial_failure') {
        failureCount++;
        emit('scheduled_stage_failed', { stage, errorCategory });
      } else if (outcome === 'skipped') {
        skipCount++;
      }
      emit('scheduled_stage_completed', { stage, outcome, errorCategory });
    };
    const failStage = (stage: ScheduledStage, errorCategory: ScheduledErrorCategory): void => {
      failureCount++;
      emit('scheduled_stage_failed', { stage, errorCategory });
    };

    try {
      try {
        const enabled = env.ENVIRONMENT === 'staging' && env.SCHEDULED_DIAGNOSTICS_ENABLED === 'true';
        diagnostic = createScheduledDiagnosticContext(enabled, controller);
      } catch {
        // Diagnostic setup is optional and must not prevent scheduled work.
      }
      emit('scheduled_started');
      emit('scheduled_stage_started', { stage: 'outbox_sweep' });
      try {
        const { runOutboxSweeper } = await import('./services/outbox-sweeper');
        await runOutboxSweeper(env);
        completeStage('outbox_sweep', 'success');
      } catch (error) {
        outboxSucceeded = false;
        emitOutboxDiagnostic('scheduled_sweep_failed', { staging: diagnostic?.staging === true }, error);
        failStage('outbox_sweep', 'outbox_processing_error');
      }

      emit('scheduled_stage_started', { stage: 'paste_cleanup' });
      try {
        const status = createScheduledStatusAccumulator();
        await cleanupExpired(env, status.report);
        const result = status.result();
        completeStage('paste_cleanup', result.outcome, result.category);
      } catch {
        failStage('paste_cleanup', 'paste_cleanup_error');
      }

      emit('scheduled_stage_started', { stage: 'reconciliation' });
      if (!outboxSucceeded) {
        completeStage('reconciliation', 'skipped', 'dependency_unavailable');
      } else try {
        const { runReconciliation } = await import('./services/reconciliation-service');
        const status = createScheduledStatusAccumulator();
        await runReconciliation(env, status.report);
        const result = status.result();
        completeStage('reconciliation', result.outcome, result.category);
      } catch {
        failStage('reconciliation', 'reconciliation_error');
      }

      if (env.PRIVATE_CHAT_ENABLED === 'true') {
        emit('scheduled_stage_started', { stage: 'chat_cleanup' });
        try {
          const { cleanupExpiredChatRooms } = await import('./chat/cleanup');
          const status = createScheduledStatusAccumulator();
          await cleanupExpiredChatRooms(env, status.report);
          const result = status.result();
          completeStage('chat_cleanup', result.outcome, result.category);
        } catch {
          failStage('chat_cleanup', 'unexpected_error');
        }
      } else {
        intentionalChatSkip = true;
        completeStage('chat_cleanup', 'skipped');
      }
    } catch (error) {
      aborted = true;
      throw error;
    } finally {
      emit('scheduled_completed', {
        outcome: aborted ? 'aborted' : failureCount > 0 || skipCount > (intentionalChatSkip ? 1 : 0) ? 'degraded' : 'success',
        failureCount,
        skipCount
      });
    }
  },
  async queue(batch: MessageBatch<any>, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (!env.DB) return;
    const { D1Adapter } = await import('./db/d1');
    const d1Adapter = new D1Adapter(env.DB);

    for (const message of batch.messages) {
      const diagnostic: OutboxDiagnosticContext = { staging: env.ENVIRONMENT === 'staging' };
      try {
        const event = message.body;
        diagnostic.sequenceId = event?.sequence_id;
        diagnostic.operation = event?.operation;
        
        if (Number.isSafeInteger(event?.version) && event.version > 1) {
          // A structurally versioned future event may become readable after an upgrade.
          diagnostic.stage = 'queue_validation';
          throw new Error('Unsupported future Queue version');
        }
        if (!event || event.version !== 1) {
          // Missing/invalid version is a poison-envelope discard, not replication success.
          console.warn('[sync] Dropping unsupported or malformed event');
          message.ack();
          continue;
        }

        if (!event.epoch && event.source !== 'WAKEUP') {
          // An epochless event cannot be fenced; discard it, not as replication success.
          console.warn('[sync] Dropping event without epoch');
          message.ack();
          continue;
        }

        if (event.source !== 'WAKEUP' && (!Number.isSafeInteger(event.epoch) || event.epoch < 0)) {
          diagnostic.stage = 'queue_validation';
          throw new Error('Invalid queue event epoch');
        }

        if (event.source === 'D1') {
          // --- Phase 5I.3: Process D1 outbox event to PG ---
          if (!env.HYPERDRIVE) {
            throw new Error(`[sync] PG database required to process D1 outbox event`);
          }
          const { PostgresAdapter } = await import('./db/postgres');
          const pgAdapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
          const { processD1OutboxEvent } = await import('./services/outbox-sweeper');
          const outcome = await processD1OutboxEvent(event, env, d1Adapter, pgAdapter, diagnostic);
          // DONE means applied; QUARANTINED means a deliberate poison/stale disposition.
          // Both are terminal D1 outcomes, but only DONE is replication success.
          if (outcome !== 'DONE' && outcome !== 'QUARANTINED') {
            throw new Error('D1 outbox outcome unknown');
          }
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
            emitOutboxDiagnostic('queue_event_dropped_stale', diagnostic);
            message.ack();
            continue;
          }

          if (event.epoch > d1State.epoch) {
            throw new Error('D1 lagging behind producer');
          }

          if (d1State.status !== 'STANDBY') {
            throw new Error('D1 authority status conflict');
          }
          if (event.source !== undefined && event.source !== 'PG') {
            diagnostic.stage = 'queue_validation';
            throw new Error('Unsupported Queue source');
          }
          if (!isSyncOperation(event.operation)) {
            diagnostic.stage = 'queue_validation';
            throw new Error('Unsupported replica operation');
          }
          // ----------------------------------------------------

          switch (event.operation) {
            case 'CREATE':
              if (!event.payload || typeof event.payload !== 'object' || typeof event.payload.id !== 'string' || !event.payload.id) {
                diagnostic.stage = 'queue_validation';
                throw new Error('Malformed replica CREATE');
              }
              await d1Adapter.syncCreatePaste(event.payload, event.epoch);
              break;
            case 'UPDATE_VIEWS':
              if (typeof event.pasteId !== 'string' || !event.pasteId ||
                  typeof event.payload?.views_remaining !== 'number' || !Number.isFinite(event.payload.views_remaining)) {
                diagnostic.stage = 'queue_validation';
                throw new Error('Malformed replica UPDATE_VIEWS');
              }
              await d1Adapter.syncUpdateViews(event.pasteId, event.payload.views_remaining, event.epoch);
              break;
            case 'DELETE':
              if (typeof event.pasteId !== 'string' || !event.pasteId || !Number.isFinite(event.timestamp)) {
                diagnostic.stage = 'queue_validation';
                throw new Error('Malformed replica DELETE');
              }
              await d1Adapter.syncDeletePaste(event.pasteId, Math.floor(event.timestamp / 1000), event.epoch);
              break;
            default:
              diagnostic.stage = 'queue_validation';
              throw new Error('Unsupported replica operation');
          }

          message.ack();
        }
      } catch (error) {
        emitOutboxDiagnostic('queue_event_failed', diagnostic, error);
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env, any, any>;
