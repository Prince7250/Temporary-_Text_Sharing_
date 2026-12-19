# UI-13B — Revised Gate 1 SQL approval request

**Prepared 19 December 2026. Approval requested for exact SQL only; no production operation has run.** This supersedes Gate 1's original 0010 in the UI-13A approval request. Gates 2–5 keep their separate stop points.

Production target: Supabase `mrdbfqqwzvnbfyivmbmh`, database `postgres`, verified owner role `postgres`. Isolated candidate: `%USERPROFILE%\AppData\Local\Temp\ui13b-production-candidate-2f3f169614444e3db7a4420483e0cf1b`; manifest `ui13b-production-manifest.sha256`, **338/338**, SHA-256 `D942864E64540FF9248EAFC62F047F09F17EFD46A9FDB83946585E4C7C60811A`. The original 336 accepted candidate files are byte-identical; the new candidate adds only two production SQL artifacts.

## Exact four-file execution set, in order

1. Unchanged `migrations/supabase/0009_private_chat.sql` — `3F4E385CE4F48EDC2D6FD7502C3BB569ABE404EA5F1D193531809BC8390BFEA0`.
2. **Replacement** `migrations/supabase/0010_chat_least_privilege_role_production.sql` — `6D7B1A59509A95E06C7851F75C911B33946A6C516175FB911BA897F38C56D707`. [Exact diff from original 0010](ui-13b-0010-production.diff).
3. Unchanged `migrations/supabase/0011_private_voice_metadata_integrity.sql` — `207ACAD161936B6566C77566C4755394A38F10BA4C2F21B6E8CA2E3FDF7B905D`.
4. **Companion** `migrations/supabase/0011_voice_guard_api_role_revoke_production.sql` — `CFFEBE8D60AF131A8855FF3D94AEC3C128F93E03C0A70C2BE0C9622A56A81BEF`.

The companion's operative SQL is:

```sql
DO $$
BEGIN
  IF to_regprocedure('public.private_voice_notes_reject_direct_mutation()') IS NULL THEN
    RAISE EXCEPTION 'voice guard function missing';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.private_voice_notes_reject_direct_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.private_voice_notes_reject_direct_mutation() FROM anon, authenticated, service_role, txtli_chat_app;
```

## Security and transaction boundary

The replacement keeps existing non-Chat default ACLs and Paste grants unchanged. It grants `txtli_chat_app` only the prior Chat permissions, retains Chat RLS/immutability, and removes direct API-role access to Chat tables and trigger routines. Its new role has NOINHERIT, NOBYPASSRLS and no membership. The unchanged 0011 function needs the companion because preserved production defaults otherwise grant `anon`, `authenticated` and `service_role` direct EXECUTE. There are no Chat sequences in these migrations. A disposable local PostgreSQL 17.12 run confirmed the complete transaction and 21 focused effective-privilege/catalog checks, including an inherited API role; production effective privileges must be rechecked after execution.

**Execution gate after approval:** immediately reverify exact project/database/owner/TLS, all four file hashes, absence or shape of target objects, current default ACLs and Paste permissions. Use one private owner connection and a single `psql -X -w --single-transaction -v ON_ERROR_STOP=1 -v ON_ERROR_ROLLBACK=off` call with the four `-f` files above. Do not expose credentials. Record confirmed COMMIT externally, then inspect owners, RLS, policies, FKs, function/trigger ACLs, role attributes/memberships and effective `has_*_privilege` results read-only. Stop on an error or uncertain COMMIT; do not blindly rerun. Provision the Chat role password privately only at Gate 2.

**Decision requested:** explicitly approve this exact four-file, single-transaction production migration set and its hashes. Approval of this Gate 1 SQL does not waive the separate Gate 3 deployment or Gate 4 activation approvals. No migration is executed by this document.