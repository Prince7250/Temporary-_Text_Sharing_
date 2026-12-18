-- Stage 58: retain append-only voice metadata until the parent room is purged.
-- Execute separately only after deployment review; this candidate does not run migrations.
-- Does not change txtli_chat_app grants, role memberships, or RLS policies.
-- The function must be owned by a role that can see every private_rooms row;
-- a caller's RLS visibility must never make an existing parent look absent.

DO $$
BEGIN
  IF (SELECT pg_get_userbyid(relowner) FROM pg_class
      WHERE oid = 'public.private_rooms'::regclass) <> current_user THEN
    RAISE EXCEPTION 'voice guard migration requires private_rooms owner';
  END IF;
  IF (SELECT relforcerowsecurity FROM pg_class
      WHERE oid = 'public.private_rooms'::regclass) THEN
    RAISE EXCEPTION 'voice guard migration requires non-forced parent RLS';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.private_voice_notes_reject_direct_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'private voice metadata is immutable' USING ERRCODE = '23514';
  END IF;

  -- An ON DELETE CASCADE trigger runs after the parent DELETE has made that
  -- parent row invisible to this transaction. A direct child DELETE while the
  -- parent still exists is rejected, including for table owners using normal DML.
  IF EXISTS (SELECT 1 FROM public.private_rooms WHERE id = OLD.room_id) THEN
    RAISE EXCEPTION 'private voice metadata requires parent cleanup' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.private_voice_notes_reject_direct_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.private_voice_notes_reject_direct_mutation() FROM txtli_chat_app;

DROP TRIGGER IF EXISTS private_voice_notes_reject_direct_mutation ON public.private_voice_notes;
CREATE TRIGGER private_voice_notes_reject_direct_mutation
  BEFORE UPDATE OR DELETE ON public.private_voice_notes
  FOR EACH ROW EXECUTE FUNCTION public.private_voice_notes_reject_direct_mutation();
ALTER TABLE public.private_voice_notes ENABLE ALWAYS TRIGGER private_voice_notes_reject_direct_mutation;
