import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';

export async function handleDrPhaseB(request: Request, env: any) {
  const pg = new PostgresAdapter(env.HYPERDRIVE.connectionString);
  
  const ids = ['chHPunMz', 'm9cDsehR', 'RxsmJI01', '94rDs8ub', 'iFM9oGfE'];
  const pgPastes = await (pg as any).withClient(async (c: any) => {
    const res = await c.query('SELECT * FROM pastes WHERE id = ANY($1)', [ids]);
    return res.rows;
  });
  
  const d1Pastes = [];
  for (const id of ids) {
    const res = await env.DB.prepare('SELECT * FROM pastes WHERE id = ?').bind(id).first();
    if (res) d1Pastes.push(res);
  }
  
  const d1Tombs = await env.DB.prepare('SELECT * FROM sync_tombstones WHERE id = ?').bind('iFM9oGfE').first();
  const pgTombs = await (pg as any).withClient(async (c: any) => {
    const res = await c.query('SELECT * FROM sync_tombstones WHERE id = $1', ['iFM9oGfE']);
    return res.rows[0];
  });

  return new Response(JSON.stringify({
    pg: pgPastes,
    d1: d1Pastes,
    tombs: { d1: d1Tombs, pg: pgTombs }
  }));
}
