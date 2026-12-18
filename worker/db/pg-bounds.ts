import type { Client } from 'pg';

export function abandonPostgresClient(client: Client): void {
  try { client.connection?.stream?.destroy(); } catch { /* already closed */ }
}

/** A timed-out client is destroyed; the caller must never reuse it. */
async function boundedFinalizer(client: Client, operation: () => Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abandonPostgresClient(client);
          reject(new Error('PostgreSQL finalizer deadline exceeded'));
        }, 2000);
      })
    ]);
    return true;
  } catch {
    abandonPostgresClient(client);
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function boundedPostgresRollback(client: Client): Promise<boolean> {
  return boundedFinalizer(client, () => client.query('ROLLBACK'));
}

export function boundedPostgresEnd(client: Client): Promise<boolean> {
  return boundedFinalizer(client, () => client.end());
}
