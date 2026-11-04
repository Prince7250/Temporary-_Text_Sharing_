import type { Env } from '../types';
import { Client } from 'pg';
import { validateId } from '../utils/validation';
import { errorResponse } from '../utils/response';
import { authenticateDrRequest } from './dr';

export async function checkStagingState(req: Request, env: Env): Promise<Response> {
  // Defense-in-depth: Enforce staging environment and administrative Bearer token authentication
  const authFailure = await authenticateDrRequest(req, env);
  if (authFailure) return authFailure;

  const url = new URL(req.url);
  const pasteId = url.searchParams.get('id');

  if (!pasteId || !validateId(pasteId)) {
    return errorResponse('Invalid paste ID.', 400);
  }

  if (!env.HYPERDRIVE?.connectionString) {
    return errorResponse('Hyperdrive not configured.', 500);
  }

  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  try {
    await client.connect();
    // Non-sensitive diagnostic allowlist: strictly exclude content, password_hash, and password_salt
    const res = await client.query(
      'SELECT id, created_at, expires_at, views_remaining, version FROM pastes WHERE id = $1',
      [pasteId]
    );

    // Application-layer response projection: sanitize rows to approved diagnostic fields only
    const sanitizedRows = res.rows.map((row: any) => ({
      id: row.id,
      created_at: row.created_at,
      expires_at: row.expires_at,
      views_remaining: row.views_remaining,
      version: row.version
    }));

    return new Response(JSON.stringify(sanitizedRows), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (err: any) {
    return errorResponse('Internal server error.', 500);
  } finally {
    await client.end().catch(() => {});
  }
}
