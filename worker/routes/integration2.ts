import type { Env } from '../types';
import { Client } from 'pg';

export async function checkStagingState(req: Request, env: Env) {
  if (env.ENVIRONMENT !== 'staging') return new Response('Not staging', { status: 403 });
  try {
    const url = new URL(req.url);
    const pasteId = url.searchParams.get('id');

    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    await client.connect();

    const res = await client.query(`SELECT * FROM pastes WHERE id = '${pasteId}'`);
    
    await client.end();
    return new Response(JSON.stringify(res.rows), { status: 200 });
  } catch (err: any) {
    return new Response(err.stack, { status: 500 });
  }
}
