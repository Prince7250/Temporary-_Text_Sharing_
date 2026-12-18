import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupExpiredChatRooms } from '../chat/cleanup';
import type { Env } from '../types';

const query = vi.hoisted(() => vi.fn());
vi.mock('pg', () => ({
  Client: vi.fn().mockImplementation(() => ({
    connect: vi.fn().mockResolvedValue(undefined), query,
    end: vi.fn().mockResolvedValue(undefined)
  }))
}));

type Room = { status: 'ACTIVE' | 'ENDED' | 'EXPIRED'; keys: string[] };

describe('Chat cleanup selected-room concurrency', () => {
  let rooms: Map<string, Room>;
  let objects: Set<string>;
  let pendingDelete: string | null;
  let transactionOpen: boolean;
  let onKeyRead: (() => void) | undefined;
  let onR2Delete: (() => void) | undefined;
  let failR2For: string | undefined;
  let failSqlDelete: boolean;
  let bucket: { delete: ReturnType<typeof vi.fn> };
  let env: Env;

  const eligible = (room: Room | undefined) => !!room && (room.status === 'ENDED' || room.status === 'EXPIRED');

  beforeEach(() => {
    vi.clearAllMocks();
    rooms = new Map();
    objects = new Set();
    pendingDelete = null;
    transactionOpen = false;
    onKeyRead = undefined;
    onR2Delete = undefined;
    failR2For = undefined;
    failSqlDelete = false;
    bucket = { delete: vi.fn(async (keys: string[]) => {
      onR2Delete?.();
      if (keys.some(key => key === failR2For)) throw new Error('PRIVATE_R2_ERROR');
      for (const key of keys) objects.delete(key); // deleting an absent object is idempotent
    }) };
    env = { CHAT_HYPERDRIVE: { connectionString: 'postgresql://local-fixture' }, VOICE_BUCKET: bucket } as unknown as Env;
    query.mockImplementation(async (sql: string, params: string[] = []) => {
      if (sql === 'BEGIN') { expect(transactionOpen).toBe(false); transactionOpen = true; return { rows: [] }; }
      if (sql.startsWith('SET LOCAL ')) { expect(transactionOpen).toBe(true); return { rows: [] }; }
      if (sql === 'ROLLBACK') { transactionOpen = false; pendingDelete = null; return { rows: [] }; }
      if (sql === 'COMMIT') {
        if (pendingDelete) rooms.delete(pendingDelete);
        pendingDelete = null;
        transactionOpen = false;
        return { rows: [] };
      }
      if (sql.includes('SELECT id FROM public.private_rooms') && !sql.includes('FOR UPDATE')) {
        return { rows: [...rooms].filter(([, room]) => eligible(room)).map(([id]) => ({ id })) };
      }
      if (sql.includes('SELECT id FROM public.private_rooms') && sql.includes('FOR UPDATE')) {
        expect(transactionOpen).toBe(true);
        return { rows: eligible(rooms.get(params[0])) ? [{ id: params[0] }] : [] };
      }
      if (sql.includes('SELECT r2_object_key FROM public.private_voice_notes')) {
        expect(transactionOpen).toBe(true);
        const keys = rooms.get(params[0])?.keys || [];
        onKeyRead?.();
        return { rows: keys.map(r2_object_key => ({ r2_object_key })) };
      }
      if (sql.includes('DELETE FROM public.private_rooms')) {
        expect(transactionOpen).toBe(true);
        expect(sql).toContain('WHERE id = $1');
        expect(params).toHaveLength(1);
        if (failSqlDelete) throw new Error('PRIVATE_SQL_ERROR');
        if (!eligible(rooms.get(params[0]))) return { rowCount: 0 };
        pendingDelete = params[0];
        return { rowCount: 1 };
      }
      throw new Error('Unexpected query in cleanup test');
    });
  });

  it('does not delete a room that becomes terminal while another room waits on R2', async () => {
    rooms.set('A', { status: 'EXPIRED', keys: ['voice/A'] });
    rooms.set('B', { status: 'ACTIVE', keys: ['voice/B'] });
    objects = new Set(['voice/A', 'voice/B']);
    onR2Delete = () => { rooms.get('B')!.status = 'EXPIRED'; };

    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 1, deletedAudioKeys: 1 });
    expect(rooms.has('A')).toBe(false);
    expect(rooms.has('B')).toBe(true);
    expect(objects.has('voice/B')).toBe(true);
    expect(query.mock.calls.filter(([sql]) => String(sql).includes('DELETE FROM public.private_rooms')).map(([, params]) => params[0])).toEqual(['A']);
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 1, deletedAudioKeys: 1 });
    expect(objects.size).toBe(0);
  });

  it('keeps the later-terminal room when the first selected room has zero keys', async () => {
    rooms.set('A', { status: 'ENDED', keys: [] });
    rooms.set('B', { status: 'ACTIVE', keys: ['voice/B'] });
    objects.add('voice/B');
    onKeyRead = () => { rooms.get('B')!.status = 'EXPIRED'; };

    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 1, deletedAudioKeys: 0 });
    expect(rooms.has('B')).toBe(true);
    expect(objects.has('voice/B')).toBe(true);
    expect(bucket.delete).not.toHaveBeenCalled();
  });

  it('processes eligible rooms independently and retries a failed R2 deletion', async () => {
    rooms.set('A', { status: 'ENDED', keys: ['voice/A'] });
    rooms.set('B', { status: 'EXPIRED', keys: ['voice/B'] });
    rooms.set('C', { status: 'ENDED', keys: ['voice/C'] });
    objects = new Set(['voice/A', 'voice/B', 'voice/C']);
    failR2For = 'voice/B';
    const reporter = vi.fn();

    expect(await cleanupExpiredChatRooms(env, reporter)).toEqual({ deletedRooms: 2, deletedAudioKeys: 2 });
    expect(reporter).toHaveBeenCalledWith('partial_failure', 'chat_r2_error');
    expect(rooms.has('B')).toBe(true);
    expect(objects.has('voice/B')).toBe(true);
    expect(rooms.has('C')).toBe(false);
    failR2For = undefined;
    expect(await cleanupExpiredChatRooms(env, reporter)).toEqual({ deletedRooms: 1, deletedAudioKeys: 1 });
    expect(rooms.size).toBe(0);
    expect(objects.size).toBe(0);
  });

  it('retains voice metadata without a bucket but can remove a selected keyless room', async () => {
    rooms.set('A', { status: 'ENDED', keys: ['voice/A'] });
    rooms.set('B', { status: 'EXPIRED', keys: [] });
    objects.add('voice/A');
    env.VOICE_BUCKET = undefined;
    const reporter = vi.fn();

    expect(await cleanupExpiredChatRooms(env, reporter)).toEqual({ deletedRooms: 1, deletedAudioKeys: 0 });
    expect(reporter).toHaveBeenCalledWith('partial_failure', 'dependency_unavailable');
    expect(rooms.has('A')).toBe(true);
    expect(objects.has('voice/A')).toBe(true);
    expect(rooms.has('B')).toBe(false);
  });

  it('keeps R2 failure logs free of keys and raw error details', async () => {
    rooms.set('A', { status: 'ENDED', keys: ['PRIVATE_R2_KEY'] });
    objects.add('PRIVATE_R2_KEY');
    failR2For = 'PRIVATE_R2_KEY';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
      expect(rooms.has('A')).toBe(true);
      expect(objects.has('PRIVATE_R2_KEY')).toBe(true);
      expect(JSON.stringify(error.mock.calls)).not.toMatch(/PRIVATE_R2_KEY|PRIVATE_R2_ERROR|postgresql:\/\//);
    } finally { error.mockRestore(); }
  });

  it('retains metadata after SQL failure and safely retries already-absent R2 objects', async () => {
    rooms.set('A', { status: 'ENDED', keys: ['voice/A'] });
    objects.add('voice/A');
    failSqlDelete = true;
    const reporter = vi.fn();

    expect(await cleanupExpiredChatRooms(env, reporter)).toEqual({ deletedRooms: 0, deletedAudioKeys: 1 });
    expect(reporter).toHaveBeenCalledWith('partial_failure', 'chat_pg_error');
    expect(rooms.has('A')).toBe(true);
    expect(objects.has('voice/A')).toBe(false);
    failSqlDelete = false;
    expect(await cleanupExpiredChatRooms(env, reporter)).toEqual({ deletedRooms: 1, deletedAudioKeys: 1 });
    expect(rooms.has('A')).toBe(false);
    expect(bucket.delete).toHaveBeenCalledTimes(2);
  });
});
