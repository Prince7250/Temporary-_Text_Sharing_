-- Production-only companion to migration 0011. Run in the SAME explicit
-- transaction as 0009, 0010_chat_least_privilege_role_production.sql, and 0011.
-- Preserve all non-Chat default privileges. Revoke direct API-role EXECUTE
-- inherited from production's existing public-schema routine defaults.
DO $$
BEGIN
  IF to_regprocedure('public.private_voice_notes_reject_direct_mutation()') IS NULL THEN
    RAISE EXCEPTION 'voice guard function missing';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.private_voice_notes_reject_direct_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.private_voice_notes_reject_direct_mutation() FROM anon, authenticated, service_role, txtli_chat_app;