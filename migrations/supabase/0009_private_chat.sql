-- Txtli Private Chat Schema Migration: 0009_private_chat.sql
-- Purely additive schema for ephemeral encrypted private rooms
-- Target Database: Supabase PostgreSQL

-- 1. Private Rooms Table
CREATE TABLE IF NOT EXISTS public.private_rooms (
    id VARCHAR(16) PRIMARY KEY,
    creator_token_hash VARCHAR(64) NOT NULL,
    creator_recovery_hash VARCHAR(64) NOT NULL,
    password_verifier_hash VARCHAR(64) NOT NULL,
    password_salt VARCHAR(32) NOT NULL,
    client_salt_wrap VARCHAR(32) NOT NULL,
    wrapped_room_key TEXT, -- NULL once room escalates to APPROVAL mode upon participant ejection
    join_mode VARCHAR(16) NOT NULL CHECK (join_mode IN ('DIRECT', 'APPROVAL')),
    max_participants INTEGER NOT NULL CHECK (max_participants BETWEEN 2 AND 20),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ENDED', 'EXPIRED', 'EXPIRED_PENDING_SYNC'))
);

CREATE INDEX IF NOT EXISTS idx_private_rooms_expires ON public.private_rooms(expires_at) WHERE status = 'ACTIVE';

-- 2. Private Participants Table
-- NOTE: Application role txtli_chat_app is granted SELECT, INSERT, UPDATE only (NO DELETE).
-- Participant ejection/ejection is handled via soft status update ('REMOVED').
-- Cascading deletion occurs solely upon parent room expiration.
CREATE TABLE IF NOT EXISTS public.private_participants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id VARCHAR(16) NOT NULL REFERENCES public.private_rooms(id) ON DELETE CASCADE,
    session_token_hash VARCHAR(64) NOT NULL,
    display_name VARCHAR(32) NOT NULL,
    role VARCHAR(16) NOT NULL CHECK (role IN ('CREATOR', 'GUEST')),
    ecdh_public_key TEXT,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REMOVED', 'DISCONNECTED')),
    CONSTRAINT uq_room_display_name UNIQUE (room_id, display_name)
);

CREATE INDEX IF NOT EXISTS idx_private_participants_room ON public.private_participants(room_id, status);

-- 3. Private Messages Table (Durable Archive with Monotonic Sequence Ordering)
-- NOTE: Strictly append-only for txtli_chat_app. UPDATE and DELETE privileges are withheld.
-- room_id ON DELETE CASCADE ensures message purging only occurs when the entire room expires.
CREATE TABLE IF NOT EXISTS public.private_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id VARCHAR(16) NOT NULL REFERENCES public.private_rooms(id) ON DELETE CASCADE,
    sender_id UUID NOT NULL REFERENCES public.private_participants(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    encrypted_payload TEXT NOT NULL,
    nonce VARCHAR(24) NOT NULL,
    key_epoch INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_room_message_seq UNIQUE (room_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_private_messages_room_seq ON public.private_messages(room_id, seq ASC);

-- 4. Private Voice Notes Metadata Table
-- NOTE: Strictly append-only for txtli_chat_app. UPDATE and DELETE privileges are withheld.
-- room_id ON DELETE CASCADE ensures metadata purging only occurs when the entire room expires.
CREATE TABLE IF NOT EXISTS public.private_voice_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id VARCHAR(16) NOT NULL REFERENCES public.private_rooms(id) ON DELETE CASCADE,
    sender_id UUID NOT NULL REFERENCES public.private_participants(id) ON DELETE CASCADE,
    r2_object_key TEXT NOT NULL,
    nonce VARCHAR(24) NOT NULL,
    duration_seconds INTEGER NOT NULL CHECK (duration_seconds BETWEEN 1 AND 60),
    size_bytes INTEGER NOT NULL CHECK (size_bytes <= 2097152), -- 2 MB ceiling
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_private_voice_notes_room ON public.private_voice_notes(room_id);

-- 5. Row Level Security Configuration
ALTER TABLE public.private_rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.private_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.private_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.private_voice_notes ENABLE ROW LEVEL SECURITY;
