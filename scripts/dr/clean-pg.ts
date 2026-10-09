import { PostgresAdapter } from '../../worker/db/postgres';
import dotenv from 'dotenv';
dotenv.config();

async function run() {
  const pg = new PostgresAdapter(process.env.HYPERDRIVE_CONNECTION_STRING);
  await (pg as any).withClient(async (c: any) => {
    const r1 = await c.query('DELETE FROM pastes WHERE id IN (\'HERM4MDm\',\'IWcQM7r9\',\'HmHKVrPN\',\'axHekmzR\',\'wsWdW0Rr\')');
    const r2 = await c.query('DELETE FROM sync_tombstones');
    console.log(`Clean PG: deleted ${r1.rowCount} pastes, ${r2.rowCount} tombstones`);
  });
}
run().catch(console.error);
