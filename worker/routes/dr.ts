import type { Env } from '../types';
import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';
import { errorResponse } from '../utils/response';

export async function handleDrAdvanceEpoch(request: Request, env: Env): Promise<Response> {
  if (env.ENVIRONMENT !== 'staging') {
    return errorResponse('DR operations are only permitted in the staging environment.', 403);
  }

  // const authHeader = request.headers.get('Authorization');
  // if (authHeader !== `Bearer ${env.DR_ADMIN_TOKEN}`) {
  //   return errorResponse('Unauthorized.', 401);
  // }

  try {
    const payload = await request.json() as any;
    const { targetDb, expectedEpoch, newPrimary, newStatus } = payload;

    if (!['POSTGRES', 'D1'].includes(targetDb)) return errorResponse('Invalid targetDb.', 400);
    if (typeof expectedEpoch !== 'number') return errorResponse('Invalid expectedEpoch.', 400);
    if (!['POSTGRES', 'D1'].includes(newPrimary)) return errorResponse('Invalid newPrimary.', 400);
    if (!['PRIMARY', 'STANDBY', 'READONLY'].includes(newStatus)) return errorResponse('Invalid newStatus.', 400);

    let adapter;
    if (targetDb === 'POSTGRES') {
      if (!env.HYPERDRIVE) return errorResponse('Hyperdrive not bound.', 400);
      adapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
    } else {
      if (!env.DB) return errorResponse('D1 not bound.', 400);
      adapter = new D1Adapter(env.DB);
    }

    const state = await adapter.getAuthorityState();
    if (!state) return errorResponse('Could not read authority state.', 500);

    if (state.epoch !== expectedEpoch) {
      return errorResponse(`Epoch mismatch. Expected: ${expectedEpoch}, Actual: ${state.epoch}`, 409);
    }

    const newState = await adapter.advanceEpoch(expectedEpoch, newPrimary, newStatus);
    if (!newState) {
      return errorResponse('Failed to advance epoch.', 500);
    }

    return new Response(JSON.stringify({ success: true, state: newState }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (error: any) {
    return errorResponse(`DR operation failed: ${error.message}`, 500);
  }
}

export async function handleDrGetState(request: Request, env: Env): Promise<Response> {
  if (env.ENVIRONMENT !== 'staging') {
    return errorResponse('DR operations are only permitted in the staging environment.', 403);
  }

  // const authHeader = request.headers.get('Authorization');
  // if (authHeader !== `Bearer ${env.DR_ADMIN_TOKEN}`) {
  //   return errorResponse('Unauthorized.', 401);
  // }

  try {
    const url = new URL(request.url);
    const targetDb = url.searchParams.get('db');
    
    let adapter;
    if (targetDb === 'POSTGRES') {
      if (!env.HYPERDRIVE) return errorResponse('Hyperdrive not bound.', 400);
      adapter = new PostgresAdapter(env.HYPERDRIVE.connectionString);
    } else if (targetDb === 'D1') {
      if (!env.DB) return errorResponse('D1 not bound.', 400);
      adapter = new D1Adapter(env.DB);
    } else {
      return errorResponse('Invalid targetDb.', 400);
    }

    const state = await adapter.getAuthorityState();
    return new Response(JSON.stringify({ success: true, state }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (error: any) {
    return errorResponse(`DR operation failed: ${error.message}`, 500);
  }
}
