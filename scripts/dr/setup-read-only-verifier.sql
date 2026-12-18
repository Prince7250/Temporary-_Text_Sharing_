-- =====================================================================
-- PROPOSED — NOT EXECUTED
-- Txtli Phase 5L.61: Read-Only Verification Boundary Setup
-- This script provisions the read-only parity verifier role and its
-- securely isolated metadata view with strict pre and post validations.
--
-- ARCHITECTURAL BOUNDARY & METADATA EXPOSURE SCOPE:
-- 1. Exposes strictly global metadata across all rows:
--    id, version, views_remaining, expires_at, has_password
--    This interface matches the exact requirements of scripts/dr/verify-parity.ts.
-- 2. Strictly excludes paste content (ciphertext), password_hash, and password_salt.
-- 3. Dedicated view-owner (txtli_view_owner) is NOLOGIN, NOINHERIT, non-superuser,
--    and not the owner of public.pastes, guaranteeing RLS enforcement.
--    txtli_view_owner is granted column-level SELECT strictly on the 5 columns
--    required by the metadata view (id, version, views_remaining, expires_at, password_hash).
--    It holds ZERO table-level SELECT on public.pastes and ZERO access to content or password_salt.
-- 4. txtli_read_only is granted SELECT on the metadata view and synchronization
--    tables (sync_tombstones, system_state) only; all write operations are denied.
-- 5. Metadata view is shielded from PostgREST API roles (PUBLIC, anon, authenticated).
-- 6. PREREQUISITE: txtli_read_only must already exist (LOGIN, NOINHERIT, non-superuser,
--    non-BYPASSRLS). Administrative membership (admin_option=true, set_option=false,
--    inherit_option=false) held by authorized administrators (postgres, supabase_admin)
--    is permitted, but zero upstream assumers/inheritors and zero downstream grants are allowed.
--
-- FAIL-CLOSED TRANSACTION INSTRUCTION:
-- If any precondition or post-creation assertion raises an exception, the transaction
-- automatically aborts and PostgreSQL enters 'IN FAILED SQL TRANSACTION'.
-- The operator MUST execute manual 'ROLLBACK;'. Never proceed without rolling back.
--
-- DANGER: This script must be executed by the Supabase administrator.
-- =====================================================================

BEGIN;

-- Record initial ownership and identity invariants for verification in post-check assertions
CREATE TEMPORARY TABLE _dr_setup_invariants (
    schema_owner OID,
    pastes_owner OID,
    executing_user TEXT
) ON COMMIT DROP;

INSERT INTO _dr_setup_invariants (schema_owner, pastes_owner, executing_user)
VALUES (
    (SELECT nspowner FROM pg_namespace WHERE nspname = 'public'),
    (SELECT relowner FROM pg_class WHERE relname = 'pastes' AND relnamespace = 'public'::regnamespace),
    current_user
);

-- =====================================================================
-- 1. Enforce Preconditions (Transaction Aborts if any raise exception)
-- =====================================================================
DO $$
DECLARE
    v_role_exists BOOLEAN;
    v_canlogin BOOLEAN;
    v_is_super BOOLEAN;
    v_inherits BOOLEAN;
    v_view_exists BOOLEAN;
    v_policy_exists BOOLEAN;
    v_rls_enabled BOOLEAN;
    v_col_exists BOOLEAN;
    v_has_memberships BOOLEAN;
    v_table_owner TEXT;
    v_has_restrictive_policy BOOLEAN;
    v_rls_forced BOOLEAN;
    v_caller_super BOOLEAN;
    v_caller_createrole BOOLEAN;
    v_can_grant_schema_create BOOLEAN;
    v_can_grant_schema_usage BOOLEAN;
    v_can_set_db_owner BOOLEAN;
    v_has_set_option BOOLEAN;
    v_has_upstream_assumers BOOLEAN;
    v_has_upstream_inheritors BOOLEAN;
    v_has_unauthorized_members BOOLEAN;
    v_has_unauthorized_admins BOOLEAN;
    v_has_postgres_assumers BOOLEAN;
    v_schema_owner_name TEXT;
    v_pastes_owner TEXT;
    v_tombstones_owner TEXT;
    v_system_state_owner TEXT;
    v_can_manage_pastes BOOLEAN;
    v_can_grant_tombstones BOOLEAN;
    v_can_grant_system_state BOOLEAN;
    v_public_has_pastes_priv BOOLEAN;
    v_public_has_pastes_col_priv BOOLEAN;
    v_violating_table TEXT;
    v_violating_seq TEXT;
    v_violating_schema TEXT;
    v_violating_col TEXT;
    v_policy_targets_public BOOLEAN;
    v_has_maintain BOOLEAN;
    v_depth_limit_exceeded BOOLEAN;
    schema_rec RECORD;
    rel_rec RECORD;
    seq_rec RECORD;
    col_rec RECORD;
