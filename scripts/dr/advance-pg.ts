import { PostgresAdapter } from '../../worker/db/postgres';
import dotenv from 'dotenv';
dotenv.config();

async function run() {
  const connectionString = process.env.HYPERDRIVE_CONNECTION_STRING;
  if (!connectionString) throw new Error('HYPERDRIVE_CONNECTION_STRING is required');
  const pg = new PostgresAdapter(connectionString);
  const state = await pg.advanceEpoch(1, 'POSTGRES', 'PRIMARY');
  console.log('PG state advanced:', state);
}
run().catch(console.error);
