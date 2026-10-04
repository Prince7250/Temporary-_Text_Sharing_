import { PostgresAdapter } from '../db/postgres';

export async function handleDrCounts(request: Request, env: any) {
  const pg = new PostgresAdapter(env.HYPERDRIVE.connectionString);

  const pgPastes = await (pg as any).withClient((c: any) => c.query('SELECT * FROM pastes'));
  const pgTombs = await (pg as any).withClient((c: any) => c.query('SELECT * FROM sync_tombstones'));
  const pgSystemState = await (pg as any).withClient((c: any) => c.query('SELECT * FROM system_state'));

  return new Response(JSON.stringify({
    pg: {
      pastes: pgPastes.rows,
      tombs: pgTombs.rows,
      systemState: pgSystemState.rows
    }
  }));
}
