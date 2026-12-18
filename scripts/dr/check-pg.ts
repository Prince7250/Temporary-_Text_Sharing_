import { PostgresAdapter } from '../../worker/db/postgres';
import dotenv from 'dotenv';
dotenv.config();

async function run() {
  const connectionString = process.env.HYPERDRIVE_CONNECTION_STRING;
  if (!connectionString) throw new Error('HYPERDRIVE_CONNECTION_STRING is required');
  const pg = new PostgresAdapter(connectionString);
  const state = await (pg as any).withClient(async (c: any) => {
    const res = await c.query('SELECT * FROM system_state WHERE id = 1');
    return res.rows[0];
  });
  console.log('PG state:', state);
  
  const pgPastes = await (pg as any).withClient(async (c: any) => {
    const res = await c.query('SELECT COUNT(*) FROM pastes');
    return res.rows[0].count;
  });
  console.log('PG pastes:', pgPastes);

  const pgTombs = await (pg as any).withClient(async (c: any) => {
    const res = await c.query('SELECT COUNT(*) FROM sync_tombstones');
    return res.rows[0].count;
  });
  console.log('PG tombstones:', pgTombs);
}

run().catch(console.error);
