import { Client } from 'pg';
import { PasteRow, SystemState, EpochMismatchError } from '../types';
import type { DatabaseAdapter } from './adapter';
import { emitOutboxDiagnostic, validatedSqlstate, type OutboxDiagnosticContext } from '../utils/outbox-diagnostics';
import { isSyncOperation } from '../services/sync-service';

export class PostgresAdapter implements DatabaseAdapter {
  constructor(private connectionString: string) {}
  private activeClients = new Set<Client>();

  /** Closing the transport is essential: a client-side timeout alone does not cancel SQL. */
  abortActiveClients(): void {
    for (const client of this.activeClients) {
      try { client.connection?.stream?.destroy(); } catch { /* already closed */ }
    }
  }

  private async boundedWork<T>(client: Client, work: () => Promise<T>, timeoutMs: number, diagnostic?: OutboxDiagnosticContext): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (diagnostic) emitOutboxDiagnostic('pg_operation_deadline', diagnostic);
            try { client.connection?.stream?.destroy(); } catch { /* already closed */ }
            reject(new Error('PostgreSQL operation deadline exceeded'));
          }, timeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async boundedEnd(client: Client): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.end(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            try { client.connection?.stream?.destroy(); } catch { /* already closed */ }
            reject(new Error('PostgreSQL disposal deadline exceeded'));
          }, 2000);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async withClient<T>(fn: (client: Client) => Promise<T>, diagnostic?: OutboxDiagnosticContext, phase?: 'preflight' | 'apply'): Promise<T> {
    const client = new Client({
      connectionString: this.connectionString,
      connectionTimeoutMillis: 5000,
      query_timeout: 8000
    });
    this.activeClients.add(client);
    if (diagnostic) {
      diagnostic.stage = 'pg_connect';
      diagnostic.connectionPhase = phase;
      emitOutboxDiagnostic('pg_connect_started', diagnostic);
    }
    let primaryFailure = false;
    try {
      await this.boundedWork(client, () => client.connect(), 5000, diagnostic);
      if (diagnostic) emitOutboxDiagnostic('pg_connect_succeeded', diagnostic);
      return await this.boundedWork(client, () => fn(client), 15000, diagnostic);
    } catch (error) {
      primaryFailure = true;
      if (diagnostic) {
        const code = validatedSqlstate(error);
        let clientReadTimeout = false;
        try { clientReadTimeout = error instanceof Error && error.message === 'Query read timeout'; } catch { /* hostile error */ }
        if (code === '57014' || clientReadTimeout) emitOutboxDiagnostic('pg_query_timeout', diagnostic);
        if (code === '55P03') emitOutboxDiagnostic('pg_lock_timeout', diagnostic);
      }
      throw error;
    } finally {
      try {
        if (!primaryFailure && diagnostic) diagnostic.stage = 'pg_disconnect';
        await this.boundedEnd(client);
      } catch (closeError) {
        // A close failure must not replace an earlier transaction/rollback error.
        if (!primaryFailure) throw closeError;
      } finally {
        this.activeClients.delete(client);
      }
    }
  }

  private async withFencedTransaction<T>(expectedEpoch: number, fn: (client: Client) => Promise<T>, expectedStatus: string = 'PRIMARY', diagnostic?: OutboxDiagnosticContext): Promise<T> {
    return this.withClient(async (client) => {
      if (diagnostic) {
        diagnostic.stage = 'pg_begin';
        emitOutboxDiagnostic('pg_begin_started', diagnostic);
      }
      await client.query('BEGIN');
      if (diagnostic) emitOutboxDiagnostic('pg_begin_succeeded', diagnostic);
      let commitStarted = false;
      try {
        // SET LOCAL stays within this transaction under Hyperdrive pooling.
        await client.query("SET LOCAL statement_timeout = '7000ms'");
        await client.query("SET LOCAL lock_timeout = '3000ms'");
        if (diagnostic) {
          diagnostic.stage = 'pg_authority';
          diagnostic.connectionPhase = 'fence';
          emitOutboxDiagnostic('pg_authority_started', diagnostic);
        }
        const { rows } = await client.query(
          `SELECT 1 FROM system_state WHERE id = 1 AND epoch = $1 AND status = $2 FOR SHARE`,
          [expectedEpoch, expectedStatus]
        );
        if (rows.length === 0) {
          throw new EpochMismatchError(`Epoch mismatch or database is not ${expectedStatus}. Expected epoch: ${expectedEpoch}`);
        }
        if (diagnostic) emitOutboxDiagnostic('pg_authority_succeeded', diagnostic);

        if (diagnostic) diagnostic.stage = 'pg_apply';
        if (diagnostic) emitOutboxDiagnostic('pg_apply_started', diagnostic);
        const result = await fn(client);
        if (diagnostic) emitOutboxDiagnostic('pg_apply_succeeded', diagnostic);
        if (diagnostic) {
          diagnostic.stage = 'pg_commit';
          emitOutboxDiagnostic('pg_commit_started', diagnostic);
        }
        commitStarted = true;
        await client.query('COMMIT');
        if (diagnostic) emitOutboxDiagnostic('pg_commit_succeeded', diagnostic);
        return result;
      } catch (err) {
        const originalStage = diagnostic?.stage;
        // A lost COMMIT response is outcome-unknown. Never issue a blind retry or ACK.
        if (commitStarted) {
          try { client.connection?.stream?.destroy(); } catch { /* already closed */ }
          throw err;
        }
        let rollbackTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            client.query('ROLLBACK'),
            new Promise<never>((_, reject) => {
              rollbackTimer = setTimeout(() => {
                try { client.connection?.stream?.destroy(); } catch { /* already closed */ }
                reject(new Error('PostgreSQL rollback deadline exceeded'));
              }, 2000);
            })
          ]);
        } catch (rollbackError) {
          if (diagnostic) {
            diagnostic.stage = 'pg_rollback';
            emitOutboxDiagnostic('pg_rollback_failed', diagnostic, rollbackError, originalStage);
            diagnostic.stage = originalStage;
          }
        } finally {
          if (rollbackTimer !== undefined) clearTimeout(rollbackTimer);
        }
        throw err;
      }
    }, diagnostic, 'apply');
  }

  async insertPaste(paste: PasteRow, expectedEpoch: number): Promise<boolean> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const result = await client.query(`
        INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO NOTHING
      `, [
        paste.id,
        paste.content,
        paste.created_at,
        paste.expires_at,
        paste.password_hash,
        paste.password_salt,
        paste.max_views,
        paste.views_remaining
      ]);
      return result.rowCount !== null && result.rowCount > 0;
    });
  }

  async getPaste(id: string): Promise<PasteRow | null> {
    return this.withClient(async (client) => {
      const { rows } = await client.query<PasteRow>(`
        SELECT id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining
        FROM pastes WHERE id = $1
      `, [id]);
      return rows[0] || null;
    });
  }

  async deletePaste(id: string, expectedEpoch: number): Promise<void> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const now = Math.floor(Date.now() / 1000);
      await client.query('INSERT INTO sync_tombstones (id, deleted_at, epoch) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [id, now, expectedEpoch]);
      await client.query('DELETE FROM pastes WHERE id = $1', [id]);
    });
  }

  async decrementViewLimitGet(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const updateRes = await client.query<PasteRow>(`
        UPDATE pastes
        SET views_remaining = views_remaining - 1
        WHERE id = $1
          AND password_hash IS NULL
          AND (expires_at IS NULL OR expires_at > $2)
          AND views_remaining > 1
        RETURNING id, content, created_at, expires_at, max_views, views_remaining
      `, [id, now]);
      return (updateRes.rows && updateRes.rows.length > 0) ? updateRes.rows[0] : null;
    });
  }

  async deleteAndReturnGet(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const deleteRes = await client.query<PasteRow>(`
        DELETE FROM pastes
        WHERE id = $1
          AND password_hash IS NULL
          AND (expires_at IS NULL OR expires_at > $2)
          AND views_remaining = 1
        RETURNING id, content, created_at, expires_at, max_views, views_remaining
      `, [id, now]);
      const row = (deleteRes.rows && deleteRes.rows.length > 0) ? deleteRes.rows[0] : null;
      if (row) {
        await client.query('INSERT INTO sync_tombstones (id, deleted_at, epoch) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [id, Math.floor(Date.now()/1000), expectedEpoch]);
      }
      return row;
    });
  }

  async decrementViewLimitUnlock(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const updateRes = await client.query<PasteRow>(`
        UPDATE pastes
        SET views_remaining = CASE WHEN views_remaining IS NOT NULL THEN views_remaining - 1 ELSE NULL END
        WHERE id = $1
          AND (expires_at IS NULL OR expires_at > $2)
          AND (views_remaining IS NULL OR views_remaining > 1)
        RETURNING id, content, created_at, expires_at, max_views, views_remaining
      `, [id, now]);
      return (updateRes.rows && updateRes.rows.length > 0) ? updateRes.rows[0] : null;
    });
  }

  async deleteAndReturnUnlock(id: string, now: number, expectedEpoch: number): Promise<PasteRow | null> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const deleteRes = await client.query<PasteRow>(`
        DELETE FROM pastes
        WHERE id = $1
          AND (expires_at IS NULL OR expires_at > $2)
          AND views_remaining = 1
        RETURNING id, content, created_at, expires_at, max_views, views_remaining
      `, [id, now]);
      const row = (deleteRes.rows && deleteRes.rows.length > 0) ? deleteRes.rows[0] : null;
      if (row) {
        await client.query('INSERT INTO sync_tombstones (id, deleted_at, epoch) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [id, Math.floor(Date.now()/1000), expectedEpoch]);
      }
      return row;
    });
  }

  async cleanupExpired(now: number, batchSize: number, expectedEpoch: number): Promise<string[]> {
    return this.withFencedTransaction(expectedEpoch, async (client) => {
      const result = await client.query<{ id: string }>(`
        DELETE FROM pastes
        WHERE id IN (
          SELECT id FROM pastes
          WHERE expires_at IS NOT NULL AND expires_at < $1
          LIMIT $2
        )
        RETURNING id
      `, [now, batchSize]);
      const deletedIds = result.rows.map(r => r.id);
      if (deletedIds.length > 0) {
        // Insert tombstones for all deleted pastes
        const values = deletedIds.map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`).join(', ');
        const args = deletedIds.flatMap(id => [id, Math.floor(Date.now() / 1000), expectedEpoch]);
        await client.query(`INSERT INTO sync_tombstones (id, deleted_at, epoch) VALUES ${values} ON CONFLICT (id) DO NOTHING`, args);
      }
      return deletedIds;
    });
  }

  async getPastesBatch(lastId: string, limit: number): Promise<PasteRow[]> {
    return this.withClient(async (client) => {
      const result = await client.query(`
        SELECT * FROM pastes
        WHERE id > $1
        ORDER BY id ASC
        LIMIT $2
      `, [lastId, limit]);
      return result.rows as PasteRow[];
    });
  }

  async getPastesByIds(ids: string[]): Promise<PasteRow[]> {
    if (ids.length === 0) return [];
    return this.withClient(async (client) => {
      const result = await client.query(`
        SELECT * FROM pastes
        WHERE id = ANY($1)
      `, [ids]);
      return result.rows as PasteRow[];
    });
  }

  async getAuthorityState(diagnostic?: OutboxDiagnosticContext): Promise<SystemState | null> {
    return this.withClient(async (client) => {
      if (diagnostic) {
        diagnostic.stage = 'pg_authority';
        diagnostic.connectionPhase = 'preflight';
        emitOutboxDiagnostic('pg_authority_started', diagnostic);
      }
      const result = await client.query(`SELECT * FROM system_state WHERE id = 1`);
      if (diagnostic) emitOutboxDiagnostic('pg_authority_succeeded', diagnostic);
      return result.rows[0] ? (result.rows[0] as SystemState) : null;
    }, diagnostic, 'preflight');
  }

  async advanceEpoch(expectedEpoch: number, newPrimary: string, newStatus: string): Promise<SystemState | null> {
    const now = Math.floor(Date.now() / 1000);
    return this.withClient(async (client) => {
      const result = await client.query(`
        UPDATE system_state
        SET epoch = epoch + 1, primary_db = $1, status = $2, updated_at = $3
        WHERE id = 1 AND epoch = $4
        RETURNING *
      `, [newPrimary, newStatus, now, expectedEpoch]);

      return result.rows[0] ? (result.rows[0] as SystemState) : null;
    });
  }

  async syncForceUpsert(paste: PasteRow, expectedEpoch: number): Promise<void> {
    await this.withFencedTransaction(expectedEpoch, async (client) => {
      await client.query(`
        INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO UPDATE SET
          content = EXCLUDED.content,
          created_at = EXCLUDED.created_at,
          expires_at = EXCLUDED.expires_at,
          password_hash = EXCLUDED.password_hash,
          password_salt = EXCLUDED.password_salt,
          max_views = EXCLUDED.max_views,
          views_remaining = EXCLUDED.views_remaining
      `, [
        paste.id, paste.content, paste.created_at, paste.expires_at,
        paste.password_hash, paste.password_salt, paste.max_views, paste.views_remaining
      ]);
    }, 'STANDBY'); // MUST be STANDBY to run reverse sync!
  }

  async syncDeletePaste(id: string, deletedAt: number, expectedEpoch: number): Promise<void> {
    await this.withFencedTransaction(expectedEpoch, async (client) => {
      await client.query('INSERT INTO sync_tombstones (id, deleted_at, epoch) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [id, deletedAt, expectedEpoch]);
      await client.query(`DELETE FROM pastes WHERE id = $1`, [id]);
    }, 'STANDBY');
  }

  async getTombstonesBatch(lastId: string, limit: number): Promise<{id: string, deleted_at: number, epoch: number | null}[]> {
    return this.withClient(async (client) => {
      const res = await client.query(
        `SELECT id, deleted_at, epoch FROM sync_tombstones WHERE id > $1 ORDER BY id ASC LIMIT $2`,
        [lastId, limit]
      );
      return res.rows.map((row: any) => ({
        id: row.id,
        deleted_at: parseInt(row.deleted_at),
        epoch: row.epoch
      }));
    });
  }
  async applyOutboxEvent(event: any, diagnostic?: OutboxDiagnosticContext): Promise<'ACK' | 'QUARANTINE'> {
    // A permanently unsupported event is poison, never an applied no-op.
    if (!isSyncOperation(event?.operation)) return 'QUARANTINE';
    return this.withFencedTransaction(event.epoch, async (client) => {
      // Version checks and writes for one paste must observe one serial timeline.
      // A transaction-scoped lock also covers IDs with no paste/tombstone row yet.
      if (diagnostic) emitOutboxDiagnostic('pg_lock_started', diagnostic);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [event.pasteId]);
      if (diagnostic) emitOutboxDiagnostic('pg_lock_succeeded', diagnostic);
      // 1. Fetch current version from pastes and sync_tombstones
      const pasteRes = await client.query('SELECT version, content, views_remaining FROM pastes WHERE id = $1', [event.pasteId]);
      const currentPaste = pasteRes.rows[0];

      const tombstoneRes = await client.query('SELECT version FROM sync_tombstones WHERE id = $1', [event.pasteId]);
      const currentTombstone = tombstoneRes.rows[0];

      const targetVersion = Math.max(currentPaste?.version || 0, currentTombstone?.version || 0);

      // 2. Validate version
      if (event.paste_version < targetVersion) {
        // Event is strictly older than what we have in this epoch timeline. Safely ACK (superseded).
        return 'ACK';
      }

      if (event.paste_version === targetVersion) {
        // Same version collision. Verify if identical duplicate.
        if (event.operation === 'CREATE') {
          if (
            currentPaste &&
            (!currentTombstone || currentTombstone.version < targetVersion) &&
            event.payload &&
            currentPaste.content === event.payload.content &&
            currentPaste.views_remaining === (event.payload.views_remaining ?? null)
          ) {
            return 'ACK'; // Safe duplicate
          }
        } else if (event.operation === 'UPDATE_VIEWS') {
          if (
            currentPaste &&
            (!currentTombstone || currentTombstone.version < targetVersion) &&
            event.payload &&
            typeof event.payload.views_remaining === 'number' &&
            currentPaste.views_remaining === event.payload.views_remaining
          ) {
            return 'ACK'; // Safe duplicate
          }
        } else if (event.operation === 'DELETE') {
          if (currentTombstone) {
            return 'ACK'; // Safe duplicate
          }
        }
        return 'QUARANTINE';
      }

      // 3. Apply operation
      if (event.operation === 'CREATE') {
        const p = event.payload;
        await client.query(`
          INSERT INTO pastes (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (id) DO UPDATE SET
            content = EXCLUDED.content,
            created_at = EXCLUDED.created_at,
            expires_at = EXCLUDED.expires_at,
            password_hash = EXCLUDED.password_hash,
            password_salt = EXCLUDED.password_salt,
            max_views = EXCLUDED.max_views,
            views_remaining = EXCLUDED.views_remaining,
            version = EXCLUDED.version
        `, [
          event.pasteId, p.content, p.created_at, p.expires_at,
          p.password_hash || null, p.password_salt || null, p.max_views, p.views_remaining, event.paste_version
        ]);
        
        await client.query('DELETE FROM sync_tombstones WHERE id = $1', [event.pasteId]);
      } else if (event.operation === 'UPDATE_VIEWS') {
        const p = event.payload;
        if (!p || typeof p.views_remaining !== 'number') {
          console.warn('[sync] UPDATE_VIEWS malformed payload');
          return 'QUARANTINE';
        }
        // If the row is missing entirely, we quarantine the event because we cannot safely insert an incomplete paste row.
        const updateRes = await client.query(`
          UPDATE pastes 
          SET views_remaining = $1, version = $2 
          WHERE id = $3
          RETURNING id
        `, [p.views_remaining, event.paste_version, event.pasteId]);
        
        if (updateRes.rowCount === 0) {
          console.warn('[sync] UPDATE_VIEWS target missing');
          return 'QUARANTINE';
        }
      } else if (event.operation === 'DELETE') {
        await client.query('INSERT INTO sync_tombstones (id, deleted_at, epoch, version) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET deleted_at = EXCLUDED.deleted_at, epoch = EXCLUDED.epoch, version = EXCLUDED.version', [
          event.pasteId, Math.floor(event.timestamp / 1000), event.epoch, event.paste_version
        ]);
        await client.query('DELETE FROM pastes WHERE id = $1', [event.pasteId]);
      } else {
        return 'QUARANTINE';
      }

      return 'ACK';
    }, 'STANDBY', diagnostic);
  }

}
