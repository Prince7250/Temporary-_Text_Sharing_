import { PostgresAdapter } from './postgres';
import { D1Adapter } from './d1';
import type { DatabaseAdapter } from './adapter';
import type { Env } from '../types';

export function getDatabase(env: Env): DatabaseAdapter {
  if (env.HYPERDRIVE) {
    return new PostgresAdapter(env.HYPERDRIVE.connectionString);
  }
  
  // Production MUST never silently fall back to D1. Fail safe if HYPERDRIVE is broken/missing.
  if (env.ENVIRONMENT === 'production') {
    throw new Error('Production database configuration (HYPERDRIVE) is missing. Failing safely.');
  }
  
  if (env.DB) {
    return new D1Adapter(env.DB);
  }
  
  throw new Error("No database configured");
}