BEGIN
    -- 1a. Database Context
    IF current_database() != 'postgres' THEN
        RAISE EXCEPTION 'Precondition Failed: Must be executed in the "postgres" database. Current: %', current_database();
    END IF;

    -- 1b. PostgreSQL Version Enforcement (Fail closed on < 17)
    IF current_setting('server_version_num')::int < 170000 THEN
        RAISE EXCEPTION 'Precondition Failed: PostgreSQL version must be 17 or higher (server_version_num >= 170000). Target environment is Supabase PostgreSQL 17.11. Earlier PostgreSQL versions lack the MAINTAIN privilege, complete recursive membership option tracking, and PostgreSQL 17 creator semantics required for verified zero-privilege verifier isolation.';
    END IF;

    -- 1c. Object Existence and Columns
    IF NOT EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = 'pastes') THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes does not exist.';
    END IF;
    IF NOT EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = 'sync_tombstones') THEN
        RAISE EXCEPTION 'Precondition Failed: public.sync_tombstones does not exist.';
    END IF;
    IF NOT EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = 'system_state') THEN
        RAISE EXCEPTION 'Precondition Failed: public.system_state does not exist.';
    END IF;

    -- Verify public.pastes has all required metadata view source columns and sensitive columns
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.pastes'::regclass AND attname = 'id' AND attnum > 0 AND NOT attisdropped) THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes is missing "id" column.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.pastes'::regclass AND attname = 'version' AND attnum > 0 AND NOT attisdropped) THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes is missing "version" column.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.pastes'::regclass AND attname = 'views_remaining' AND attnum > 0 AND NOT attisdropped) THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes is missing "views_remaining" column.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.pastes'::regclass AND attname = 'expires_at' AND attnum > 0 AND NOT attisdropped) THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes is missing "expires_at" column.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.pastes'::regclass AND attname = 'password_hash' AND attnum > 0 AND NOT attisdropped) THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes is missing "password_hash" column.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.pastes'::regclass AND attname = 'content' AND attnum > 0 AND NOT attisdropped) THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes is missing "content" column.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.pastes'::regclass AND attname = 'password_salt' AND attnum > 0 AND NOT attisdropped) THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes is missing "password_salt" column.';
    END IF;

    -- 1d. RLS and Table Ownership
    SELECT c.relrowsecurity, c.relforcerowsecurity, r.rolname INTO v_rls_enabled, v_rls_forced, v_table_owner 
    FROM pg_class c JOIN pg_roles r ON c.relowner = r.oid 
    WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace;
    
    IF NOT v_rls_enabled THEN
        RAISE EXCEPTION 'Precondition Failed: Row Level Security is not enabled on public.pastes.';
    END IF;
    
    -- relforcerowsecurity is checked strictly to validate the system architecture is enforcing RLS even on the owner, 
    -- though our view owner is intentionally not the table owner. We validate it to ensure no undocumented overrides exist.
    IF NOT v_rls_forced THEN
        RAISE WARNING 'Precondition Notice: relforcerowsecurity is false on public.pastes. Since txtli_view_owner is not the table owner, standard RLS will still apply.';
    END IF;
    
    IF v_table_owner IN ('txtli_read_only', 'txtli_view_owner') THEN
        RAISE EXCEPTION 'Precondition Failed: Table public.pastes is owned by a verification role. Owner: %', v_table_owner;
    END IF;

    -- Inspect existing permissive and restrictive policies to ensure no conflicts with verifier roles
    -- Proves: Existing policies on the table do not inadvertently bind to the verifier roles prior to configuration.
    SELECT EXISTS (
        SELECT 1 FROM pg_policy p
        JOIN pg_roles r ON r.oid = ANY(p.polroles)
        WHERE p.polrelid = 'public.pastes'::regclass 
          AND r.rolname IN ('txtli_read_only', 'txtli_view_owner')
    ) INTO v_policy_exists;
    IF v_policy_exists THEN
        RAISE EXCEPTION 'Precondition Failed: Existing policies on public.pastes already target the verifier roles.';
    END IF;

    -- Ensure no restrictive policies break the intended permissive view policy
    SELECT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.pastes'::regclass AND polpermissive = 'f') INTO v_has_restrictive_policy;
    IF v_has_restrictive_policy THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes has RESTRICTIVE RLS policies which may silently block intended metadata queries.';
    END IF;

    -- Inspect policies on public.pastes targeting PUBLIC (represented by OID 0 in polroles)
    -- Proves: Zero policies on public.pastes target the PUBLIC pseudo-role, ensuring verifier isolation cannot be bypassed.
    SELECT EXISTS (
        SELECT 1 FROM pg_policy p
        WHERE p.polrelid = 'public.pastes'::regclass
          AND (0 = ANY(p.polroles) OR p.polroles = '{}'::oid[])
    ) INTO v_policy_targets_public;
    IF v_policy_targets_public THEN
        RAISE EXCEPTION 'Precondition Failed: Table public.pastes has existing RLS policy targeting PUBLIC (polroles containing 0 or empty). Policies targeting PUBLIC apply to all database roles, violating verifier isolation. Required remediation: ALTER POLICY <name> ON public.pastes TO <specific_roles>;';
    END IF;

    -- Inspect PUBLIC grants on public.pastes (table-level in relacl)
    -- Proves: The PUBLIC pseudo-role holds zero direct privileges on public.pastes.
    SELECT EXISTS (
        SELECT 1 
        FROM pg_class c, aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a 
        WHERE c.relname = 'pastes' 
          AND c.relnamespace = 'public'::regnamespace 
          AND a.grantee = 0
    ) INTO v_public_has_pastes_priv;

    IF v_public_has_pastes_priv THEN
        RAISE EXCEPTION 'Precondition Failed: PUBLIC pseudo-role holds grants on table public.pastes in relacl. Every database role (including txtli_read_only) would inherit direct table access. Required remediation: REVOKE ALL ON public.pastes FROM PUBLIC;';
    END IF;

    -- Inspect PUBLIC grants on columns of public.pastes (attacl)
    SELECT EXISTS (
        SELECT 1
        FROM pg_attribute att, aclexplode(att.attacl) a
        WHERE att.attrelid = 'public.pastes'::regclass
          AND att.attnum > 0
          AND NOT att.attisdropped
          AND a.grantee = 0
    ) INTO v_public_has_pastes_col_priv;

    IF v_public_has_pastes_col_priv THEN
        RAISE EXCEPTION 'Precondition Failed: PUBLIC pseudo-role holds column-level grants on table public.pastes in attacl. Required remediation: Inspect pg_attribute.attacl on public.pastes and execute REVOKE ALL (<columns>) ON public.pastes FROM PUBLIC;';
    END IF;

    -- 1e. Identity and Privileges
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'txtli_read_only') INTO v_role_exists;
    IF NOT v_role_exists THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only role does not exist.';
    END IF;

    SELECT rolcanlogin INTO v_canlogin FROM pg_roles WHERE rolname = 'txtli_read_only';
    IF NOT v_canlogin THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only has rolcanlogin=false. It must be LOGIN.';
    END IF;

    SELECT rolsuper OR rolbypassrls INTO v_is_super FROM pg_roles WHERE rolname = 'txtli_read_only';
    IF v_is_super THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only has superuser or BYPASSRLS privileges.';
    END IF;

    SELECT rolinherit INTO v_inherits FROM pg_roles WHERE rolname = 'txtli_read_only';
    IF v_inherits THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only has rolinherit=true. It must be NOINHERIT.';
    END IF;

    -- Check if txtli_read_only already holds direct grants on unrelated tables/views in public
    SELECT c.relname INTO v_violating_table
    FROM pg_class c, aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
      AND c.relname NOT IN ('pastes', 'sync_tombstones', 'system_state')
      AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    LIMIT 1;

    IF v_violating_table IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only already holds direct grants on unrelated table "public.%". Verifier role access must be strictly confined to verification objects. Required remediation: REVOKE ALL ON public.% FROM txtli_read_only;',
            v_violating_table, v_violating_table;
    END IF;

    -- Check if txtli_read_only already holds unapproved write or administrative privileges on public verification objects
    IF has_table_privilege('txtli_read_only', 'public.pastes', 'INSERT') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'UPDATE') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'DELETE') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'TRUNCATE') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'REFERENCES') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'TRIGGER') THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only already holds unapproved write or administrative privileges on public.pastes.';
    END IF;

    IF has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'INSERT') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'UPDATE') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'DELETE') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'TRUNCATE') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'REFERENCES') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'TRIGGER') THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only already holds unapproved write or administrative privileges on public.sync_tombstones.';
    END IF;

    IF has_table_privilege('txtli_read_only', 'public.system_state', 'INSERT') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'UPDATE') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'DELETE') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'TRUNCATE') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'REFERENCES') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'TRIGGER') THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only already holds unapproved write or administrative privileges on public.system_state.';
    END IF;

    IF current_setting('server_version_num')::INT >= 170000 THEN
        EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_read_only', 'public.pastes';
        IF v_has_maintain THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only already holds MAINTAIN privilege on public.pastes.';
        END IF;

        EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_read_only', 'public.sync_tombstones';
        IF v_has_maintain THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only already holds MAINTAIN privilege on public.sync_tombstones.';
        END IF;

        EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_read_only', 'public.system_state';
        IF v_has_maintain THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only already holds MAINTAIN privilege on public.system_state.';
        END IF;
    END IF;

    -- Check if txtli_read_only holds direct column-level write or foreign key grants on any relation in public
    SELECT format('public.%I (%I, privilege: %s)', c.relname, att.attname, a.privilege_type) INTO v_violating_col
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(att.attacl) a
    WHERE n.nspname = 'public'
      AND att.attnum > 0
      AND NOT att.attisdropped
      AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
      AND a.privilege_type IN ('INSERT', 'UPDATE', 'REFERENCES')
    LIMIT 1;

    IF v_violating_col IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only holds direct column-level write or foreign key grants on "%" in schema public. Verifier role access must be strictly read-only. Required remediation: Inspect pg_attribute.attacl and revoke column-level grants from txtli_read_only;',
            v_violating_col;
    END IF;

    -- Check if txtli_read_only holds effective column-level INSERT, UPDATE, or REFERENCES on ANY relation in public
    FOR col_rec IN (
        SELECT c.oid, c.relname, att.attname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute att ON att.attrelid = c.oid
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'v', 'm', 'p')
          AND att.attnum > 0
          AND NOT att.attisdropped
    ) LOOP
        IF has_column_privilege('txtli_read_only', col_rec.oid, col_rec.attname, 'INSERT') OR
           has_column_privilege('txtli_read_only', col_rec.oid, col_rec.attname, 'UPDATE') OR
           has_column_privilege('txtli_read_only', col_rec.oid, col_rec.attname, 'REFERENCES') THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only holds effective column-level write or foreign key privilege on "public.% (%)". Verifier role must be strictly read-only. Required remediation: REVOKE ALL (<columns>) ON public.% FROM txtli_read_only (and/or FROM PUBLIC);',
                col_rec.relname, col_rec.attname, quote_ident(col_rec.relname);
        END IF;
    END LOOP;

    -- Check if txtli_read_only holds direct grants on sequences in public
    SELECT c.relname INTO v_violating_seq
    FROM pg_class c, aclexplode(COALESCE(c.relacl, acldefault('s', c.relowner))) a
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind = 'S'
      AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    LIMIT 1;

    IF v_violating_seq IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only holds direct grants on sequence "public.%". Verifier role requires zero sequence privileges. Required remediation: REVOKE ALL ON SEQUENCE public.% FROM txtli_read_only;',
            v_violating_seq, v_violating_seq;
    END IF;

    -- Check if txtli_read_only already holds direct grants on relations in other non-system schemas
    SELECT format('%I.%I', n.nspname, c.relname) INTO v_violating_table
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND n.nspname NOT LIKE 'pg_temp_%'
      AND n.nspname NOT LIKE 'pg_toast_temp_%'
      AND n.nspname != 'public'
      AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
      AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    LIMIT 1;

    IF v_violating_table IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only already holds direct grants on relation "%" in an external schema. Verifier role access must be strictly confined to public verification objects. Required remediation: REVOKE ALL ON % FROM txtli_read_only;',
            v_violating_table, v_violating_table;
    END IF;

    -- Check if txtli_read_only holds direct grants on sequences in other non-system schemas
    SELECT format('%I.%I', n.nspname, c.relname) INTO v_violating_seq
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('s', c.relowner))) a
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND n.nspname NOT LIKE 'pg_temp_%'
      AND n.nspname NOT LIKE 'pg_toast_temp_%'
      AND n.nspname != 'public'
      AND c.relkind = 'S'
      AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    LIMIT 1;

    IF v_violating_seq IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only holds direct grants on sequence "%" in an external schema. Verifier role requires zero sequence privileges. Required remediation: REVOKE ALL ON SEQUENCE % FROM txtli_read_only;',
            v_violating_seq, v_violating_seq;
    END IF;

    -- Check if txtli_read_only holds direct column-level grants in other non-system schemas
    SELECT format('%I.%I (%I)', n.nspname, c.relname, att.attname) INTO v_violating_col
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(att.attacl) a
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND n.nspname NOT LIKE 'pg_temp_%'
      AND n.nspname NOT LIKE 'pg_toast_temp_%'
      AND n.nspname != 'public'
      AND att.attnum > 0
      AND NOT att.attisdropped
      AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    LIMIT 1;

    IF v_violating_col IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only already holds direct column-level grants on "%" in an external schema. Verifier role access must be strictly confined to public verification objects. Required remediation: Inspect pg_attribute.attacl and revoke column grants from txtli_read_only;',
            v_violating_col;
    END IF;

    -- Check if txtli_read_only holds CREATE on any schema
    SELECT n.nspname INTO v_violating_schema
    FROM pg_namespace n, aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
    WHERE a.privilege_type = 'CREATE'
      AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    LIMIT 1;

    IF v_violating_schema IS NOT NULL THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only holds CREATE privilege on schema "%". Verifier role must have zero CREATE privileges. Required remediation: REVOKE CREATE ON SCHEMA % FROM txtli_read_only;',
            v_violating_schema, quote_ident(v_violating_schema);
    END IF;

    -- Check if txtli_read_only holds effective USAGE or CREATE on any non-system schema outside public
    FOR schema_rec IN (
        SELECT n.nspname
        FROM pg_namespace n
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND n.nspname != 'public'
    ) LOOP
        IF has_schema_privilege('txtli_read_only', schema_rec.nspname, 'USAGE') THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only has unexpected effective USAGE privilege on non-system schema "%". Verifier role access must be strictly confined to public verification objects. Required remediation: REVOKE USAGE ON SCHEMA % FROM txtli_read_only (and/or PUBLIC if inherited);',
                schema_rec.nspname, quote_ident(schema_rec.nspname);
        END IF;

        IF has_schema_privilege('txtli_read_only', schema_rec.nspname, 'CREATE') THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only has unexpected effective CREATE privilege on non-system schema "%". Verifier role must have zero CREATE privileges. Required remediation: REVOKE CREATE ON SCHEMA % FROM txtli_read_only (and/or PUBLIC if inherited);',
                schema_rec.nspname, quote_ident(schema_rec.nspname);
        END IF;
    END LOOP;

    -- Check if txtli_read_only holds effective, reachable SELECT, write, or administrative access to any relation in other non-system schemas.
    -- In PostgreSQL, executing queries on a relation requires BOTH schema USAGE and relation-level privileges.
    -- Relations with PUBLIC grants in external schemas (such as Supabase-managed extensions.pg_stat_statements_info)
    -- report has_table_privilege = true, but are completely unreachable when txtli_read_only lacks schema USAGE.
    -- Direct grants to txtli_read_only on external relations and columns are independently inspected and forbidden above.
    FOR rel_rec IN (
        SELECT n.nspname, c.relname, c.oid
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND n.nspname != 'public'
          AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
          AND has_schema_privilege('txtli_read_only', n.nspname, 'USAGE')
    ) LOOP
        IF has_table_privilege('txtli_read_only', rel_rec.oid, 'SELECT') THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only has unexpected reachable SELECT access to relation "%.%" (via schema USAGE and relation-level grant). Verifier role access must be strictly confined to public verification objects. Required remediation: REVOKE USAGE ON SCHEMA % FROM txtli_read_only (and/or PUBLIC); or REVOKE ALL ON %.% FROM txtli_read_only (and/or FROM PUBLIC);',
                rel_rec.nspname, rel_rec.relname, quote_ident(rel_rec.nspname), quote_ident(rel_rec.nspname), quote_ident(rel_rec.relname);
        END IF;

        IF has_table_privilege('txtli_read_only', rel_rec.oid, 'INSERT') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'UPDATE') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'DELETE') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'TRUNCATE') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'REFERENCES') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'TRIGGER') THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only has unexpected reachable write or administrative privileges on relation "%.%". Verifier role requires zero write or administrative privileges. Required remediation: REVOKE USAGE ON SCHEMA % FROM txtli_read_only (and/or PUBLIC); or REVOKE ALL ON %.% FROM txtli_read_only (and/or FROM PUBLIC);',
                rel_rec.nspname, rel_rec.relname, quote_ident(rel_rec.nspname), quote_ident(rel_rec.nspname), quote_ident(rel_rec.relname);
        END IF;

        IF current_setting('server_version_num')::INT >= 170000 THEN
            EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_read_only', rel_rec.oid;
            IF v_has_maintain THEN
                RAISE EXCEPTION 'Precondition Failed: txtli_read_only has unexpected reachable MAINTAIN privilege on relation "%.%". Verifier role requires zero write or administrative privileges. Required remediation: REVOKE USAGE ON SCHEMA % FROM txtli_read_only (and/or PUBLIC); or REVOKE ALL ON %.% FROM txtli_read_only (and/or FROM PUBLIC);',
                    rel_rec.nspname, rel_rec.relname, quote_ident(rel_rec.nspname), quote_ident(rel_rec.nspname), quote_ident(rel_rec.relname);
            END IF;
        END IF;
    END LOOP;

    -- Check if txtli_read_only holds effective CREATE privilege on schema public
    IF has_schema_privilege('txtli_read_only', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only has effective CREATE privilege on schema "public". Verifier role must have zero CREATE privileges. Required remediation: REVOKE CREATE ON SCHEMA public FROM txtli_read_only (and/or FROM PUBLIC);';
    END IF;

    -- 1. DOWNSTREAM of txtli_read_only: Roles that txtli_read_only can assume (via SET ROLE or inherited)
    -- Proves: The verifier hasn't been granted access to other privileged roles (e.g. postgres, admin) granting unintended scope.
    WITH RECURSIVE downstream_paths AS (
        SELECT roleid, member, ARRAY[roleid, member] AS path 
        FROM pg_auth_members 
        WHERE member = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
        UNION ALL
        SELECT m.roleid, m.member, p.path || m.roleid 
        FROM pg_auth_members m 
        JOIN downstream_paths p ON p.roleid = m.member
        WHERE NOT (m.roleid = ANY(p.path))
    )
    SELECT EXISTS (SELECT 1 FROM downstream_paths) INTO v_has_memberships;
    IF v_has_memberships THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_read_only has DOWNSTREAM grants (roles it can assume). It must have zero grants.';
    END IF;

    -- 2. UPSTREAM of txtli_read_only: Complete Recursive Graph Traversal
    -- Proves: The entire recursive membership graph upstream of txtli_read_only is traversed.
    -- In PostgreSQL 16+, membership distinguishes set_option, inherit_option, and admin_option.
    -- Administrative membership (admin_option = true, set_option = false, inherit_option = false)
    -- held strictly by authorized platform administrators (postgres, supabase_admin) is permitted.
    -- Any ability to assume txtli_read_only via SET ROLE or inherit its privileges along any complete path,
    -- or any membership held by unauthorized roles, causes an immediate fail-closed abort.
    SELECT EXISTS (
        SELECT 1 FROM pg_attribute 
        WHERE attrelid = 'pg_auth_members'::regclass 
          AND attname = 'set_option'
    ) INTO v_has_set_option;

    IF v_has_set_option THEN
        -- PostgreSQL 16+ complete recursive membership graph traversal:
        EXECUTE $q$
            WITH RECURSIVE
            target_role AS (
                SELECT oid, rolname FROM pg_roles WHERE rolname = 'txtli_read_only'
            ),
            upstream_graph AS (
                -- Base: all direct members of txtli_read_only
                SELECT
                    m.roleid,
                    m.member,
                    m.admin_option,
                    m.inherit_option,
                    m.set_option,
                    ARRAY[m.roleid, m.member] AS path,
                    1 AS depth,
                    -- Direct inheritance requires inherit_option = true
                    (m.inherit_option) AS path_can_inherit,
                    -- Direct role assumption requires set_option = true
                    (m.set_option) AS path_can_set
                FROM pg_auth_members m
                JOIN target_role t ON m.roleid = t.oid
                JOIN pg_roles r ON r.oid = m.member

                UNION ALL

                -- Recursive: members of members (traversing the COMPLETE graph without early pruning)
                SELECT
                    m.roleid,
                    m.member,
                    m.admin_option,
                    m.inherit_option,
                    m.set_option,
                    g.path || m.member AS path,
                    g.depth + 1 AS depth,
                    -- Transitive inheritance requires unbroken inherit_option chain
                    (g.path_can_inherit AND m.inherit_option) AS path_can_inherit,
                    -- Transitive role assumption requires unbroken set_option chain
                    (g.path_can_set AND m.set_option) AS path_can_set
                FROM pg_auth_members m
                JOIN upstream_graph g ON m.roleid = g.member
                JOIN pg_roles r ON r.oid = m.member
                WHERE NOT (m.member = ANY(g.path)) -- prevent cycles
                  AND g.depth <= 50
            )
            SELECT 
                EXISTS (SELECT 1 FROM upstream_graph WHERE path_can_set = true),
                EXISTS (SELECT 1 FROM upstream_graph WHERE path_can_inherit = true),
                EXISTS (
                    SELECT 1 FROM upstream_graph g
                    JOIN pg_roles r ON r.oid = g.member
                    WHERE g.depth = 1 AND r.rolname NOT IN ('postgres', 'supabase_admin')
                ),
                EXISTS (
                    SELECT 1 FROM upstream_graph g
                    JOIN pg_roles r ON r.oid = g.member
                    WHERE g.depth = 1 AND g.admin_option = true AND r.rolname NOT IN ('postgres', 'supabase_admin')
                ),
                EXISTS (
                    SELECT 1 FROM upstream_graph g
                    JOIN pg_roles r ON r.oid = g.member
                    WHERE g.roleid IN (SELECT oid FROM pg_roles WHERE rolname IN ('postgres', 'supabase_admin'))
                      AND (g.set_option = true OR g.inherit_option = true)
                      AND r.rolname NOT IN ('postgres', 'supabase_admin')
                ),
                EXISTS (SELECT 1 FROM upstream_graph WHERE depth >= 50)
        $q$ INTO v_has_upstream_assumers, v_has_upstream_inheritors, v_has_unauthorized_members, v_has_unauthorized_admins, v_has_postgres_assumers, v_depth_limit_exceeded;

        IF v_depth_limit_exceeded THEN
            RAISE EXCEPTION 'Precondition Failed: Role membership recursion depth reached safety limit (50). Traversal aborted to prevent incomplete verification.';
        END IF;

        IF v_has_upstream_assumers THEN
            RAISE EXCEPTION 'Precondition Failed: A role in the upstream membership graph can assume txtli_read_only via SET ROLE. Isolation violated.';
        END IF;

        IF v_has_upstream_inheritors THEN
            RAISE EXCEPTION 'Precondition Failed: A role in the upstream membership graph can inherit privileges from txtli_read_only. Isolation violated.';
        END IF;

        IF v_has_unauthorized_members THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only has unauthorized direct member outside (postgres, supabase_admin).';
        END IF;

        IF v_has_unauthorized_admins THEN
            RAISE EXCEPTION 'Precondition Failed: txtli_read_only has unauthorized administrative member (admin_option=true) outside (postgres, supabase_admin).';
        END IF;

        IF v_has_postgres_assumers THEN
            RAISE EXCEPTION 'Precondition Failed: platform administrator roles (postgres, supabase_admin) have unauthorized upstream assumers outside (postgres, supabase_admin).';
        END IF;
    ELSE
        RAISE EXCEPTION 'Precondition Failed: pg_auth_members is missing "set_option" column. PostgreSQL 16+ is strictly required.';
    END IF;

    -- 1f. Collisions
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner') INTO v_role_exists;
    IF v_role_exists THEN
        RAISE EXCEPTION 'Precondition Failed: txtli_view_owner role already exists.';
    END IF;

    SELECT EXISTS (SELECT 1 FROM pg_views WHERE schemaname = 'public' AND viewname = 'pastes_metadata_vw') INTO v_view_exists;
    IF v_view_exists THEN
        RAISE EXCEPTION 'Precondition Failed: public.pastes_metadata_vw already exists.';
    END IF;

    SELECT EXISTS (SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select' AND polrelid = 'public.pastes'::regclass) INTO v_policy_exists;
    IF v_policy_exists THEN
        RAISE EXCEPTION 'Precondition Failed: Policy txtli_view_owner_select already exists.';
    END IF;

    -- 1g. Execution Identity Authority Verification
    -- Proves: The current database user has all required administrative capabilities:
    -- 1) Authority to create roles (rolsuper or rolcreaterole).
    -- 2) Privilege to create objects in schema public (rolsuper or CREATE on public).
    -- 3) Authority to grant CREATE on schema public to txtli_view_owner (rolsuper, schema owner, or GRANT OPTION).
    SELECT rolsuper, rolcreaterole INTO v_caller_super, v_caller_createrole 
    FROM pg_roles WHERE rolname = current_user;
    
    IF NOT (COALESCE(v_caller_super, false) OR COALESCE(v_caller_createrole, false)) THEN
        RAISE EXCEPTION 'Precondition Failed: Executing identity "%" lacks superuser or CREATEROLE authority required to provision verification roles.', current_user;
    END IF;

    IF NOT (COALESCE(v_caller_super, false) OR has_schema_privilege(current_user, 'public', 'CREATE')) THEN
        RAISE EXCEPTION 'Precondition Failed: Executing identity "%" lacks CREATE privilege on schema public to create metadata view.', current_user;
    END IF;

    -- Check if executing identity can grant CREATE on schema public to txtli_view_owner:
    -- In Supabase PostgreSQL 17+, schema public is commonly owned by pg_database_owner and the non-superuser
    -- administrator (postgres) lacks explicit GRANT OPTION.
    -- Authority requires one of:
    -- 1) Database superuser authority (v_caller_super = true).
    -- 2) Actual schema ownership (nspowner is current_user).
    -- 3) Explicit grant option for CREATE on public in schema ACL (aclexplode with is_grantable = true and grantee = current_user).
    -- 4) Actual SET ROLE eligibility on pg_database_owner (pg_has_role(current_user, 'pg_database_owner', 'SET') = true),
    --    allowing temporary assumption of schema-owner role during view ownership transfer.
    SELECT r.rolname INTO v_schema_owner_name
    FROM pg_namespace n
    JOIN pg_roles r ON r.oid = n.nspowner
    WHERE n.nspname = 'public';

    v_can_set_db_owner := pg_has_role(current_user, 'pg_database_owner', 'SET');

    -- 1) Specific check for USAGE grant authority on schema public:
    SELECT (
        COALESCE(v_caller_super, false) OR
        EXISTS (
            SELECT 1 FROM pg_namespace n
            WHERE n.nspname = 'public'
              AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        ) OR
        EXISTS (
            SELECT 1 
            FROM pg_namespace n,
                 aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
            WHERE n.nspname = 'public'
              AND a.privilege_type = 'USAGE'
              AND a.is_grantable = true
              AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        ) OR
        (v_schema_owner_name = 'pg_database_owner' AND COALESCE(v_can_set_db_owner, false))
    ) INTO v_can_grant_schema_usage;

    IF NOT v_can_grant_schema_usage THEN
        RAISE EXCEPTION 'Precondition Failed: Executing identity "%" lacks authority to grant USAGE on schema public to verification roles. Schema public is owned by role "%" and "%" lacks explicit USAGE WITH GRANT OPTION and lacks SET ROLE eligibility on pg_database_owner. Minimum required administrator action: GRANT USAGE ON SCHEMA public TO % WITH GRANT OPTION;', 
            current_user, v_schema_owner_name, current_user, current_user;
    END IF;

    -- 2) Specific check for CREATE grant authority on schema public:
    SELECT (
        COALESCE(v_caller_super, false) OR
        EXISTS (
            SELECT 1 FROM pg_namespace n
            WHERE n.nspname = 'public'
              AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        ) OR
        EXISTS (
            SELECT 1 
            FROM pg_namespace n,
                 aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
            WHERE n.nspname = 'public'
              AND a.privilege_type = 'CREATE'
              AND a.is_grantable = true
              AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        ) OR
        (v_schema_owner_name = 'pg_database_owner' AND COALESCE(v_can_set_db_owner, false))
    ) INTO v_can_grant_schema_create;

    IF NOT v_can_grant_schema_create THEN
        RAISE EXCEPTION 'Precondition Failed: Executing identity "%" lacks authority to grant temporary CREATE on schema public to txtli_view_owner. Schema public is owned by role "%" and "%" lacks explicit CREATE WITH GRANT OPTION and lacks SET ROLE eligibility on pg_database_owner. In PostgreSQL, transferring object ownership requires the new owner to possess CREATE privilege on the target schema. Minimum required administrator action: GRANT CREATE ON SCHEMA public TO % WITH GRANT OPTION;', 
            current_user, v_schema_owner_name, current_user, current_user;
    END IF;

    -- 1h. Table Authority Verification
    -- Proves: The executing identity has the required ownership and grant authority on all targeted tables:
    -- 1) Table public.pastes: Requires table ownership or superuser to manage RLS policies, revoke table/column privileges, and grant SELECT.
    -- 2) Table public.sync_tombstones: Requires table ownership, superuser, or SELECT grant option to grant SELECT to txtli_read_only.
    -- 3) Table public.system_state: Requires table ownership, superuser, or SELECT grant option to grant SELECT to txtli_read_only.
    SELECT r.rolname INTO v_pastes_owner
    FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
    WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace;

    SELECT (
        COALESCE(v_caller_super, false) OR
        v_pastes_owner = current_user
    ) INTO v_can_manage_pastes;

    IF NOT v_can_manage_pastes THEN
        RAISE EXCEPTION 'Precondition Failed: Executing identity "%" lacks ownership authority on table public.pastes required to manage policies, grants, and revocations. Table owner is "%". Minimum required action: Execute as "%" or transfer table ownership.',
            current_user, v_pastes_owner, v_pastes_owner;
    END IF;

    SELECT r.rolname INTO v_tombstones_owner
    FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
    WHERE c.relname = 'sync_tombstones' AND c.relnamespace = 'public'::regnamespace;

    SELECT (
        COALESCE(v_caller_super, false) OR
        v_tombstones_owner = current_user OR
        EXISTS (
            SELECT 1 
            FROM pg_class c,
                 aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
            WHERE c.relname = 'sync_tombstones' AND c.relnamespace = 'public'::regnamespace
              AND a.privilege_type = 'SELECT' AND a.is_grantable = true
              AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        )
    ) INTO v_can_grant_tombstones;

    IF NOT v_can_grant_tombstones THEN
        RAISE EXCEPTION 'Precondition Failed: Executing identity "%" lacks authority to grant SELECT on public.sync_tombstones to txtli_read_only. Table owner is "%".',
            current_user, v_tombstones_owner;
    END IF;

    SELECT r.rolname INTO v_system_state_owner
    FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
    WHERE c.relname = 'system_state' AND c.relnamespace = 'public'::regnamespace;

    SELECT (
        COALESCE(v_caller_super, false) OR
        v_system_state_owner = current_user OR
        EXISTS (
            SELECT 1 
            FROM pg_class c,
                 aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
            WHERE c.relname = 'system_state' AND c.relnamespace = 'public'::regnamespace
              AND a.privilege_type = 'SELECT' AND a.is_grantable = true
              AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        )
    ) INTO v_can_grant_system_state;

    IF NOT v_can_grant_system_state THEN
        RAISE EXCEPTION 'Precondition Failed: Executing identity "%" lacks authority to grant SELECT on public.system_state to txtli_read_only. Table owner is "%".',
            current_user, v_system_state_owner;
    END IF;

    -- Architectural Note on Database Superusers and Administrator Isolation:
    -- In PostgreSQL, database superusers (rolsuper = true) and principals with BYPASSRLS
    -- are outside Row Level Security and view ownership boundaries by engine design.
    -- The access boundaries established herein apply strictly to standard application users,
    -- unprivileged database roles, PostgREST API roles (anon, authenticated), and txtli_read_only.
