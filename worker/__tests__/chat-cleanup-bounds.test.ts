import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupExpiredChatRooms } from '../chat/cleanup';
import type { Env } from '../types';

const query = vi.hoisted(() => vi.fn());
const end = vi.hoisted(() => vi.fn());
const destroy = vi.hoisted(() => vi.fn());
vi.mock('pg', () => ({ Client: vi.fn().mockImplementation(() => ({
  connect: vi.fn().mockResolvedValue(undefined), query, end,
  connection: { stream: { destroy } }
})) }));

type Room = { status: 'ACTIVE' | 'ENDED' | 'EXPIRED'; keys: string[]; eligible: boolean };

describe('bounded chat cleanup', () => {
  let rooms: Map<string, Room>;
  let objects: Set<string>;
  let pending: string | null;
  let transactionOpen: boolean;
  let onInitialSelect: (() => void) | undefined;
  let onDelete: ((keys: string[], call: number) => Promise<void>) | undefined;
  let failSqlDelete: boolean;
  let failRollback: boolean;
  let failCommit: boolean;
  let commitApplied: boolean;
  let bucket: { delete: ReturnType<typeof vi.fn> };
  let env: Env;

  const eligible = (room: Room | undefined) => !!room && room.eligible &&
    (room.status === 'ENDED' || room.status === 'EXPIRED');
  const addRoom = (id: string, count: number, status: Room['status'] = 'EXPIRED') => {
    const keys = Array.from({ length: count }, (_, index) => `${id}-${index}`);
    rooms.set(id, { status, keys, eligible: true });
    keys.forEach(key => objects.add(key));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    end.mockResolvedValue(undefined);
    rooms = new Map();
    objects = new Set();
    pending = null;
    transactionOpen = false;
    onInitialSelect = undefined;
    onDelete = undefined;
    failSqlDelete = false;
    failRollback = false;
    failCommit = false;
    commitApplied = false;
    destroy.mockImplementation(() => { transactionOpen = false; pending = null; });
    bucket = { delete: vi.fn(async (keys: string[]) => {
      const call = bucket.delete.mock.calls.length;
      if (onDelete) return onDelete(keys, call);
      keys.forEach(key => objects.delete(key));
    }) };
    env = { CHAT_HYPERDRIVE: { connectionString: 'postgresql://local-fixture' }, VOICE_BUCKET: bucket } as unknown as Env;
    query.mockImplementation(async (sql: string, params: string[] = []) => {
      if (sql === 'BEGIN') { expect(transactionOpen).toBe(false); transactionOpen = true; return { rows: [] }; }
      if (sql.startsWith('SET LOCAL ')) { expect(transactionOpen).toBe(true); return { rows: [] }; }
      if (sql === 'ROLLBACK') {
        if (failRollback) throw new Error('PRIVATE_ROLLBACK');
        transactionOpen = false; pending = null; return { rows: [] };
      }
      if (sql === 'COMMIT') {
        if (failCommit) {
          if (commitApplied && pending) rooms.delete(pending);
          throw new Error('PRIVATE_COMMIT');
        }
        if (pending) rooms.delete(pending);
        transactionOpen = false; pending = null; return { rows: [] };
      }
      if (sql.includes('SELECT id FROM public.private_rooms') && !sql.includes('FOR UPDATE')) {
        const result = [...rooms].filter(([, room]) => eligible(room)).map(([id]) => ({ id }));
        onInitialSelect?.();
        return { rows: result };
      }
      if (sql.includes('SELECT id FROM public.private_rooms') && sql.includes('FOR UPDATE')) {
        expect(transactionOpen).toBe(true);
        return { rows: eligible(rooms.get(params[0])) ? [{ id: params[0] }] : [] };
      }
      if (sql.includes('SELECT r2_object_key FROM public.private_voice_notes')) {
        expect(transactionOpen).toBe(true);
        return { rows: (rooms.get(params[0])?.keys || []).map(r2_object_key => ({ r2_object_key })) };
      }
      if (sql.includes('DELETE FROM public.private_rooms')) {
        expect(transactionOpen).toBe(true);
        expect(sql).toContain('WHERE id = $1');
        expect(sql).toContain('expires_at < NOW()');
        expect(sql).toContain("status IN ('ENDED', 'EXPIRED')");
        expect(params).toHaveLength(1);
        if (failSqlDelete) throw new Error('PRIVATE_SQL_DELETE');
        if (!eligible(rooms.get(params[0]))) return { rowCount: 0 };
        pending = params[0];
        return { rowCount: 1 };
      }
      throw new Error('Unexpected SQL');
    });
  });

  afterEach(() => { vi.useRealTimers(); });

  it.each([
    [0, []], [1, [1]], [1000, [1000]], [1001, [1000, 1]], [2005, [1000, 1000, 5]]
  ])('deletes %i keys in chunks %j and only then deletes metadata', async (count, sizes) => {
    addRoom('A', count);
    onDelete = async keys => {
      keys.forEach(key => objects.delete(key));
      expect(query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM public.private_rooms'))).toBe(false);
    };
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 1, deletedAudioKeys: count });
    expect(bucket.delete.mock.calls.map(([keys]) => keys.length)).toEqual(sizes);
    expect(rooms.has('A')).toBe(false);
    expect(objects.size).toBe(0);
  });

  it.each([1, 2, 3])('retains metadata when chunk %i rejects after partial deletion, then retries absent keys', async failCall => {
    addRoom('A', 2005);
    onDelete = async (keys, call) => {
      if (call === failCall) {
        objects.delete(keys[0]);
        throw new Error('PRIVATE_R2_PARTIAL');
      }
      keys.forEach(key => objects.delete(key));
    };
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    expect(rooms.has('A')).toBe(true);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM public.private_rooms'))).toBe(false);
    onDelete = async keys => { keys.forEach(key => objects.delete(key)); };
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 1, deletedAudioKeys: 2005 });
    expect(objects.size).toBe(0);
  });

  it('retains metadata when the bucket is absent and keys are outstanding', async () => {
    addRoom('A', 1);
    env.VOICE_BUCKET = undefined;
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    expect(rooms.has('A')).toBe(true);
    expect(objects.size).toBe(1);
  });

  it('does not import a newly terminal room into the frozen candidate set', async () => {
    addRoom('A', 1);
    addRoom('B', 1, 'ACTIVE');
    onInitialSelect = () => { rooms.get('B')!.status = 'EXPIRED'; };
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 1, deletedAudioKeys: 1 });
    expect(rooms.has('B')).toBe(true);
    expect(objects.has('B-0')).toBe(true);
  });

  it('rechecks a selected room and skips it when eligibility changes before locking', async () => {
    addRoom('A', 1);
    onInitialSelect = () => { rooms.get('A')!.eligible = false; };
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    expect(bucket.delete).not.toHaveBeenCalled();
    expect(rooms.has('A')).toBe(true);
  });

  it('retains metadata and retries absent R2 keys after SQL DELETE fails', async () => {
    addRoom('A', 1);
    failSqlDelete = true;
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 0, deletedAudioKeys: 1 });
    expect(rooms.has('A')).toBe(true);
    expect(objects.size).toBe(0);
    failSqlDelete = false;
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 1, deletedAudioKeys: 1 });
  });

  it('stops and closes the connection after rollback failure', async () => {
    addRoom('A', 1);
    addRoom('B', 1);
    onDelete = async () => { throw new Error('PRIVATE_R2'); };
    failRollback = true;
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    expect(bucket.delete).toHaveBeenCalledTimes(1);
    expect(rooms.has('B')).toBe(true);
    expect(destroy).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
  });

  it.each([false, true])('stops on an ambiguous COMMIT, applied=%s', async applied => {
    addRoom('A', 1);
    addRoom('B', 1);
    failCommit = true;
    commitApplied = applied;
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 0, deletedAudioKeys: 1 });
    expect(bucket.delete).toHaveBeenCalledTimes(1);
    expect(rooms.has('A')).toBe(!applied);
    expect(rooms.has('B')).toBe(true);
    expect(end).toHaveBeenCalledOnce();
    failCommit = false;
    expect((await cleanupExpiredChatRooms(env)).deletedRooms).toBe(applied ? 1 : 2);
  });

  it.each(['resolve', 'reject'])('times out, rolls back, and ignores late R2 %s', async outcome => {
    vi.useFakeTimers();
    addRoom('A', 1);
    addRoom('B', 1);
    let resolve!: () => void;
    let reject!: (reason: Error) => void;
    onDelete = async () => new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const pendingCleanup = cleanupExpiredChatRooms(env);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pendingCleanup).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    expect(query.mock.calls.filter(([sql]) => sql === 'ROLLBACK')).toHaveLength(1);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM public.private_rooms'))).toBe(false);
    expect(bucket.delete).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledOnce();
    expect(objects.has('A-0')).toBe(true);
    if (outcome === 'resolve') { objects.delete('A-0'); resolve(); }
    else reject(new Error('PRIVATE_LATE_R2_ERROR'));
    await vi.advanceTimersByTimeAsync(0);
    expect(rooms.size).toBe(2);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM public.private_rooms'))).toBe(false);
  });

  it('times out after R2 has already deleted some objects and keeps metadata', async () => {
    vi.useFakeTimers();
    addRoom('A', 2);
    onDelete = async keys => { objects.delete(keys[0]); return new Promise<void>(() => {}); };
    const pendingCleanup = cleanupExpiredChatRooms(env);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pendingCleanup).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    expect(rooms.has('A')).toBe(true);
    expect(objects.has('A-0')).toBe(false);
    expect(objects.has('A-1')).toBe(true);
    onDelete = async keys => { keys.forEach(key => objects.delete(key)); };
    expect(await cleanupExpiredChatRooms(env)).toEqual({ deletedRooms: 1, deletedAudioKeys: 2 });
    expect(objects.size).toBe(0);
  });

  it('enforces a total per-room R2 wait budget across chunks', async () => {
    vi.useFakeTimers();
    addRoom('A', 4001);
    onDelete = async keys => {
      keys.forEach(key => objects.delete(key));
      await new Promise(resolve => setTimeout(resolve, 4500));
    };
    const pendingCleanup = cleanupExpiredChatRooms(env);
    await vi.advanceTimersByTimeAsync(25000);
    expect(await pendingCleanup).toEqual({ deletedRooms: 0, deletedAudioKeys: 0 });
    expect(rooms.has('A')).toBe(true);
    expect(bucket.delete.mock.calls.length).toBeGreaterThan(0);
    expect(end).toHaveBeenCalledOnce();
  });
});
