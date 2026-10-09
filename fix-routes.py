with open('worker/index.ts', 'r') as f:
    content = f.read()

replacement = """      if (pathname.startsWith('/api/dr/')) {
        if (env.ENVIRONMENT === 'production') {
          return errorResponse('DR operations are only permitted in the staging environment', 403);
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

      const unlockMatch = pathname.match(/^\/api\/pastes\/([^/]+)\/unlock$/);"""

content = content.replace("""      if (pathname === '/api/dr/counts') {
        const { handleDrCounts } = await import('./routes/dr-counts');
        return handleDrCounts(request, env);
      }

      const unlockMatch = pathname.match(/^\/api\/pastes\/([^/]+)\/unlock$/);""", replacement)

with open('worker/index.ts', 'w') as f:
    f.write(content)