END $$;

-- =====================================================================
-- 2. Implementation DDL and Grants
-- =====================================================================

-- Create the dedicated NOLOGIN owner
CREATE ROLE txtli_view_owner WITH NOLOGIN NOINHERIT;

-- Revoke any default database permissions from both roles
REVOKE ALL ON DATABASE postgres FROM txtli_read_only, txtli_view_owner;

-- Grant connection to database
GRANT CONNECT ON DATABASE postgres TO txtli_read_only;

-- Execute schema public permission changes under verified schema authority context
DO $$
DECLARE
    v_caller_role TEXT := current_user;
    v_can_set_db_owner BOOLEAN;
    v_has_direct_usage_authority BOOLEAN;
    v_use_path_a BOOLEAN;
BEGIN
    v_can_set_db_owner := pg_has_role(current_user, 'pg_database_owner', 'SET');

    SELECT (
        (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) OR
        EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = 'public' AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) OR
        EXISTS (
            SELECT 1 FROM pg_namespace n, aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
            WHERE n.nspname = 'public' AND a.privilege_type = 'USAGE' AND a.is_grantable = true
              AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        )
    ) INTO v_has_direct_usage_authority;

    v_use_path_a := (NOT v_has_direct_usage_authority) AND
        ((SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public') = 'pg_database_owner') AND
        COALESCE(v_can_set_db_owner, false);

    IF v_use_path_a THEN
        EXECUTE 'SET ROLE pg_database_owner';
        EXECUTE 'REVOKE ALL ON SCHEMA public FROM txtli_read_only, txtli_view_owner';
        EXECUTE 'GRANT USAGE ON SCHEMA public TO txtli_read_only, txtli_view_owner';
        EXECUTE format('SET ROLE %I', v_caller_role);
        IF current_user != v_caller_role THEN
            RAISE EXCEPTION 'Role restoration failed after granting schema USAGE: current_user is "%", expected "%"', current_user, v_caller_role;
        END IF;
    ELSIF v_has_direct_usage_authority THEN
        EXECUTE 'REVOKE ALL ON SCHEMA public FROM txtli_read_only, txtli_view_owner';
        EXECUTE 'GRANT USAGE ON SCHEMA public TO txtli_read_only, txtli_view_owner';
    ELSE
        RAISE EXCEPTION 'Execution authority violation: caller "%" lacks authority to grant USAGE on schema public.', v_caller_role;
    END IF;
END $$;

-- Re-establish sync table access
GRANT SELECT ON public.sync_tombstones TO txtli_read_only;
GRANT SELECT ON public.system_state TO txtli_read_only;

-- Hard boundary: Sever direct table and column access from the reader
REVOKE ALL ON public.pastes FROM txtli_read_only;

-- Exhaustive column-level revocations on public.pastes for txtli_read_only across all columns
DO $col_revoke$
DECLARE
    col RECORD;
BEGIN
    FOR col IN (
        SELECT column_name 
        FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'pastes'
    ) LOOP
        EXECUTE format('REVOKE ALL (%I) ON public.pastes FROM txtli_read_only', col.column_name);
    END LOOP;
END $col_revoke$;

-- Grant column-level SELECT strictly on the columns required by the metadata view
GRANT SELECT (id, version, views_remaining, expires_at, password_hash)
ON public.pastes
TO txtli_view_owner;

-- Create explicit RLS policy targeting only the view owner
CREATE POLICY txtli_view_owner_select ON public.pastes 
    FOR SELECT TO txtli_view_owner USING (true);

-- Create the Metadata View (exposing exactly 5 fields, no ciphertext)
CREATE VIEW public.pastes_metadata_vw AS
SELECT id, version, views_remaining, expires_at, (password_hash IS NOT NULL) AS has_password
FROM public.pastes;

-- API Shielding: Remove default PostgREST access (performed while current_user is still the view owner)
REVOKE ALL ON public.pastes_metadata_vw FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.pastes_metadata_vw FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON public.pastes_metadata_vw FROM authenticated';
    END IF;
END $$;

-- Final connection: Grant view to the reader (performed while current_user is still the view owner)
GRANT SELECT ON public.pastes_metadata_vw TO txtli_read_only;

-- Securely transfer ownership using a temporary CREATE grant
-- In PostgreSQL, altering object ownership requires the executor to:
-- 1) Have CREATE privilege on public schema (temporarily granted to txtli_view_owner), and
-- 2) Either be a superuser or hold membership in the target role.
-- If a non-superuser administrator executes, grant temporary membership, alter ownership, and immediately revoke.
-- When schema public is owned by pg_database_owner and caller holds membership in pg_database_owner,
-- assume pg_database_owner temporarily for the schema-level grant and immediate revocation.
DO $$
DECLARE
    v_caller_role TEXT := current_user;
    v_can_set_db_owner BOOLEAN;
    v_has_direct_create_authority BOOLEAN;
    v_use_path_a BOOLEAN;
