-- ==============================================================================
-- Txtli Database Migration: 0010_chat_least_privilege_role.sql
-- Status: REVIEW DRAFT ONLY — DO NOT EXECUTE AUTONOMOUSLY IN PRODUCTION
-- Target: Supabase PostgreSQL (Staging: plmzzxhldmlydbkdyjiz / Prod: mrdbfqqwzvnbfyivmbmh)
-- Description: Creates dedicated, least-privileged txtli_chat_app role,
--              establishes zero-privilege isolation against Paste Service,
--              enforces strictly append-only messages and voice notes,
--              configures Row Level Security policies for private_* tables,
--              and hardens against future table leakage via default privileges.
-- ==============================================================================

-- 1. Create Dedicated Application Role (if not already existing)
-- NOTE: Password is NOT hardcoded in this script.
-- During interactive maintenance execution in Supabase SQL Editor, set password via:
-- ALTER ROLE txtli_chat_app WITH PASSWORD '<STRONG_RANDOMLY_GENERATED_SECRET>';
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'txtli_chat_app') THEN
    CREATE ROLE txtli_chat_app WITH LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS
      CONNECTION LIMIT 25;
  END IF;
END
$$;

-- 2. Schema Usage (No Create Privilege)
GRANT CONNECT ON DATABASE postgres TO txtli_chat_app;
GRANT USAGE ON SCHEMA public TO txtli_chat_app;
REVOKE CREATE ON SCHEMA public FROM txtli_chat_app;

-- 3. Absolute Blast-Radius Protection:
-- A. Revoke all access to Paste Service & existing non-chat tables from txtli_chat_app
REVOKE ALL ON TABLE public.pastes FROM txtli_chat_app;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM txtli_chat_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM txtli_chat_app;
REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM txtli_chat_app;

-- B. Revoke all PostgREST API role access to Private Chat tables (Stage 24F)
-- In Supabase, newly created public tables inherit grants for anon, authenticated, and service_role.
-- Because Txtli Private Chat bypasses PostgREST entirely and uses a direct connection via txtli_chat_app,
-- API roles (including service_role with BYPASSRLS) MUST have all table grants revoked.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.private_rooms, public.private_participants, public.private_messages, public.private_voice_notes FROM anon;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.private_rooms, public.private_participants, public.private_messages, public.private_voice_notes FROM authenticated;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE public.private_rooms, public.private_participants, public.private_messages, public.private_voice_notes FROM service_role;
  END IF;
  REVOKE ALL ON TABLE public.private_rooms, public.private_participants, public.private_messages, public.private_voice_notes FROM PUBLIC;
END
$$;

-- 4. Default Privileges Hardening: Prevent future tables from leaking to API roles or txtli_chat_app
-- Explicitly cover table-creator role (postgres) and current session.
-- NOTE ON SUPABASE PERMISSIONS: In Supabase, the tenant role 'postgres' can only alter default privileges
-- for objects created by itself (FOR ROLE postgres or current user). 'postgres' is NOT a member of 'supabase_admin'
-- and cannot alter default privileges for objects created by 'supabase_admin'.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM txtli_chat_app;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM txtli_chat_app;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON ROUTINES FROM txtli_chat_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM txtli_chat_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM txtli_chat_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ROUTINES FROM txtli_chat_app;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON ROUTINES FROM anon';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ROUTINES FROM anon';
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON ROUTINES FROM authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ROUTINES FROM authenticated';
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM service_role';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM service_role';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON ROUTINES FROM service_role';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM service_role';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM service_role';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ROUTINES FROM service_role';
  END IF;
END
$$;

-- 5. Granular Least-Privilege Grants on Private Chat Tables
-- A. private_rooms: Lifecycle management with column-level UPDATE restriction
-- CRITICAL SECURITY REQUIREMENT (Stage 24D):
-- Table-level UPDATE is revoked. Only non-sensitive mutable lifecycle columns
-- (status, join_mode, wrapped_room_key) are granted UPDATE.
-- expires_at, created_at, id, creator_token_hash, password_verifier_hash are strictly IMMUTABLE.
-- DELETE is strictly governed by RLS policy: txtli_chat_app can ONLY delete expired rooms (expires_at < NOW()).
GRANT SELECT, INSERT, DELETE ON TABLE public.private_rooms TO txtli_chat_app;
REVOKE UPDATE ON TABLE public.private_rooms FROM txtli_chat_app;
GRANT UPDATE (status, join_mode, wrapped_room_key) ON TABLE public.private_rooms TO txtli_chat_app;

