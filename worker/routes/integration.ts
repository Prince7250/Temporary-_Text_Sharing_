import type { Env } from '../types';
import { D1Adapter } from '../db/d1';
import { PostgresAdapter } from '../db/postgres';
import { errorResponse } from '../utils/response';

export async function runIntegrationTests(req: Request, env: Env) {
  if (env.ENVIRONMENT !== 'staging') return new Response('Not staging', { status: 403 });

  try {
    const d1Adapter = new D1Adapter(env.DB);
    if (!env.HYPERDRIVE) return errorResponse('Database binding unavailable.', 503);
    const pgAdapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
    
    const d1State = await d1Adapter.getAuthorityState();
    const pgState = await pgAdapter.getAuthorityState();

    return new Response(JSON.stringify({ d1State, pgState }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (err: any) {
    return errorResponse('Internal server error.', 500);
  }
}
