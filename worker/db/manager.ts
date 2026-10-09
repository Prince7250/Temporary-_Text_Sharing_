import { PostgresAdapter } from './postgres';
import { D1Adapter } from './d1';
import type { DatabaseAdapter } from './adapter';
import { EpochMismatchError, type Env } from '../types';

export async function getActiveDatabase(env: Env): Promise<{ db: DatabaseAdapter; expectedEpoch: number }> {
  if (!env.DB) {
    throw new Error("D1 is required for authority routing.");
  }

  const d1 = new D1Adapter(env.DB);
  const state = await d1.getAuthorityState();
  
  if (!state) {
    throw new Error("Could not read authority state from D1.");
  }

  const expectedEpoch = state.epoch;

  if (state.primary_db === 'D1') {
    if (state.status !== 'PRIMARY') {
      throw new EpochMismatchError('Service temporarily unavailable due to database maintenance or failover.');
    }
    return { db: d1, expectedEpoch };
  } else if (state.primary_db === 'POSTGRES') {
    if (!env.HYPERDRIVE) {
      if (env.ENVIRONMENT === 'production') {
        throw new Error('Production database configuration (HYPERDRIVE) is missing. Failing safely.');
      }
      throw new EpochMismatchError('Service temporarily unavailable due to database maintenance or failover.');
    }
    const pg = new PostgresAdapter(env.HYPERDRIVE.connectionString);
    return { db: pg, expectedEpoch };
  }

  throw new EpochMismatchError(`Unknown primary database: ${state.primary_db}`);
}
