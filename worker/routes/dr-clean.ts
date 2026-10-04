import { PostgresAdapter } from '../db/postgres';
import { D1Adapter } from '../db/d1';

export async function handleDrClean(request: Request, env: any) {
  const pg = new PostgresAdapter(env.HYPERDRIVE.connectionString);
  const d1 = new D1Adapter(env.DB);
  
  await (pg as any).withClient(async (c: any) => {
    await c.query("DELETE FROM pastes WHERE id IN ('HERM4MDm','IWcQM7r9','HmHKVrPN','axHekmzR','wsWdW0Rr')");
    await c.query("DELETE FROM sync_tombstones");
  });

  await env.DB.prepare("DELETE FROM pastes WHERE id IN ('HERM4MDm','IWcQM7r9','HmHKVrPN','axHekmzR','wsWdW0Rr')").run();
  await env.DB.prepare("DELETE FROM sync_tombstones").run();

  return new Response("cleaned both");
}
