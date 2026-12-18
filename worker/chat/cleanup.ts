/**
 * Txtli Private Chat — Asynchronous Sweeper & Resource Cleanup
 * 
 * Safely purges expired rooms, cascades dependent database rows,
 * and deletes audio files from Cloudflare R2 with idempotent retries.
 */

import type { Env } from '../types';
import { Client } from 'pg';
import { abandonPostgresClient, boundedPostgresEnd, boundedPostgresRollback } from '../db/pg-bounds';
import { reportScheduledStatus, type ScheduledErrorCategory, type ScheduledStatusReporter } from '../utils/scheduled-diagnostics';

const R2_DELETE_CHUNK_SIZE = 1000;
const R2_DELETE_WAIT_MS = 5000;
const R2_ROOM_BUDGET_MS = 20000;

class R2DeleteTimeout extends Error {}

/** Bound our wait, not the underlying R2 request (which has no cancellation API). */
async function deleteVoiceChunk(bucket: R2Bucket, keys: string[], waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => bucket.delete(keys)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new R2DeleteTimeout()), waitMs);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function cleanupExpiredChatRooms(env: Env, onStatus?: ScheduledStatusReporter): Promise<{ deletedRooms: number; deletedAudioKeys: number }> {
  if (!env.CHAT_HYPERDRIVE?.connectionString) {
    reportScheduledStatus(onStatus, 'skipped', 'dependency_unavailable');
    return { deletedRooms: 0, deletedAudioKeys: 0 }; // Fails closed; never falls back to Paste HYPERDRIVE
  }

  const client = new Client({
    connectionString: env.CHAT_HYPERDRIVE.connectionString,
    connectionTimeoutMillis: 5000,
    query_timeout: 6000
  });
  let deletedRooms = 0;
  let deletedAudioKeys = 0;

  try {
    await client.connect();

    // Freeze this sweep's candidate set. A room that becomes terminal later
    // must wait for the next sweep, even if it has no voice notes.
    const rooms = await client.query<{ id: string }>(`
      SELECT id FROM public.private_rooms
      WHERE expires_at < NOW() AND status IN ('ENDED', 'EXPIRED')
      ORDER BY id
    `);

    for (const room of rooms.rows) {
      let transactionOpen = false;
      let commitStarted = false;
      let abandonConnection = false;
      let failureCategory: ScheduledErrorCategory = 'chat_pg_error';
      try {
        await client.query('BEGIN');
        transactionOpen = true;
        await client.query("SET LOCAL statement_timeout = '5000ms'");
        await client.query("SET LOCAL lock_timeout = '2000ms'");
        // FOR UPDATE also blocks FK inserts into this room while its R2 keys
        // are inspected and removed. Each room is handled independently.
        const locked = await client.query<{ id: string }>(`
          SELECT id FROM public.private_rooms
          WHERE id = $1 AND expires_at < NOW() AND status IN ('ENDED', 'EXPIRED')
          FOR UPDATE
        `, [room.id]);
        if (locked.rows.length === 0) {
          if (!await boundedPostgresRollback(client)) throw new Error('Rollback not confirmed');
          transactionOpen = false;
          continue;
        }

        const voiceRes = await client.query<{ r2_object_key: string }>(`
          SELECT r2_object_key FROM public.private_voice_notes WHERE room_id = $1
        `, [room.id]);
        const keysToDelete = voiceRes.rows.map(r => r.r2_object_key).filter(Boolean);
        if (keysToDelete.length > 0) {
          if (!env.VOICE_BUCKET) {
            failureCategory = 'dependency_unavailable';
            throw new Error('Voice bucket unavailable');
          }
          try {
            const deadline = Date.now() + R2_ROOM_BUDGET_MS;
            for (let offset = 0; offset < keysToDelete.length; offset += R2_DELETE_CHUNK_SIZE) {
              const remainingMs = deadline - Date.now();
              if (remainingMs <= 0) throw new R2DeleteTimeout();
              await deleteVoiceChunk(
                env.VOICE_BUCKET,
                keysToDelete.slice(offset, offset + R2_DELETE_CHUNK_SIZE),
                Math.min(R2_DELETE_WAIT_MS, remainingMs)
              );
            }
            deletedAudioKeys += keysToDelete.length;
          } catch (error) {
            // An R2 request may still finish after our wait expires. It must
            // never lead to SQL deletion or another room on this connection.
            if (error instanceof R2DeleteTimeout) abandonConnection = true;
            failureCategory = 'chat_r2_error';
            throw new Error('Voice deletion failed');
          }
        }

        const deleted = await client.query(`
          DELETE FROM public.private_rooms
          WHERE id = $1 AND expires_at < NOW() AND status IN ('ENDED', 'EXPIRED')
        `, [room.id]);
        if (deleted.rowCount !== 1) throw new Error('Room deletion not confirmed');
        commitStarted = true;
        await client.query('COMMIT');
        transactionOpen = false;
        deletedRooms += 1;
      } catch {
        let rollbackFailed = false;
        if (transactionOpen && !commitStarted) {
          rollbackFailed = !await boundedPostgresRollback(client);
        } else if (commitStarted) {
          // A lost COMMIT reply is outcome-unknown; do not issue a blind rollback.
          abandonPostgresClient(client);
          rollbackFailed = true;
        }
        // boundedPostgresRollback and the COMMIT-unknown branch have already
        // destroyed an unsafe transport before any later room can be touched.
        reportScheduledStatus(onStatus, 'partial_failure', failureCategory);
        if (!onStatus) {
          try { console.error('[chat-cleanup] Room cleanup failed'); } catch { /* preserve retry behavior */ }
        }
        // A broken transaction/connection cannot safely process later rooms.
        if (rollbackFailed || abandonConnection || failureCategory === 'chat_pg_error') break;
      }
    }
  } catch {
    reportScheduledStatus(onStatus, 'partial_failure', 'chat_pg_error');
    if (!onStatus) {
      try { console.error('[chat-cleanup] PostgreSQL cleanup failed'); } catch { /* preserve retry behavior */ }
    }
  } finally {
    if (!await boundedPostgresEnd(client)) {
      reportScheduledStatus(onStatus, 'partial_failure', 'chat_pg_error');
    }
  }

  return { deletedRooms, deletedAudioKeys };
}
