import { PostgresAdapter } from '../../worker/db/postgres';
import dotenv from 'dotenv';
dotenv.config();

async function run() {
  const pg = new PostgresAdapter(process.env.HYPERDRIVE_CONNECTION_STRING);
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
