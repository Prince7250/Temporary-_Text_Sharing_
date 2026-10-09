import { PostgresAdapter } from './worker/db/postgres';
import { D1Adapter } from './worker/db/d1';
export default {
  async fetch(req: Request, env: any) {
    try {
      const pg = new PostgresAdapter(env.HYPERDRIVE.connectionString);
      const pgState = await pg.getAuthorityState();
      
      const d1 = new D1Adapter(env.DB);
      const d1State = await d1.getAuthorityState();
      
      return new Response(JSON.stringify({ pgState, d1State }), {
        headers: { 'content-type': 'application/json' }
      });
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
  }
}