BEGIN
    v_can_set_db_owner := pg_has_role(current_user, 'pg_database_owner', 'SET');

    SELECT (
        (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) OR
        EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = 'public' AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) OR
        EXISTS (
            SELECT 1 FROM pg_namespace n, aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
            WHERE n.nspname = 'public' AND a.privilege_type = 'CREATE' AND a.is_grantable = true
              AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        )
    ) INTO v_has_direct_create_authority;

    v_use_path_a := (NOT v_has_direct_create_authority) AND
        ((SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public') = 'pg_database_owner') AND
        COALESCE(v_can_set_db_owner, false);

    IF v_use_path_a THEN
        EXECUTE 'SET ROLE pg_database_owner';
        EXECUTE 'GRANT CREATE ON SCHEMA public TO txtli_view_owner';
        EXECUTE format('SET ROLE %I', v_caller_role);
        IF current_user != v_caller_role THEN
            RAISE EXCEPTION 'Role restoration failed after granting CREATE: current_user is "%", expected "%"', current_user, v_caller_role;
        END IF;
    ELSIF v_has_direct_create_authority THEN
        EXECUTE 'GRANT CREATE ON SCHEMA public TO txtli_view_owner';
    ELSE
        RAISE EXCEPTION 'Execution authority violation: caller "%" lacks authority to grant CREATE on schema public.', v_caller_role;
    END IF;
END $$;

DO $$
DECLARE
    v_caller_role TEXT := current_user;
    v_has_admin_option BOOLEAN;
BEGIN
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
        SELECT EXISTS (
            SELECT 1 
            FROM pg_auth_members m
            JOIN pg_roles r_target ON r_target.oid = m.roleid
            JOIN pg_roles r_member ON r_member.oid = m.member
            WHERE r_target.rolname = 'txtli_view_owner'
              AND r_member.rolname = current_user
              AND m.admin_option = true
        ) INTO v_has_admin_option;

        IF NOT COALESCE(v_has_admin_option, false) THEN
            RAISE EXCEPTION 'Precondition Failed: Executing identity "%" lacks ADMIN OPTION on txtli_view_owner required to grant temporary membership.', current_user;
        END IF;

        EXECUTE format('GRANT txtli_view_owner TO %I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE', v_caller_role);
    END IF;
END $$;

ALTER VIEW public.pastes_metadata_vw OWNER TO txtli_view_owner;

DO $$
BEGIN
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
        EXECUTE format('REVOKE txtli_view_owner FROM %I', current_user);
    END IF;
END $$;

DO $$
DECLARE
    v_caller_role TEXT := current_user;
    v_can_set_db_owner BOOLEAN;
    v_has_direct_create_authority BOOLEAN;
    v_use_path_a BOOLEAN;
BEGIN
    v_can_set_db_owner := pg_has_role(current_user, 'pg_database_owner', 'SET');

    SELECT (
        (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) OR
        EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = 'public' AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) OR
        EXISTS (
            SELECT 1 FROM pg_namespace n, aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
            WHERE n.nspname = 'public' AND a.privilege_type = 'CREATE' AND a.is_grantable = true
              AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        )
    ) INTO v_has_direct_create_authority;

    v_use_path_a := (NOT v_has_direct_create_authority) AND
        ((SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public') = 'pg_database_owner') AND
        COALESCE(v_can_set_db_owner, false);

    IF v_use_path_a THEN
        EXECUTE 'SET ROLE pg_database_owner';
        EXECUTE 'REVOKE CREATE ON SCHEMA public FROM txtli_view_owner';
        EXECUTE format('SET ROLE %I', v_caller_role);
        IF current_user != v_caller_role THEN
            RAISE EXCEPTION 'Role restoration failed after revoking CREATE: current_user is "%", expected "%"', current_user, v_caller_role;
        END IF;
    ELSIF v_has_direct_create_authority THEN
        EXECUTE 'REVOKE CREATE ON SCHEMA public FROM txtli_view_owner';
    ELSE
        RAISE EXCEPTION 'Execution authority violation: caller "%" lacks authority to revoke CREATE on schema public.', v_caller_role;
    END IF;
END $$;


-- =====================================================================
-- 3. Enforce Post-Creation Assertions (Rollback if failed)
-- =====================================================================
DO $$
DECLARE
    v_col_count INT;
    v_role_exists BOOLEAN;
    v_canlogin BOOLEAN;
    v_inherits BOOLEAN;
    v_is_super BOOLEAN;
    v_view_owner TEXT;
    v_col_names TEXT;
    v_has_memberships BOOLEAN;
    v_creator_member_count INT;
    v_creator_has_admin BOOLEAN;
    v_creator_has_set BOOLEAN;
    v_creator_has_inherit BOOLEAN;
    v_creator_valid_grantor BOOLEAN;
    v_has_upstream_assumers BOOLEAN;
    v_has_upstream_inheritors BOOLEAN;
    v_has_unauthorized_members BOOLEAN;
    v_has_unauthorized_admins BOOLEAN;
    v_has_maintain BOOLEAN;
    v_depth_limit_exceeded BOOLEAN;
    v_violating_col TEXT;
    col_rec RECORD;
    rel_rec RECORD;
    seq_rec RECORD;
    schema_rec RECORD;
BEGIN
    -- 3a. View Structural Assurance (Exact Ordered Column Matches)
    SELECT string_agg(attname, ',' ORDER BY attnum), count(*) INTO v_col_names, v_col_count
    FROM pg_attribute 
    WHERE attrelid = 'public.pastes_metadata_vw'::regclass
      AND attnum > 0
      AND NOT attisdropped;
    
    IF v_col_names != 'id,version,views_remaining,expires_at,has_password' THEN
        RAISE EXCEPTION 'Post-Check Failed: pastes_metadata_vw columns do not match exact ordered specification. Found: %', v_col_names;
    END IF;

    IF v_col_count != 5 THEN
        RAISE EXCEPTION 'Post-Check Failed: pastes_metadata_vw column count is %, expected exactly 5.', v_col_count;
    END IF;

    -- Verify pastes_metadata_vw executes with view owner privileges (security_invoker must NOT be enabled)
    IF EXISTS (
        SELECT 1 FROM pg_class c
        WHERE c.relname = 'pastes_metadata_vw'
          AND c.relnamespace = 'public'::regnamespace
          AND c.reloptions IS NOT NULL
          AND ('security_invoker=true' = ANY(c.reloptions) OR 'security_invoker=on' = ANY(c.reloptions) OR 'security_invoker=1' = ANY(c.reloptions))
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: pastes_metadata_vw must not have security_invoker enabled.';
    END IF;

    SELECT r.rolname INTO v_view_owner
    FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
    WHERE c.relnamespace = 'public'::regnamespace AND c.relname = 'pastes_metadata_vw';
    
    IF v_view_owner != 'txtli_view_owner' THEN
        RAISE EXCEPTION 'Post-Check Failed: pastes_metadata_vw is not owned by txtli_view_owner.';
    END IF;

    -- 3b. Read-Only Verifier Access Assurances
    IF NOT has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only cannot SELECT from metadata view.';
    END IF;

    IF has_table_privilege('txtli_read_only', 'public.pastes', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has direct SELECT access to public.pastes.';
    END IF;

    -- Direct catalog check: txtli_read_only holds zero table-level grants in pg_class.relacl on public.pastes
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
        WHERE n.nspname = 'public'
          AND c.relname = 'pastes'
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only holds direct table-level grants in pg_class.relacl on public.pastes.';
    END IF;

    -- Direct catalog check: txtli_read_only holds zero column-level grants in pg_attribute.attacl on public.pastes
    IF EXISTS (
        SELECT 1
        FROM pg_attribute att
        JOIN pg_class c ON c.oid = att.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(att.attacl) a
        WHERE n.nspname = 'public'
          AND c.relname = 'pastes'
          AND att.attnum > 0
          AND NOT att.attisdropped
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only holds direct column-level grants in pg_attribute.attacl on public.pastes.';
    END IF;

    -- Exhaustive check across every column of public.pastes
    FOR col_rec IN (
        SELECT attname AS column_name 
        FROM pg_attribute 
        WHERE attrelid = 'public.pastes'::regclass
          AND attnum > 0
          AND NOT attisdropped
    ) LOOP
        IF has_column_privilege('txtli_read_only', 'public.pastes', col_rec.column_name, 'SELECT') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has effective SELECT access to column "%" on public.pastes.', col_rec.column_name;
        END IF;
    END LOOP;

    -- Explicit assertions on sensitive columns
    IF has_column_privilege('txtli_read_only', 'public.pastes', 'content', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has effective SELECT access to "content" column.';
    END IF;
    
    IF has_column_privilege('txtli_read_only', 'public.pastes', 'password_hash', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has effective SELECT access to "password_hash" column.';
    END IF;
    
    IF has_column_privilege('txtli_read_only', 'public.pastes', 'password_salt', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has effective SELECT access to "password_salt" column.';
    END IF;

    IF NOT has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only cannot access sync_tombstones.';
    END IF;

    IF NOT has_table_privilege('txtli_read_only', 'public.system_state', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only cannot access system_state.';
    END IF;

    -- Least Privilege Assurance: Verify txtli_read_only holds zero write or administrative privileges on public verification tables
    IF has_table_privilege('txtli_read_only', 'public.pastes', 'INSERT') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'UPDATE') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'DELETE') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'TRUNCATE') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'REFERENCES') OR
       has_table_privilege('txtli_read_only', 'public.pastes', 'TRIGGER') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected write or administrative privileges on public.pastes.';
    END IF;

    IF has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'INSERT') OR
       has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'UPDATE') OR
       has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'DELETE') OR
       has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'TRUNCATE') OR
       has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'REFERENCES') OR
       has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'TRIGGER') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected write or administrative privileges on pastes_metadata_vw.';
    END IF;

    IF has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'INSERT') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'UPDATE') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'DELETE') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'TRUNCATE') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'REFERENCES') OR
       has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'TRIGGER') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected write or administrative privileges on sync_tombstones.';
    END IF;

    IF has_table_privilege('txtli_read_only', 'public.system_state', 'INSERT') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'UPDATE') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'DELETE') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'TRUNCATE') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'REFERENCES') OR
       has_table_privilege('txtli_read_only', 'public.system_state', 'TRIGGER') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected write or administrative privileges on system_state.';
    END IF;

    IF current_setting('server_version_num')::INT >= 170000 THEN
        EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_read_only', 'public.pastes';
        IF v_has_maintain THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected MAINTAIN privilege on public.pastes.';
        END IF;

        EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_read_only', 'public.pastes_metadata_vw';
        IF v_has_maintain THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected MAINTAIN privilege on pastes_metadata_vw.';
        END IF;

        EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_read_only', 'public.sync_tombstones';
        IF v_has_maintain THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected MAINTAIN privilege on sync_tombstones.';
        END IF;

        EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_read_only', 'public.system_state';
        IF v_has_maintain THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected MAINTAIN privilege on system_state.';
        END IF;
    END IF;

    -- Column-level write and foreign key audit across ALL relations in schema public
    SELECT format('public.%I (%I, privilege: %s)', c.relname, att.attname, a.privilege_type) INTO v_violating_col
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(att.attacl) a
    WHERE n.nspname = 'public'
      AND att.attnum > 0
      AND NOT att.attisdropped
      AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
      AND a.privilege_type IN ('INSERT', 'UPDATE', 'REFERENCES')
    LIMIT 1;

    IF v_violating_col IS NOT NULL THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only holds direct column-level write or foreign key grants on "%" in schema public.',
            v_violating_col;
    END IF;

    -- Verify txtli_read_only has zero effective column-level write or foreign key privileges across ALL relations in public
    FOR col_rec IN (
        SELECT c.oid, c.relname, att.attname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute att ON att.attrelid = c.oid
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'v', 'm', 'p')
          AND att.attnum > 0
          AND NOT att.attisdropped
    ) LOOP
        IF has_column_privilege('txtli_read_only', col_rec.oid, col_rec.attname, 'INSERT') OR
           has_column_privilege('txtli_read_only', col_rec.oid, col_rec.attname, 'UPDATE') OR
           has_column_privilege('txtli_read_only', col_rec.oid, col_rec.attname, 'REFERENCES') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected effective column-level write or foreign key privilege on "public.% (%)".',
                col_rec.relname, col_rec.attname;
        END IF;
    END LOOP;

    -- Comprehensive Effective Privilege Audit for txtli_read_only across ALL non-system schemas:
    -- 1. Schema-Level Privileges:
    -- Verify txtli_read_only has zero USAGE and zero CREATE on any non-system schema outside public
    FOR schema_rec IN (
        SELECT n.nspname 
        FROM pg_namespace n
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND n.nspname != 'public'
    ) LOOP
        IF has_schema_privilege('txtli_read_only', schema_rec.nspname, 'USAGE') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected effective USAGE privilege on non-system schema "%".', schema_rec.nspname;
        END IF;

        IF has_schema_privilege('txtli_read_only', schema_rec.nspname, 'CREATE') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected effective CREATE privilege on non-system schema "%".', schema_rec.nspname;
        END IF;
    END LOOP;

    -- 2. Relation-Level SELECT Access across ALL non-system schemas:
    -- In schema public, verify txtli_read_only has zero SELECT privileges on any relation
    -- other than the 3 allowed verification objects (public.pastes_metadata_vw, public.sync_tombstones, public.system_state).
    -- In external non-system schemas, verify txtli_read_only has zero reachable SELECT access (accounting for schema USAGE).
    FOR rel_rec IN (
        SELECT n.nspname, c.relname, c.oid
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
          AND NOT (n.nspname = 'public' AND c.relname IN ('pastes_metadata_vw', 'sync_tombstones', 'system_state'))
          AND (n.nspname = 'public' OR has_schema_privilege('txtli_read_only', n.nspname, 'USAGE'))
    ) LOOP
        IF has_table_privilege('txtli_read_only', rel_rec.oid, 'SELECT') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unauthorized effective SELECT access to relation "%.%".', rel_rec.nspname, rel_rec.relname;
        END IF;
    END LOOP;

    -- 3. Relation-Level Write and Administrative Access across ALL non-system schemas:
    -- Verify txtli_read_only has zero unapproved privileges (INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN) on ANY reachable relation in ANY non-system schema
    FOR rel_rec IN (
        SELECT n.nspname, c.relname, c.oid
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
          AND (n.nspname = 'public' OR has_schema_privilege('txtli_read_only', n.nspname, 'USAGE'))
    ) LOOP
        IF has_table_privilege('txtli_read_only', rel_rec.oid, 'INSERT') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'UPDATE') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'DELETE') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'TRUNCATE') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'REFERENCES') OR
           has_table_privilege('txtli_read_only', rel_rec.oid, 'TRIGGER') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unauthorized write or administrative privileges on relation "%.%".', rel_rec.nspname, rel_rec.relname;
        END IF;

        IF current_setting('server_version_num')::INT >= 170000 THEN
            EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_read_only', rel_rec.oid;
            IF v_has_maintain THEN
                RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unauthorized MAINTAIN privilege on relation "%.%".', rel_rec.nspname, rel_rec.relname;
            END IF;
        END IF;
    END LOOP;

    -- 4. Sequence-Level Access across ALL non-system schemas:
    -- Verify txtli_read_only has zero sequence privileges on ANY reachable sequence in ANY non-system schema
    FOR seq_rec IN (
        SELECT n.nspname, c.relname, c.oid
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND c.relkind = 'S'
          AND (n.nspname = 'public' OR has_schema_privilege('txtli_read_only', n.nspname, 'USAGE'))
    ) LOOP
        IF has_sequence_privilege('txtli_read_only', seq_rec.oid, 'USAGE') OR
           has_sequence_privilege('txtli_read_only', seq_rec.oid, 'SELECT') OR
           has_sequence_privilege('txtli_read_only', seq_rec.oid, 'UPDATE') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unauthorized privilege on sequence "%.%".', seq_rec.nspname, seq_rec.relname;
        END IF;
    END LOOP;

    -- 5. Direct Grants Verification across external non-system schemas:
    -- Verify txtli_read_only holds zero direct relation, sequence, or column grants in any external non-system schema
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND n.nspname != 'public'
          AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    ) OR EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('s', c.relowner))) a
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND n.nspname != 'public'
          AND c.relkind = 'S'
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    ) OR EXISTS (
        SELECT 1
        FROM pg_attribute att
        JOIN pg_class c ON c.oid = att.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(att.attacl) a
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
          AND n.nspname != 'public'
          AND att.attnum > 0
          AND NOT att.attisdropped
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only')
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only holds unauthorized direct relation, sequence, or column grants in an external non-system schema.';
    END IF;

    -- Database and Public Schema privilege assurances
    IF NOT has_database_privilege('txtli_read_only', current_database(), 'CONNECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only lacks CONNECT privilege on database "%".', current_database();
    END IF;

    IF has_database_privilege('txtli_read_only', current_database(), 'CREATE') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected CREATE privilege on database "%".', current_database();
    END IF;

    IF has_schema_privilege('txtli_read_only', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only has unexpected schema CREATE privileges.';
    END IF;

    IF NOT has_schema_privilege('txtli_read_only', 'public', 'USAGE') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_read_only lacks USAGE privilege on schema public.';
    END IF;

    -- 3c. Owner Isolation Assurances
    SELECT rolcanlogin, rolinherit, (rolsuper OR rolbypassrls) INTO v_canlogin, v_inherits, v_is_super
    FROM pg_roles WHERE rolname = 'txtli_view_owner';
    
    IF v_canlogin OR v_inherits OR v_is_super THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner attributes violated. Must be NOLOGIN NOINHERIT non-superuser.';
    END IF;

    -- Verify view owner cannot read public.pastes at the table level (must hold column-level SELECT only)
    IF has_table_privilege('txtli_view_owner', 'public.pastes', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unexpected table-level SELECT on public.pastes. Must hold column-level SELECT only.';
    END IF;

    -- Direct catalog check: txtli_view_owner holds zero table-level grants in pg_class.relacl on public.pastes
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
        WHERE n.nspname = 'public'
          AND c.relname = 'pastes'
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner holds unexpected table-level grants in pg_class.relacl on public.pastes.';
    END IF;

    -- Verify view owner holds effective column-level SELECT strictly on the 5 approved metadata source columns
    IF NOT (
        has_column_privilege('txtli_view_owner', 'public.pastes', 'id', 'SELECT') AND
        has_column_privilege('txtli_view_owner', 'public.pastes', 'version', 'SELECT') AND
        has_column_privilege('txtli_view_owner', 'public.pastes', 'views_remaining', 'SELECT') AND
        has_column_privilege('txtli_view_owner', 'public.pastes', 'expires_at', 'SELECT') AND
        has_column_privilege('txtli_view_owner', 'public.pastes', 'password_hash', 'SELECT')
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner lacks required column-level SELECT privileges on public.pastes (id, version, views_remaining, expires_at, password_hash).';
    END IF;

    -- Verify view owner holds zero effective SELECT on sensitive columns
    IF has_column_privilege('txtli_view_owner', 'public.pastes', 'content', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unexpected column-level SELECT access to "content" on public.pastes.';
    END IF;

    IF has_column_privilege('txtli_view_owner', 'public.pastes', 'password_salt', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unexpected column-level SELECT access to "password_salt" on public.pastes.';
    END IF;

    -- Verify view owner holds zero effective SELECT on any unapproved columns of public.pastes
    FOR col_rec IN (
        SELECT attname AS column_name
        FROM pg_attribute
        WHERE attrelid = 'public.pastes'::regclass
          AND attnum > 0
          AND NOT attisdropped
          AND attname NOT IN ('id', 'version', 'views_remaining', 'expires_at', 'password_hash')
    ) LOOP
        IF has_column_privilege('txtli_view_owner', 'public.pastes', col_rec.column_name, 'SELECT') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unexpected column-level SELECT access to column "%" on public.pastes.', col_rec.column_name;
        END IF;
    END LOOP;

    -- Verify view owner cannot write to or administer public.pastes
    IF has_table_privilege('txtli_view_owner', 'public.pastes', 'INSERT') OR
       has_table_privilege('txtli_view_owner', 'public.pastes', 'UPDATE') OR
       has_table_privilege('txtli_view_owner', 'public.pastes', 'DELETE') OR
       has_table_privilege('txtli_view_owner', 'public.pastes', 'TRUNCATE') OR
       has_table_privilege('txtli_view_owner', 'public.pastes', 'REFERENCES') OR
       has_table_privilege('txtli_view_owner', 'public.pastes', 'TRIGGER') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unexpected write or administrative privileges on public.pastes.';
    END IF;

    IF current_setting('server_version_num')::INT >= 170000 THEN
        EXECUTE 'SELECT has_table_privilege($1, $2, ''MAINTAIN'')' INTO v_has_maintain USING 'txtli_view_owner', 'public.pastes';
        IF v_has_maintain THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unexpected MAINTAIN privilege on public.pastes.';
        END IF;
    END IF;

    -- Verify view owner has zero column-level INSERT, UPDATE, or REFERENCES on public.pastes
    FOR col_rec IN (
        SELECT attname AS column_name
        FROM pg_attribute
        WHERE attrelid = 'public.pastes'::regclass
          AND attnum > 0
          AND NOT attisdropped
    ) LOOP
        IF has_column_privilege('txtli_view_owner', 'public.pastes', col_rec.column_name, 'INSERT') OR
           has_column_privilege('txtli_view_owner', 'public.pastes', col_rec.column_name, 'UPDATE') OR
           has_column_privilege('txtli_view_owner', 'public.pastes', col_rec.column_name, 'REFERENCES') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unexpected write or foreign key privilege on "public.pastes.%".', col_rec.column_name;
        END IF;
    END LOOP;

    -- Catalog check: verify pg_attribute.attacl grants for txtli_view_owner on public.pastes strictly target the 5 approved columns with SELECT
    IF EXISTS (
        SELECT 1
        FROM pg_attribute att
        JOIN pg_class c ON c.oid = att.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(att.attacl) a
        WHERE n.nspname = 'public'
          AND c.relname = 'pastes'
          AND att.attnum > 0
          AND NOT att.attisdropped
          AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')
          AND (att.attname NOT IN ('id', 'version', 'views_remaining', 'expires_at', 'password_hash') OR a.privilege_type != 'SELECT')
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner holds unauthorized column-level grants in pg_attribute.attacl on public.pastes.';
    END IF;

    -- Catalog check: verify exactly 5 column SELECT grants in pg_attribute.attacl for txtli_view_owner on public.pastes
    SELECT count(*) INTO v_col_count
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(att.attacl) a
    WHERE n.nspname = 'public'
      AND c.relname = 'pastes'
      AND att.attnum > 0
      AND NOT att.attisdropped
      AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')
      AND a.privilege_type = 'SELECT'
      AND att.attname IN ('id', 'version', 'views_remaining', 'expires_at', 'password_hash');

    IF v_col_count != 5 THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner expected exactly 5 column SELECT grants in pg_attribute.attacl on public.pastes, found %.', v_col_count;
    END IF;

    -- Verify view owner is NOT owner of public.pastes (ensures RLS enforcement cannot be bypassed)
    IF (SELECT relowner FROM pg_class WHERE relname = 'pastes' AND relnamespace = 'public'::regnamespace) = 
       (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner is the owner of public.pastes, which would bypass RLS.';
    END IF;

    -- Invariant: Public schema owner must remain strictly unchanged
    IF (SELECT nspowner FROM pg_namespace WHERE nspname = 'public') != (SELECT schema_owner FROM _dr_setup_invariants) THEN
        RAISE EXCEPTION 'Post-Check Failed: public schema owner was modified during setup transaction.';
    END IF;

    -- Invariant: public.pastes table owner must remain strictly unchanged
    IF (SELECT relowner FROM pg_class WHERE relname = 'pastes' AND relnamespace = 'public'::regnamespace) != (SELECT pastes_owner FROM _dr_setup_invariants) THEN
        RAISE EXCEPTION 'Post-Check Failed: public.pastes table owner was modified during setup transaction.';
    END IF;

    IF has_schema_privilege('txtli_view_owner', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner still possesses schema CREATE privileges.';
    END IF;

    -- Verify txtli_view_owner holds zero CREATE privilege on ANY non-system schema
    FOR schema_rec IN (
        SELECT n.nspname 
        FROM pg_namespace n
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
          AND n.nspname NOT LIKE 'pg_toast_temp_%'
    ) LOOP
        IF has_schema_privilege('txtli_view_owner', schema_rec.nspname, 'CREATE') THEN
            RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner still possesses CREATE privilege on schema "%".', schema_rec.nspname;
        END IF;
    END LOOP;

    -- 3. UPSTREAM of txtli_view_owner: Roles outside the administering identity that can assume, inherit, or administer txtli_view_owner
    -- Proves: The secure view owner is not exploitable or administrable by any application role.
    -- In PostgreSQL 16+, creating a role as a non-superuser administrator records the creator in pg_auth_members.
    -- Verify no roles outside the executing administrator can assume, inherit, or administer txtli_view_owner across all transitive paths.
    WITH RECURSIVE upstream_view_owner_graph AS (
        SELECT
            m.roleid,
            m.member,
            m.grantor,
            m.admin_option,
            m.inherit_option,
            m.set_option,
            ARRAY[m.roleid, m.member] AS path,
            1 AS depth,
            (m.inherit_option) AS path_can_inherit,
            (m.set_option) AS path_can_set
        FROM pg_auth_members m
        WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')

        UNION ALL

        SELECT
            m.roleid,
            m.member,
            m.grantor,
            m.admin_option,
            m.inherit_option,
            m.set_option,
            g.path || m.member AS path,
            g.depth + 1 AS depth,
            (g.path_can_inherit AND m.inherit_option) AS path_can_inherit,
            (g.path_can_set AND m.set_option) AS path_can_set
        FROM pg_auth_members m
        JOIN upstream_view_owner_graph g ON m.roleid = g.member
        WHERE NOT (m.member = ANY(g.path))
          AND g.depth <= 50
    )
    SELECT
        EXISTS (
            SELECT 1 FROM upstream_view_owner_graph g
            JOIN pg_roles r ON r.oid = g.member
            WHERE g.depth = 1 AND r.rolname != current_user
        ),
        EXISTS (
            SELECT 1 FROM upstream_view_owner_graph g
            JOIN pg_roles r ON r.oid = g.member
            WHERE g.path_can_set = true AND r.rolname != current_user
        ),
        EXISTS (
            SELECT 1 FROM upstream_view_owner_graph g
            JOIN pg_roles r ON r.oid = g.member
            WHERE g.path_can_inherit = true AND r.rolname != current_user
        ),
        EXISTS (
            SELECT 1 FROM upstream_view_owner_graph g
            JOIN pg_roles r ON r.oid = g.member
            WHERE g.admin_option = true AND r.rolname != current_user
        ),
        EXISTS (
            SELECT 1 FROM upstream_view_owner_graph WHERE depth >= 50
        )
    INTO v_has_unauthorized_members, v_has_upstream_assumers, v_has_upstream_inheritors, v_has_unauthorized_admins, v_depth_limit_exceeded;

    IF v_depth_limit_exceeded THEN
        RAISE EXCEPTION 'Post-Check Failed: Role membership recursion depth for txtli_view_owner reached safety limit (50). Traversal aborted to prevent incomplete verification.';
    END IF;

    IF v_has_unauthorized_members THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unauthorized direct members outside administering role.';
    END IF;

    IF v_has_upstream_assumers THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unauthorized UPSTREAM assumers capable of assuming the role via SET ROLE outside administering role.';
    END IF;

    IF v_has_upstream_inheritors THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unauthorized UPSTREAM inheritors capable of inheriting privileges from the role outside administering role.';
    END IF;

    IF v_has_unauthorized_admins THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has unauthorized administrative members outside administering role.';
    END IF;

    -- 4. DOWNSTREAM of txtli_view_owner: Roles that txtli_view_owner can assume
    -- Proves: The view owner is restricted solely to the privileges explicitly granted within this transaction.
    WITH RECURSIVE downstream_paths AS (
        SELECT roleid, member, ARRAY[roleid, member] AS path
        FROM pg_auth_members 
        WHERE member = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')
        UNION ALL
        SELECT m.roleid, m.member, p.path || m.roleid AS path
        FROM pg_auth_members m JOIN downstream_paths p ON p.roleid = m.member
        WHERE NOT (m.roleid = ANY(p.path))
    )
    SELECT EXISTS (SELECT 1 FROM downstream_paths) INTO v_has_memberships;
    IF v_has_memberships THEN
        RAISE EXCEPTION 'Post-Check Failed: txtli_view_owner has DOWNSTREAM grants. It must be strictly isolated.';
    END IF;

    -- Verify temporary membership in executing user was cleaned up before commit
    -- Neither set_option nor inherit_option must remain active for current_user
    IF EXISTS (
        SELECT 1 FROM pg_auth_members 
        WHERE roleid = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')
          AND member = (SELECT oid FROM pg_roles WHERE rolname = current_user)
          AND (set_option = true OR inherit_option = true)
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: Temporary membership of txtli_view_owner in "%" was not cleaned up.', current_user;
    END IF;

    -- If executing role is non-superuser on PostgreSQL 16+, explicitly verify the expected engine-managed creator membership state:
    -- 1) Exactly 1 membership record exists in pg_auth_members for (txtli_view_owner, current_user).
    -- 2) It possesses a valid grantor (current_user or authorized platform bootstrap role).
    -- 3) It possesses admin_option = true (engine-managed creator ADMIN OPTION).
    -- 4) It has set_option = false (cannot SET ROLE to view owner).
    -- 5) It has inherit_option = false (cannot inherit view owner privileges).
    -- 6) Runtime checks pg_has_role(..., 'SET') and pg_has_role(..., 'USAGE') evaluate to false.
    IF current_setting('server_version_num')::INT >= 160000 AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
        SELECT 
            count(*),
            bool_and(admin_option),
            bool_or(set_option),
            bool_or(inherit_option),
            bool_and(grantor IN (SELECT oid FROM pg_roles WHERE rolname IN (current_user, 'supabase_admin', 'postgres')))
        INTO 
            v_creator_member_count,
            v_creator_has_admin,
            v_creator_has_set,
            v_creator_has_inherit,
            v_creator_valid_grantor
        FROM pg_auth_members
        WHERE roleid = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')
          AND member = (SELECT oid FROM pg_roles WHERE rolname = current_user);

        IF v_creator_member_count != 1 THEN
            RAISE EXCEPTION 'Post-Check Failed: Expected exactly 1 engine-managed creator membership record for "%" on txtli_view_owner, found % records.', 
                current_user, v_creator_member_count;
        END IF;

        IF NOT COALESCE(v_creator_valid_grantor, false) THEN
            RAISE EXCEPTION 'Post-Check Failed: Engine-managed creator membership record for "%" on txtli_view_owner has unauthorized grantor.', current_user;
        END IF;

        IF NOT COALESCE(v_creator_has_admin, false) THEN
            RAISE EXCEPTION 'Post-Check Failed: Engine-managed creator membership for "%" lacks admin_option=true.', current_user;
        END IF;

        IF COALESCE(v_creator_has_set, false) THEN
            RAISE EXCEPTION 'Post-Check Failed: Creator membership for "%" unexpectedly retains set_option=true (temporary membership grant was not cleaned up).', current_user;
        END IF;

        IF COALESCE(v_creator_has_inherit, false) THEN
            RAISE EXCEPTION 'Post-Check Failed: Creator membership for "%" unexpectedly retains inherit_option=true.', current_user;
        END IF;

        IF pg_has_role(current_user, 'txtli_view_owner', 'SET') THEN
            RAISE EXCEPTION 'Post-Check Failed: Executing identity "%" unexpectedly retains SET ROLE capability on txtli_view_owner.', current_user;
        END IF;

        IF pg_has_role(current_user, 'txtli_view_owner', 'USAGE') THEN
            RAISE EXCEPTION 'Post-Check Failed: Executing identity "%" unexpectedly retains privilege inheritance on txtli_view_owner.', current_user;
        END IF;
    END IF;

    -- 3d. RLS Policy Audit on public.pastes
    -- 1) Verify txtli_view_owner_select policy exists and targets ONLY txtli_view_owner
    IF NOT EXISTS (
        SELECT 1 FROM pg_policy p
        WHERE p.polrelid = 'public.pastes'::regclass
          AND p.polname = 'txtli_view_owner_select'
          AND p.polcmd = 'r'
          AND p.polroles = ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')]
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: Expected policy "txtli_view_owner_select" on public.pastes targeting only txtli_view_owner was not found or has invalid configuration.';
    END IF;

    -- 2) Verify NO policy on public.pastes directly targets txtli_read_only
    IF EXISTS (
        SELECT 1 FROM pg_policy p
        WHERE p.polrelid = 'public.pastes'::regclass
          AND (SELECT oid FROM pg_roles WHERE rolname = 'txtli_read_only') = ANY(p.polroles)
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: A policy on public.pastes directly targets txtli_read_only.';
    END IF;

    -- 3) Verify NO policy on public.pastes targets PUBLIC (polroles contains 0 or empty)
    IF EXISTS (
        SELECT 1 FROM pg_policy p
        WHERE p.polrelid = 'public.pastes'::regclass
          AND (0 = ANY(p.polroles) OR p.polroles = '{}'::oid[])
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: A policy on public.pastes targets PUBLIC (polroles contains 0 or empty). Verifier isolation violated.';
    END IF;

    -- 3e. API Shielding Assurances
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') INTO v_role_exists;
    IF v_role_exists AND has_table_privilege('anon', 'public.pastes_metadata_vw', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: anon role has unexpected access to pastes_metadata_vw.';
    END IF;

    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') INTO v_role_exists;
    IF v_role_exists AND has_table_privilege('authenticated', 'public.pastes_metadata_vw', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: authenticated role has unexpected access to pastes_metadata_vw.';
    END IF;

    -- Proves: The PUBLIC pseudo-role holds zero direct privileges on the metadata view in relacl.
    IF EXISTS (
        SELECT 1 
        FROM pg_class c, aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a 
        WHERE c.relname = 'pastes_metadata_vw' 
          AND c.relnamespace = 'public'::regnamespace 
          AND a.grantee = 0
    ) THEN
        RAISE EXCEPTION 'Post-Check Failed: PUBLIC holds grants on pastes_metadata_vw in relacl.';
    END IF;

    IF has_table_privilege('public', 'public.pastes_metadata_vw', 'SELECT') THEN
        RAISE EXCEPTION 'Post-Check Failed: PUBLIC pseudo-role has effective SELECT access to pastes_metadata_vw.';
    END IF;

    -- Proves: Execution ends with the initial executing user identity active
    IF current_user != (SELECT executing_user FROM _dr_setup_invariants) THEN
        RAISE EXCEPTION 'Post-Check Failed: Execution ended with current_user ("%") different from initial executing user ("%"). Original role was not restored.', 
            current_user, (SELECT executing_user FROM _dr_setup_invariants);
    END IF;
END $$;

COMMIT;
