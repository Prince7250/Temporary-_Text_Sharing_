import { PostgresAdapter } from './worker/db/postgres.js';
import dotenv from 'dotenv';
dotenv.config();

async function run() {
  const pg = new PostgresAdapter(process.env.HYPERDRIVE_CONNECTION_STRING);
  const state = await pg.advanceEpoch(1, 'POSTGRES', 'PRIMARY');
  console.log('PG state advanced:', state);
}
run().catch(console.error);
