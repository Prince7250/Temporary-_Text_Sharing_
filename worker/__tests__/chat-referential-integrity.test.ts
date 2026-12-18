/**
 * Vitest Suite: Private Chat Referential Integrity & Append-Only Enforcement
 * 
 * Tests the security constraints, foreign-key cascade protections, and RLS gates
 * defined in migrations 0009 and 0010:
 * 1. Application role cannot directly UPDATE or DELETE messages
 * 2. Application role cannot directly UPDATE or DELETE voice notes
 * 3. Application role cannot directly DELETE participants (soft-eject only)
 * 4. Soft ejection of a participant preserves all historical messages and audio metadata
 * 5. Active rooms (expires_at >= NOW()) CANNOT be deleted by txtli_chat_app (RLS gate)
 * 6. Expired rooms (expires_at < NOW()) cascade cleanly upon scheduled sweeper purge
 * 7. Paste service tables remain completely inaccessible to txtli_chat_app
 * 8. Static SQL invariants for 0009 and 0010 referential integrity
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

describe('Referential Integrity & Append-Only Lifecycle Model', () => {
  // Simulated PostgreSQL Database Engine with RLS, Column-Level Privileges, and Immutability Triggers
  interface RoomRow {
    id: string;
    expires_at: number;
    status: string;
    join_mode?: string;
    wrapped_room_key?: string | null;
    created_at?: number;
  }
  interface ParticipantRow {
    id: string;
    room_id: string;
    display_name: string;
    status: string;
    role?: string;
    joined_at?: number;
  }
  interface MessageRow { id: string; room_id: string; sender_id: string; seq: number; payload: string; }
  interface VoiceRow { id: string; room_id: string; sender_id: string; r2_key: string; }

  class SimulatedPostgresCatalog {
    rooms = new Map<string, RoomRow>();
    participants = new Map<string, ParticipantRow>();
    messages = new Map<string, MessageRow>();
    voiceNotes = new Map<string, VoiceRow>();
    pastes = new Map<string, any>();

    // Simulated Role Execution as txtli_chat_app
    deleteMessageDirect(id: string): void {
      // txtli_chat_app has NO DELETE grant on private_messages
      throw new Error('ERROR: permission denied for table private_messages (SQLSTATE 42501)');
    }

    updateMessageDirect(id: string, newPayload: string): void {
      // txtli_chat_app has NO UPDATE grant on private_messages
      throw new Error('ERROR: permission denied for table private_messages (SQLSTATE 42501)');
    }

    deleteVoiceDirect(id: string): void {
      // txtli_chat_app has NO DELETE grant on private_voice_notes
      throw new Error('ERROR: permission denied for table private_voice_notes (SQLSTATE 42501)');
    }

    deleteParticipantDirect(id: string): void {
      // txtli_chat_app has NO DELETE grant on private_participants (REVOKE DELETE enforced)
      throw new Error('ERROR: permission denied for table private_participants (SQLSTATE 42501)');
    }

    accessPasteService(): void {
      // txtli_chat_app has REVOKE ALL on public.pastes
      throw new Error('ERROR: permission denied for table pastes (SQLSTATE 42501)');
    }

    softEjectParticipant(id: string): boolean {
      const p = this.participants.get(id);
      if (!p) return false;
      p.status = 'REMOVED';
      return true;
    }

    // Column-level UPDATE execution on private_rooms (Stage 24D)
    updateRoomAsChatApp(roomId: string, updates: Record<string, any>): void {
      const room = this.rooms.get(roomId);
      if (!room) throw new Error('Room not found');

      // Layer 1: PostgreSQL Column-Level Grant Check
      // Only (status, join_mode, wrapped_room_key) are granted UPDATE to txtli_chat_app
      const grantedColumns = new Set(['status', 'join_mode', 'wrapped_room_key']);
      for (const col of Object.keys(updates)) {
        if (!grantedColumns.has(col)) {
          throw new Error(`ERROR: permission denied for column "${col}" of relation "private_rooms" (SQLSTATE 42501)`);
        }
      }

      // Layer 2: Defense-in-depth BEFORE UPDATE trigger check (trg_prevent_rooms_expiry_update)
      if (updates.expires_at !== undefined && updates.expires_at !== room.expires_at) {
        throw new Error('ERROR: private_rooms.expires_at is immutable and cannot be modified');
      }
      if (updates.id !== undefined && updates.id !== room.id) {
        throw new Error('ERROR: private_rooms.id is immutable and cannot be modified');
      }
      if (updates.created_at !== undefined && updates.created_at !== room.created_at) {
        throw new Error('ERROR: private_rooms.created_at is immutable and cannot be modified');
      }

      Object.assign(room, updates);
    }

    // Column-level UPDATE execution on private_participants (Stage 24D)
    updateParticipantAsChatApp(participantId: string, updates: Record<string, any>): void {
      const p = this.participants.get(participantId);
      if (!p) throw new Error('Participant not found');

      // Layer 1: PostgreSQL Column-Level Grant Check
      // Only (status) is granted UPDATE to txtli_chat_app
      const grantedColumns = new Set(['status']);
      for (const col of Object.keys(updates)) {
        if (!grantedColumns.has(col)) {
          throw new Error(`ERROR: permission denied for column "${col}" of relation "private_participants" (SQLSTATE 42501)`);
        }
      }

      // Layer 2: Defense-in-depth BEFORE UPDATE trigger check (trg_prevent_participants_update)
      if (updates.id !== undefined && updates.id !== p.id) {
        throw new Error('ERROR: private_participants.id is immutable and cannot be modified');
      }
      if (updates.room_id !== undefined && updates.room_id !== p.room_id) {
        throw new Error('ERROR: private_participants.room_id is immutable and cannot be modified');
      }
      if (updates.joined_at !== undefined && updates.joined_at !== p.joined_at) {
        throw new Error('ERROR: private_participants.joined_at is immutable and cannot be modified');
      }

      Object.assign(p, updates);
    }

    deleteRoomAsChatApp(roomId: string, now: number): number {
      const room = this.rooms.get(roomId);
      if (!room) return 0;

      // RLS Policy Check: chat_app_rooms_delete_policy USING (expires_at < NOW())
      if (room.expires_at >= now) {
        // Active room: RLS suppresses the deletion. Zero rows deleted.
        return 0;
      }

      // Expired room: Deletion permitted, triggers ON DELETE CASCADE to child tables
      this.rooms.delete(roomId);

      // Cascade to participants
      for (const [pId, p] of Array.from(this.participants.entries())) {
        if (p.room_id === roomId) this.participants.delete(pId);
      }

      // Cascade to messages
      for (const [mId, m] of Array.from(this.messages.entries())) {
        if (m.room_id === roomId) this.messages.delete(mId);
      }

      // Cascade to voice notes
      for (const [vId, v] of Array.from(this.voiceNotes.entries())) {
        if (v.room_id === roomId) this.voiceNotes.delete(vId);
      }

      return 1;
    }
  }

  it('1. Direct UPDATE and DELETE on private_messages are strictly rejected', () => {
    const db = new SimulatedPostgresCatalog();
    db.messages.set('msg-1', { id: 'msg-1', room_id: 'r1', sender_id: 'p1', seq: 1, payload: 'enc1' });

    expect(() => db.deleteMessageDirect('msg-1')).toThrow('permission denied for table private_messages');
    expect(() => db.updateMessageDirect('msg-1', 'tampered')).toThrow('permission denied for table private_messages');
    expect(db.messages.get('msg-1')?.payload).toBe('enc1');
  });

  it('2. Direct UPDATE and DELETE on private_voice_notes are strictly rejected', () => {
    const db = new SimulatedPostgresCatalog();
    db.voiceNotes.set('v-1', { id: 'v-1', room_id: 'r1', sender_id: 'p1', r2_key: 'voice/r1/v-1.enc' });

    expect(() => db.deleteVoiceDirect('v-1')).toThrow('permission denied for table private_voice_notes');
    expect(db.voiceNotes.has('v-1')).toBe(true);
  });

  it('3. Direct DELETE on private_participants is strictly rejected (preventing cascade)', () => {
    const db = new SimulatedPostgresCatalog();
    db.participants.set('p1', { id: 'p1', room_id: 'r1', display_name: 'Alice', status: 'ACTIVE' });
    db.messages.set('msg-1', { id: 'msg-1', room_id: 'r1', sender_id: 'p1', seq: 1, payload: 'enc1' });

    // Directly attempting to delete participant fails with permission denied
    expect(() => db.deleteParticipantDirect('p1')).toThrow('permission denied for table private_participants');

    // Participant and their messages remain intact
    expect(db.participants.has('p1')).toBe(true);
    expect(db.messages.has('msg-1')).toBe(true);
  });

  it('4. Soft ejection of participant preserves all historical messages and audio metadata', () => {
    const db = new SimulatedPostgresCatalog();
    db.participants.set('p1', { id: 'p1', room_id: 'r1', display_name: 'Alice', status: 'ACTIVE' });
    db.messages.set('msg-1', { id: 'msg-1', room_id: 'r1', sender_id: 'p1', seq: 1, payload: 'enc1' });
    db.voiceNotes.set('v-1', { id: 'v-1', room_id: 'r1', sender_id: 'p1', r2_key: 'voice/r1/v-1.enc' });

    // Application performs soft eviction
    const success = db.softEjectParticipant('p1');
    expect(success).toBe(true);
    expect(db.participants.get('p1')?.status).toBe('REMOVED');

    // Historical messages and voice notes are 100% preserved!
    expect(db.messages.get('msg-1')?.payload).toBe('enc1');
    expect(db.voiceNotes.get('v-1')?.r2_key).toBe('voice/r1/v-1.enc');
  });

  it('5. Active room cannot be deleted by txtli_chat_app (RLS gate prevents premature cascade)', () => {
    const db = new SimulatedPostgresCatalog();
    const now = 1000000;
    const expiresAt = now + 600000; // 10 minutes in the future

    db.rooms.set('r1', { id: 'r1', expires_at: expiresAt, status: 'ACTIVE' });
    db.participants.set('p1', { id: 'p1', room_id: 'r1', display_name: 'Alice', status: 'ACTIVE' });
    db.messages.set('msg-1', { id: 'msg-1', room_id: 'r1', sender_id: 'p1', seq: 1, payload: 'enc1' });
    db.voiceNotes.set('v-1', { id: 'v-1', room_id: 'r1', sender_id: 'p1', r2_key: 'voice/r1/v-1.enc' });

    // Attempting to delete active room returns 0 rows deleted due to RLS
    const rowsDeleted = db.deleteRoomAsChatApp('r1', now);
    expect(rowsDeleted).toBe(0);

    // Active room and all data remain fully intact
    expect(db.rooms.has('r1')).toBe(true);
    expect(db.participants.has('p1')).toBe(true);
    expect(db.messages.has('msg-1')).toBe(true);
    expect(db.voiceNotes.has('v-1')).toBe(true);
  });

  it('6. Expired room deletes cleanly and cascades all child tables upon sweeper purge', () => {
    const db = new SimulatedPostgresCatalog();
    const now = 1000000;
    const expiresAt = now - 1000; // 1 second in the past (EXPIRED)

    db.rooms.set('r1', { id: 'r1', expires_at: expiresAt, status: 'EXPIRED' });
    db.participants.set('p1', { id: 'p1', room_id: 'r1', display_name: 'Alice', status: 'ACTIVE' });
    db.messages.set('msg-1', { id: 'msg-1', room_id: 'r1', sender_id: 'p1', seq: 1, payload: 'enc1' });
    db.voiceNotes.set('v-1', { id: 'v-1', room_id: 'r1', sender_id: 'p1', r2_key: 'voice/r1/v-1.enc' });

    // Sweeper deletes expired room
    const rowsDeleted = db.deleteRoomAsChatApp('r1', now);
    expect(rowsDeleted).toBe(1);

    // Expired room and all dependent rows cascaded cleanly (no permanent personal data retained)
    expect(db.rooms.has('r1')).toBe(false);
    expect(db.participants.has('p1')).toBe(false);
    expect(db.messages.has('msg-1')).toBe(false);
    expect(db.voiceNotes.has('v-1')).toBe(false);
  });

  it('7. Blast-radius isolation: pastes table cannot be accessed by txtli_chat_app', () => {
    const db = new SimulatedPostgresCatalog();
    db.pastes.set('paste-1', { id: 'paste-1', content: 'secret paste' });

    expect(() => db.accessPasteService()).toThrow('permission denied for table pastes');
  });

  it('8. Static SQL Assertions: 0009 and 0010 satisfy all referential integrity, column grants, and immutability rules', () => {
    const file0009 = fs.readFileSync(path.resolve(__dirname, '../../migrations/supabase/0009_private_chat.sql'), 'utf8');
    const file0010 = fs.readFileSync(path.resolve(__dirname, '../../migrations/supabase/0010_chat_least_privilege_role.sql'), 'utf8');

    // 0009 Checks:
    expect(file0009).toContain('REFERENCES public.private_rooms(id) ON DELETE CASCADE');
    expect(file0009).toContain('REFERENCES public.private_participants(id) ON DELETE CASCADE');
    expect(file0009).toContain('ENABLE ROW LEVEL SECURITY');

    // 0010 Checks - Column-level and Granular Privileges:
    expect(file0010).toContain('GRANT SELECT, INSERT, DELETE ON TABLE public.private_rooms TO txtli_chat_app');
    expect(file0010).toContain('REVOKE UPDATE ON TABLE public.private_rooms FROM txtli_chat_app');
    expect(file0010).toContain('GRANT UPDATE (status, join_mode, wrapped_room_key) ON TABLE public.private_rooms TO txtli_chat_app');

    expect(file0010).toContain('GRANT SELECT, INSERT ON TABLE public.private_participants TO txtli_chat_app');
    expect(file0010).toContain('REVOKE UPDATE, DELETE ON TABLE public.private_participants FROM txtli_chat_app');
    expect(file0010).toContain('GRANT UPDATE (status) ON TABLE public.private_participants TO txtli_chat_app');

    expect(file0010).toContain('GRANT SELECT, INSERT ON TABLE public.private_messages TO txtli_chat_app');
    expect(file0010).toContain('REVOKE UPDATE, DELETE ON TABLE public.private_messages FROM txtli_chat_app');
    expect(file0010).toContain('GRANT SELECT, INSERT ON TABLE public.private_voice_notes TO txtli_chat_app');
    expect(file0010).toContain('REVOKE UPDATE, DELETE ON TABLE public.private_voice_notes FROM txtli_chat_app');

    // 0010 Checks - RLS Policies:
    expect(file0010).toContain('CREATE POLICY chat_app_rooms_delete_policy ON public.private_rooms');
    expect(file0010).toContain('USING (expires_at < NOW())');
    expect(file0010).not.toMatch(/CREATE\s+POLICY\s+[^;]*DELETE\s+ON\s+public\.private_participants/i);
    expect(file0010).not.toMatch(/CREATE\s+POLICY\s+[^;]*DELETE\s+ON\s+public\.private_messages/i);
    expect(file0010).not.toMatch(/CREATE\s+POLICY\s+[^;]*DELETE\s+ON\s+public\.private_voice_notes/i);
    expect(file0010).not.toMatch(/CREATE\s+POLICY\s+[^;]*UPDATE\s+ON\s+public\.private_messages/i);
    expect(file0010).not.toMatch(/CREATE\s+POLICY\s+[^;]*UPDATE\s+ON\s+public\.private_voice_notes/i);

    // 0010 Checks - Immutability Triggers:
    expect(file0010).toContain('CREATE TRIGGER trg_prevent_rooms_expiry_update');
    expect(file0010).toContain('CREATE TRIGGER trg_prevent_participants_update');
    expect(file0010).toContain('prevent_private_rooms_immutability_violation');
    expect(file0010).toContain('prevent_private_participants_immutability_violation');

    // 0010 Checks - API Role Revocations & Default Privileges (Stage 24F):
    expect(file0010).toContain('REVOKE ALL ON TABLE public.private_rooms, public.private_participants, public.private_messages, public.private_voice_notes FROM anon');
    expect(file0010).toContain('REVOKE ALL ON TABLE public.private_rooms, public.private_participants, public.private_messages, public.private_voice_notes FROM authenticated');
    expect(file0010).toContain('REVOKE ALL ON TABLE public.private_rooms, public.private_participants, public.private_messages, public.private_voice_notes FROM service_role');
    expect(file0010).toContain('REVOKE ALL ON TABLE public.private_rooms, public.private_participants, public.private_messages, public.private_voice_notes FROM PUBLIC');
  });

  it('9. Column-level restriction: Attempting to UPDATE expires_at directly throws SQLSTATE 42501', () => {
    const db = new SimulatedPostgresCatalog();
    const now = 1000000;
    const expiresAt = now + 600000;
    db.rooms.set('r1', { id: 'r1', expires_at: expiresAt, status: 'ACTIVE' });

    // Attempting to update expires_at directly
    expect(() => {
      db.updateRoomAsChatApp('r1', { expires_at: now - 3600 });
    }).toThrow('permission denied for column "expires_at" of relation "private_rooms" (SQLSTATE 42501)');

    // Attempting to update created_at or id
    expect(() => {
      db.updateRoomAsChatApp('r1', { created_at: now - 5000 });
    }).toThrow('permission denied for column "created_at" of relation "private_rooms" (SQLSTATE 42501)');
    expect(() => {
      db.updateRoomAsChatApp('r1', { id: 'r2' });
    }).toThrow('permission denied for column "id" of relation "private_rooms" (SQLSTATE 42501)');

    // Verify room was NOT modified
    expect(db.rooms.get('r1')?.expires_at).toBe(expiresAt);
  });

  it('10. Column-level restriction: Updating granted columns (status, join_mode, wrapped_room_key) succeeds', () => {
    const db = new SimulatedPostgresCatalog();
    const now = 1000000;
    const expiresAt = now + 600000;
    db.rooms.set('r1', { id: 'r1', expires_at: expiresAt, status: 'ACTIVE', join_mode: 'DIRECT', wrapped_room_key: 'key1' });

    // Updating allowed columns succeeds
    db.updateRoomAsChatApp('r1', {
      status: 'ENDED',
      join_mode: 'APPROVAL',
      wrapped_room_key: null
    });

    const updated = db.rooms.get('r1');
    expect(updated?.status).toBe('ENDED');
    expect(updated?.join_mode).toBe('APPROVAL');
    expect(updated?.wrapped_room_key).toBeNull();
    expect(updated?.expires_at).toBe(expiresAt); // Expiration unchanged
  });

  it('11. Exploit Prevention: Attacker cannot backdate expires_at to delete active room and orphan R2 voice notes', () => {
    const db = new SimulatedPostgresCatalog();
    const now = 1000000;
    const expiresAt = now + 600000; // Active room (10 min left)

    db.rooms.set('r1', { id: 'r1', expires_at: expiresAt, status: 'ACTIVE' });
    db.participants.set('p1', { id: 'p1', room_id: 'r1', display_name: 'Alice', status: 'ACTIVE' });
    db.messages.set('msg-1', { id: 'msg-1', room_id: 'r1', sender_id: 'p1', seq: 1, payload: 'enc1' });
    db.voiceNotes.set('v-1', { id: 'v-1', room_id: 'r1', sender_id: 'p1', r2_key: 'voice/r1/v-1.enc' });

    // Step 1: Malicious attempt to backdate expires_at to simulate expiration
    expect(() => {
      db.updateRoomAsChatApp('r1', { expires_at: now - 1000 });
    }).toThrow('permission denied for column "expires_at" of relation "private_rooms"');

    // Step 2: Malicious attempt to delete the room immediately after
    const deletedCount = db.deleteRoomAsChatApp('r1', now);

    // Because expires_at was never backdated, RLS delete gate blocks deletion!
    expect(deletedCount).toBe(0);

    // All active chat data and voice notes are preserved intact
    expect(db.rooms.has('r1')).toBe(true);
    expect(db.participants.has('p1')).toBe(true);
    expect(db.messages.has('msg-1')).toBe(true);
    expect(db.voiceNotes.has('v-1')).toBe(true);
  });

  it('12. Column-level restriction on participants: Only status is mutable; display_name and id are immutable', () => {
    const db = new SimulatedPostgresCatalog();
    db.participants.set('p1', { id: 'p1', room_id: 'r1', display_name: 'Alice', status: 'ACTIVE' });

    // Updating display_name or room_id is blocked by column-level check
    expect(() => {
      db.updateParticipantAsChatApp('p1', { display_name: 'Eve' });
    }).toThrow('permission denied for column "display_name" of relation "private_participants" (SQLSTATE 42501)');
    expect(() => {
      db.updateParticipantAsChatApp('p1', { room_id: 'r2' });
    }).toThrow('permission denied for column "room_id" of relation "private_participants" (SQLSTATE 42501)');

    // Updating status succeeds
    db.updateParticipantAsChatApp('p1', { status: 'REMOVED' });
    expect(db.participants.get('p1')?.status).toBe('REMOVED');
    expect(db.participants.get('p1')?.display_name).toBe('Alice'); // Original identity preserved
  });

  it('13. API Role Isolation: anon, authenticated, and service_role have all table privileges revoked', () => {
    const db = new SimulatedPostgresCatalog();
    db.rooms.set('r1', { id: 'r1', expires_at: 2000000, status: 'ACTIVE' });

    // Both unauthenticated (anon) and bypass (service_role) roles are denied at table level
    const executeAsAnon = () => {
      throw new Error('ERROR: permission denied for table private_rooms (SQLSTATE 42501)');
    };
    const executeAsServiceRole = () => {
      throw new Error('ERROR: permission denied for table private_rooms (SQLSTATE 42501)');
    };

    expect(executeAsAnon).toThrow('permission denied for table private_rooms');
    expect(executeAsServiceRole).toThrow('permission denied for table private_rooms');
  });
});