-- B. private_participants: Admission and status updates (SELECT, INSERT, column-level UPDATE only)
-- CRITICAL SECURITY REQUIREMENT:
-- Direct DELETE is strictly WITHHELD from txtli_chat_app (prevents cascading message deletion).
-- Table-level UPDATE is revoked. Only participant 'status' is mutable (ACTIVE -> REMOVED).
-- id, room_id, session_token_hash, display_name, role, joined_at are strictly IMMUTABLE.
GRANT SELECT, INSERT ON TABLE public.private_participants TO txtli_chat_app;
REVOKE UPDATE, DELETE ON TABLE public.private_participants FROM txtli_chat_app;
GRANT UPDATE (status) ON TABLE public.private_participants TO txtli_chat_app;

-- C. private_messages: Strictly append-only (SELECT, INSERT only)
-- UPDATE and DELETE are strictly withheld from txtli_chat_app.
-- Rows are purged solely via foreign-key cascade when the parent room naturally expires and is deleted.
GRANT SELECT, INSERT ON TABLE public.private_messages TO txtli_chat_app;
REVOKE UPDATE, DELETE ON TABLE public.private_messages FROM txtli_chat_app;

-- D. private_voice_notes: Strictly append-only (SELECT, INSERT only)
-- UPDATE and DELETE are strictly withheld from txtli_chat_app.
-- Rows are purged solely via foreign-key cascade when the parent room naturally expires and is deleted.
GRANT SELECT, INSERT ON TABLE public.private_voice_notes TO txtli_chat_app;
REVOKE UPDATE, DELETE ON TABLE public.private_voice_notes FROM txtli_chat_app;

-- 6. Row Level Security Policies for Application Role
-- NOTE ON SECURITY BOUNDARY & REFERENTIAL INTEGRITY:
-- 1. External PostgREST roles (anon, authenticated) have NO policies and remain 100% blocked.
-- 2. On private_rooms:
--    - SELECT, INSERT, UPDATE are permitted for active operations (UPDATE bounded by column-level grants).
--    - DELETE is permitted ONLY WHEN expires_at < NOW(). Active rooms cannot be deleted by txtli_chat_app.
-- 3. On private_participants:
--    - SELECT, INSERT, UPDATE are permitted (UPDATE bounded by column-level grants). DELETE has zero policies and is revoked.
-- 4. On private_messages & private_voice_notes:
--    - SELECT, INSERT are permitted. Direct UPDATE and DELETE have zero policies and are revoked.

-- A. private_rooms Granular Policies
DROP POLICY IF EXISTS chat_app_rooms_policy ON public.private_rooms;
DROP POLICY IF EXISTS chat_app_rooms_select_policy ON public.private_rooms;
DROP POLICY IF EXISTS chat_app_rooms_insert_policy ON public.private_rooms;
DROP POLICY IF EXISTS chat_app_rooms_update_policy ON public.private_rooms;
DROP POLICY IF EXISTS chat_app_rooms_delete_policy ON public.private_rooms;

CREATE POLICY chat_app_rooms_select_policy ON public.private_rooms
  FOR SELECT
  TO txtli_chat_app
  USING (true);

CREATE POLICY chat_app_rooms_insert_policy ON public.private_rooms
  FOR INSERT
  TO txtli_chat_app
  WITH CHECK (true);

CREATE POLICY chat_app_rooms_update_policy ON public.private_rooms
  FOR UPDATE
  TO txtli_chat_app
  USING (true)
  WITH CHECK (true);

CREATE POLICY chat_app_rooms_delete_policy ON public.private_rooms
  FOR DELETE
  TO txtli_chat_app
  USING (expires_at < NOW());

-- B. private_participants Granular Policies (No DELETE policy)
DROP POLICY IF EXISTS chat_app_participants_policy ON public.private_participants;
DROP POLICY IF EXISTS chat_app_participants_select_policy ON public.private_participants;
DROP POLICY IF EXISTS chat_app_participants_insert_policy ON public.private_participants;
DROP POLICY IF EXISTS chat_app_participants_update_policy ON public.private_participants;

CREATE POLICY chat_app_participants_select_policy ON public.private_participants
  FOR SELECT
  TO txtli_chat_app
  USING (true);

CREATE POLICY chat_app_participants_insert_policy ON public.private_participants
  FOR INSERT
  TO txtli_chat_app
  WITH CHECK (true);

CREATE POLICY chat_app_participants_update_policy ON public.private_participants
  FOR UPDATE
  TO txtli_chat_app
  USING (true)
  WITH CHECK (true);

-- C. private_messages Granular Policies (No UPDATE or DELETE policy - strictly append-only)
DROP POLICY IF EXISTS chat_app_messages_policy ON public.private_messages;
DROP POLICY IF EXISTS chat_app_messages_select_policy ON public.private_messages;
DROP POLICY IF EXISTS chat_app_messages_insert_policy ON public.private_messages;

CREATE POLICY chat_app_messages_select_policy ON public.private_messages
  FOR SELECT
  TO txtli_chat_app
  USING (true);

CREATE POLICY chat_app_messages_insert_policy ON public.private_messages
  FOR INSERT
  TO txtli_chat_app
  WITH CHECK (true);

-- D. private_voice_notes Granular Policies (No UPDATE or DELETE policy - strictly append-only)
DROP POLICY IF EXISTS chat_app_voice_notes_policy ON public.private_voice_notes;
DROP POLICY IF EXISTS chat_app_voice_notes_select_policy ON public.private_voice_notes;
DROP POLICY IF EXISTS chat_app_voice_notes_insert_policy ON public.private_voice_notes;

CREATE POLICY chat_app_voice_notes_select_policy ON public.private_voice_notes
  FOR SELECT
  TO txtli_chat_app
  USING (true);

CREATE POLICY chat_app_voice_notes_insert_policy ON public.private_voice_notes
  FOR INSERT
  TO txtli_chat_app
  WITH CHECK (true);

-- 7. Defense-in-Depth Immutability Triggers
-- Prevents any modification of critical lifecycle columns (expires_at, id, created_at)
CREATE OR REPLACE FUNCTION public.prevent_private_rooms_immutability_violation()
RETURNS trigger AS $$
BEGIN
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'private_rooms.expires_at is immutable and cannot be modified';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'private_rooms.id is immutable and cannot be modified';
  END IF;
  IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'private_rooms.created_at is immutable and cannot be modified';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_rooms_expiry_update ON public.private_rooms;
CREATE TRIGGER trg_prevent_rooms_expiry_update
  BEFORE UPDATE ON public.private_rooms
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_private_rooms_immutability_violation();

CREATE OR REPLACE FUNCTION public.prevent_private_participants_immutability_violation()
RETURNS trigger AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'private_participants.id is immutable and cannot be modified';
  END IF;
  IF NEW.room_id IS DISTINCT FROM OLD.room_id THEN
    RAISE EXCEPTION 'private_participants.room_id is immutable and cannot be modified';
  END IF;
  IF NEW.session_token_hash IS DISTINCT FROM OLD.session_token_hash THEN
    RAISE EXCEPTION 'private_participants.session_token_hash is immutable and cannot be modified';
  END IF;
  IF NEW.joined_at IS DISTINCT FROM OLD.joined_at THEN
    RAISE EXCEPTION 'private_participants.joined_at is immutable and cannot be modified';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_participants_update ON public.private_participants;
CREATE TRIGGER trg_prevent_participants_update
  BEFORE UPDATE ON public.private_participants
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_private_participants_immutability_violation();

-- 8. Documentation Annotation
COMMENT ON ROLE txtli_chat_app IS 'Dedicated least-privilege role for Txtli Private Chat transaction pooler';
