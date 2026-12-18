import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import * as fs from 'fs';
import * as path from 'path';

describe('PostgreSQL Read-Only Verifier Setup SQL Integration Tests (Disposable Engine: PGlite running PostgreSQL 18.3)', { timeout: 30000 }, () => {
  const sqlPath = path.resolve(__dirname, '../../scripts/dr/setup-read-only-verifier.sql');
  const setupSql = fs.readFileSync(sqlPath, 'utf8');

  async function createBaselineDb(): Promise<PGlite> {
    const db = new PGlite();
    
    // Provision baseline schema matching production PostgreSQL 16
    await db.exec(`
      -- Roles
      CREATE ROLE supabase_admin WITH SUPERUSER;
      CREATE ROLE anon WITH NOLOGIN;
      CREATE ROLE authenticated WITH NOLOGIN;
      CREATE ROLE txtli_read_only WITH LOGIN NOINHERIT;

      -- Schema ownership matching Supabase production (owned by pg_database_owner)
      ALTER SCHEMA public OWNER TO pg_database_owner;

      -- Base Tables
      CREATE TABLE public.pastes (
        id TEXT PRIMARY KEY,
        version INT NOT NULL DEFAULT 1,
        views_remaining INT NOT NULL DEFAULT 5,
        expires_at BIGINT NOT NULL,
        content TEXT NOT NULL,
        password_hash TEXT,
        password_salt TEXT,
        created_at BIGINT NOT NULL,
        max_views INT NOT NULL DEFAULT 5
      );
      ALTER TABLE public.pastes ENABLE ROW LEVEL SECURITY;

      CREATE TABLE public.sync_tombstones (
        id TEXT PRIMARY KEY,
        version INT NOT NULL DEFAULT 1,
        deleted_at BIGINT NOT NULL
      );

      CREATE TABLE public.system_state (
        id TEXT PRIMARY KEY,
        epoch INT NOT NULL DEFAULT 1,
        primary_db TEXT NOT NULL DEFAULT 'D1',
        status TEXT NOT NULL DEFAULT 'STANDBY'
      );

      -- Seed minimal test rows
      INSERT INTO public.pastes (id, version, views_remaining, expires_at, content, password_hash, password_salt, created_at, max_views)
      VALUES ('paste1', 1, 5, 1735689600, 'secret ciphertext', 'hash123', 'salt123', 1700000000, 5);

      INSERT INTO public.sync_tombstones (id, version, deleted_at) VALUES ('tomb1', 1, 1700000000);
      INSERT INTO public.system_state (id, epoch, primary_db, status) VALUES ('state1', 1, 'D1', 'STANDBY');

      -- Verified production grants: txtli_read_only initially has SELECT on pastes, sync_tombstones, system_state
      GRANT SELECT ON public.pastes TO txtli_read_only;
      GRANT SELECT ON public.sync_tombstones TO txtli_read_only;
      GRANT SELECT ON public.system_state TO txtli_read_only;

      -- Verified production membership: postgres is a member of txtli_read_only with ADMIN TRUE, SET FALSE, INHERIT FALSE
      GRANT txtli_read_only TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
    `);

    return db;
  }

  it('1. Successfully executes and commits setup SQL on verified production baseline (confirming engine version >= 14)', async () => {
    const db = await createBaselineDb();

    // Confirm actual engine version used in disposable test environment
    const verRes = await db.query<{ version: string; server_version: string; server_version_num: string }>(
      "SELECT version(), current_setting('server_version') AS server_version, current_setting('server_version_num') AS server_version_num"
    );
    expect(verRes.rows[0].server_version).toBe('18.3');
    expect(parseInt(verRes.rows[0].server_version_num, 10)).toBeGreaterThanOrEqual(160000);

    // Execute the exact setup script
    await db.exec(setupSql);

    // Verify view owner was created with NOLOGIN, NOINHERIT
    const ownerRes = await db.query<{ rolname: string; rolcanlogin: boolean; rolinherit: boolean }>(
      "SELECT rolname, rolcanlogin, rolinherit FROM pg_roles WHERE rolname = 'txtli_view_owner'"
    );
    expect(ownerRes.rows.length).toBe(1);
    expect(ownerRes.rows[0].rolcanlogin).toBe(false);
    expect(ownerRes.rows[0].rolinherit).toBe(false);

    // Verify metadata view existence and ownership
    const viewRes = await db.query<{ viewname: string; viewowner: string }>(
      `SELECT c.relname AS viewname, r.rolname AS viewowner 
       FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner 
       WHERE c.relname = 'pastes_metadata_vw' AND c.relnamespace = 'public'::regnamespace`
    );
    expect(viewRes.rows.length).toBe(1);
    expect(viewRes.rows[0].viewowner).toBe('txtli_view_owner');

    // Verify exact 5 ordered metadata columns
    const colsRes = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'pastes_metadata_vw' ORDER BY ordinal_position"
    );
    const colNames = colsRes.rows.map(r => r.column_name);
    expect(colNames).toEqual(['id', 'version', 'views_remaining', 'expires_at', 'has_password']);

    // Verify query through metadata view exposes only metadata and hides ciphertext
    const metaRows = await db.query<{ id: string; version: number; has_password: boolean }>(
      'SELECT id, version, has_password FROM public.pastes_metadata_vw'
    );
    expect(metaRows.rows.length).toBe(1);
    expect(metaRows.rows[0].id).toBe('paste1');
    expect(metaRows.rows[0].has_password).toBe(true);

    // Verify effective privilege checks
    const privRes = await db.query<{
      can_select_view: boolean;
      can_select_pastes: boolean;
      can_select_content: boolean;
      can_select_hash: boolean;
      can_select_salt: boolean;
      can_select_tombstones: boolean;
      can_select_state: boolean;
    }>(`
      SELECT 
        has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'SELECT') AS can_select_view,
        has_table_privilege('txtli_read_only', 'public.pastes', 'SELECT') AS can_select_pastes,
        has_column_privilege('txtli_read_only', 'public.pastes', 'content', 'SELECT') AS can_select_content,
        has_column_privilege('txtli_read_only', 'public.pastes', 'password_hash', 'SELECT') AS can_select_hash,
        has_column_privilege('txtli_read_only', 'public.pastes', 'password_salt', 'SELECT') AS can_select_salt,
        has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'SELECT') AS can_select_tombstones,
        has_table_privilege('txtli_read_only', 'public.system_state', 'SELECT') AS can_select_state
    `);
    const p = privRes.rows[0];
    expect(p.can_select_view).toBe(true);
    expect(p.can_select_pastes).toBe(false);
    expect(p.can_select_content).toBe(false);
    expect(p.can_select_hash).toBe(false);
    expect(p.can_select_salt).toBe(false);
    expect(p.can_select_tombstones).toBe(true);
    expect(p.can_select_state).toBe(true);

    // Verify txtli_view_owner privilege isolation (column-level SELECT only on 5 metadata fields)
    const voPrivRes = await db.query<{
      table_select: boolean;
      col_id: boolean;
      col_version: boolean;
      col_views: boolean;
      col_expires: boolean;
      col_hash: boolean;
      col_content: boolean;
      col_salt: boolean;
    }>(`
      SELECT
        has_table_privilege('txtli_view_owner', 'public.pastes', 'SELECT') AS table_select,
        has_column_privilege('txtli_view_owner', 'public.pastes', 'id', 'SELECT') AS col_id,
        has_column_privilege('txtli_view_owner', 'public.pastes', 'version', 'SELECT') AS col_version,
        has_column_privilege('txtli_view_owner', 'public.pastes', 'views_remaining', 'SELECT') AS col_views,
        has_column_privilege('txtli_view_owner', 'public.pastes', 'expires_at', 'SELECT') AS col_expires,
        has_column_privilege('txtli_view_owner', 'public.pastes', 'password_hash', 'SELECT') AS col_hash,
        has_column_privilege('txtli_view_owner', 'public.pastes', 'content', 'SELECT') AS col_content,
        has_column_privilege('txtli_view_owner', 'public.pastes', 'password_salt', 'SELECT') AS col_salt
    `);
    const vo = voPrivRes.rows[0];
    expect(vo.table_select).toBe(false);
    expect(vo.col_id).toBe(true);
    expect(vo.col_version).toBe(true);
    expect(vo.col_views).toBe(true);
    expect(vo.col_expires).toBe(true);
    expect(vo.col_hash).toBe(true);
    expect(vo.col_content).toBe(false);
    expect(vo.col_salt).toBe(false);

    // Verify catalog attacl on public.pastes for txtli_view_owner
    const attaclRes = await db.query<{ attname: string; privilege_type: string }>(`
      SELECT att.attname, a.privilege_type
      FROM pg_attribute att
      CROSS JOIN LATERAL aclexplode(att.attacl) a
      WHERE att.attrelid = 'public.pastes'::regclass
        AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')
      ORDER BY att.attname
    `);
    expect(attaclRes.rows.length).toBe(5);
    expect(attaclRes.rows.map(r => r.attname).sort()).toEqual([
      'expires_at', 'id', 'password_hash', 'version', 'views_remaining'
    ]);
    expect(attaclRes.rows.every(r => r.privilege_type === 'SELECT')).toBe(true);

    // Verify temporary membership was cleaned up
    const tempMemberRes = await db.query(
      `SELECT 1 FROM pg_auth_members 
       WHERE roleid = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')
         AND member = (SELECT oid FROM pg_roles WHERE rolname = current_user)`
    );
    expect(tempMemberRes.rows.length).toBe(0);

    // Verify schema CREATE privilege was revoked from txtli_view_owner
    const createPrivRes = await db.query<{ has_create: boolean }>(
      "SELECT has_schema_privilege('txtli_view_owner', 'public', 'CREATE') AS has_create"
    );
    expect(createPrivRes.rows[0].has_create).toBe(false);
  });

  it('2. Fails closed when an upstream member has direct set_option = true and cleanly rolls back', async () => {
    const db = await createBaselineDb();
    await db.exec(`
      CREATE ROLE untrusted_user WITH LOGIN;
      GRANT txtli_read_only TO untrusted_user WITH SET TRUE, INHERIT FALSE;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: A role in the upstream membership graph can assume txtli_read_only via SET ROLE');
    }
    expect(failed).toBe(true);

    // Rollback session after failure
    await db.exec('ROLLBACK;');

    // Ensure rollback leaves zero partial objects
    const viewExists = await db.query("SELECT 1 FROM pg_views WHERE viewname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('3. Fails closed when an upstream member has direct inherit_option = true and cleanly rolls back', async () => {
    const db = await createBaselineDb();
    await db.exec(`
      CREATE ROLE inheritor_user WITH LOGIN INHERIT;
      GRANT txtli_read_only TO inheritor_user WITH INHERIT TRUE, SET FALSE;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: A role in the upstream membership graph can inherit privileges from txtli_read_only');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const viewExists = await db.query("SELECT 1 FROM pg_views WHERE viewname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
  });

  it('4. Fails closed on nested membership path with set_option = true and cleanly rolls back', async () => {
    const db = await createBaselineDb();
    await db.exec(`
      CREATE ROLE intermediate_role WITH NOLOGIN;
      CREATE ROLE nested_user WITH LOGIN;
      GRANT txtli_read_only TO intermediate_role WITH SET TRUE, INHERIT FALSE;
      GRANT intermediate_role TO nested_user WITH SET TRUE, INHERIT FALSE;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: A role in the upstream membership graph can assume txtli_read_only via SET ROLE');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('5. Fails closed on mixed inherit_option and set_option path and cleanly rolls back', async () => {
    const db = await createBaselineDb();
    await db.exec(`
      CREATE ROLE intermediate_role WITH NOLOGIN INHERIT;
      CREATE ROLE nested_user WITH LOGIN;
      -- Intermediate inherits txtli_read_only, and nested_user can SET ROLE into intermediate
      GRANT txtli_read_only TO intermediate_role WITH INHERIT TRUE, SET FALSE;
      GRANT intermediate_role TO nested_user WITH SET TRUE, INHERIT FALSE;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: A role in the upstream membership graph can inherit privileges from txtli_read_only');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('6. Fails closed when an unauthorized role holds administrative delegation (admin_option = true)', async () => {
    const db = await createBaselineDb();
    await db.exec(`
      CREATE ROLE rogue_admin WITH LOGIN;
      GRANT txtli_read_only TO rogue_admin WITH ADMIN OPTION, SET FALSE, INHERIT FALSE;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only has unauthorized direct member outside (postgres, supabase_admin)');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('7. Fails closed on unauthorized direct member even with all grant options set to false', async () => {
    const db = await createBaselineDb();
    await db.exec(`
      CREATE ROLE regular_member WITH LOGIN;
      GRANT txtli_read_only TO regular_member WITH ADMIN FALSE, SET FALSE, INHERIT FALSE;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only has unauthorized direct member outside (postgres, supabase_admin)');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('8. Fails closed when txtli_read_only has downstream grants (roles it can assume)', async () => {
    const db = await createBaselineDb();
    await db.exec(`
      CREATE ROLE app_role WITH NOLOGIN;
      GRANT app_role TO txtli_read_only;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only has DOWNSTREAM grants');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('9. Fails closed when public.pastes is missing sensitive column (password_hash)', async () => {
    const db = await createBaselineDb();
    await db.exec('ALTER TABLE public.pastes DROP COLUMN password_hash');

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: public.pastes is missing "password_hash" column');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('10. Fails closed when RLS is disabled on public.pastes', async () => {
    const db = await createBaselineDb();
    await db.exec('ALTER TABLE public.pastes DISABLE ROW LEVEL SECURITY');

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Row Level Security is not enabled on public.pastes');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('11. Fails closed when a restrictive RLS policy exists on public.pastes', async () => {
    const db = await createBaselineDb();
    await db.exec('CREATE POLICY restrict_pastes ON public.pastes AS RESTRICTIVE USING (false)');

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: public.pastes has RESTRICTIVE RLS policies');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('12. Specifically detects invalid privilege-name in has_schema_privilege and validates catalog-based grant option check', async () => {
    const db = await createBaselineDb();

    // 1. Prove has_schema_privilege rejects invalid privilege types with PostgreSQL engine error
    let invalidPrivError = false;
    try {
      await db.exec('CREATE ROLE schema_tester WITH LOGIN;');
      await db.query("SELECT has_schema_privilege('schema_tester', 'public', 'SELECT')");
    } catch (e: any) {
      invalidPrivError = true;
      expect(e.message).toContain('unrecognized privilege type: "SELECT"');
    }
    expect(invalidPrivError).toBe(true);

    // 2. Validate catalog-based authority check under various configurations
    await db.exec(`
      CREATE ROLE schema_owner WITH LOGIN;
      CREATE ROLE admin_with_grant_option WITH LOGIN CREATEROLE;
      CREATE ROLE admin_without_grant_option WITH LOGIN CREATEROLE;
      CREATE ROLE owner_member_user WITH LOGIN CREATEROLE;
      CREATE ROLE regular_usage_user WITH LOGIN;

      GRANT USAGE ON SCHEMA public TO schema_owner, admin_with_grant_option, admin_without_grant_option, owner_member_user, regular_usage_user;
      GRANT CREATE ON SCHEMA public TO admin_with_grant_option WITH GRANT OPTION;
      GRANT CREATE ON SCHEMA public TO admin_without_grant_option;
      GRANT schema_owner TO owner_member_user;
    `);

    async function evaluateCatalogAuthority(targetRole: string): Promise<boolean> {
      const res = await db.query<{ can_grant: boolean }>(`
        SELECT (
          COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = '${targetRole}'), false) OR
          EXISTS (
            SELECT 1 FROM pg_namespace n
            WHERE n.nspname = 'public'
              AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = '${targetRole}')
          ) OR
          EXISTS (
            SELECT 1 
            FROM pg_namespace n,
                 aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
            WHERE n.nspname = 'public'
              AND a.privilege_type = 'CREATE'
              AND a.is_grantable = true
              AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = '${targetRole}')
          )
        ) AS can_grant
      `);
      return res.rows[0].can_grant;
    }

    // A. Positive: Superuser has authority
    expect(await evaluateCatalogAuthority('postgres')).toBe(true);

    // B. Positive: Explicit WITH GRANT OPTION grantee has authority
    expect(await evaluateCatalogAuthority('admin_with_grant_option')).toBe(true);

    // C. Negative: Non-grantee without grant option lacks authority (fails closed)
    expect(await evaluateCatalogAuthority('admin_without_grant_option')).toBe(false);

    // D. Positive: Actual schema owner has authority
    await db.exec('ALTER SCHEMA public OWNER TO schema_owner;');
    expect(await evaluateCatalogAuthority('schema_owner')).toBe(true);

    // E. Negative: Merely being a member of schema-owner role does not confer direct authority as current_user
    expect(await evaluateCatalogAuthority('owner_member_user')).toBe(false);

    // F. Negative: Regular user with only USAGE lacks authority
    expect(await evaluateCatalogAuthority('regular_usage_user')).toBe(false);

    // Restore public schema ownership to pg_database_owner
    await db.exec('ALTER SCHEMA public OWNER TO pg_database_owner;');
  });

  it('13. Setup SQL fails closed when caller is a non-superuser administrator lacking schema grant authority (Supabase pg_database_owner model)', async () => {
    const db = await createBaselineDb();

    // Confirm schema public is owned by pg_database_owner
    const schemaOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwner).toBe('pg_database_owner');

    // Create a non-superuser tenant administrator with CREATEROLE and standard CREATE on public (no grant option)
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      GRANT SELECT ON public.pastes TO tenant_admin;
      GRANT SELECT ON public.sync_tombstones TO tenant_admin;
      GRANT SELECT ON public.system_state TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Executing identity "tenant_admin" lacks authority to grant USAGE on schema public to verification roles.');
      expect(e.message).toContain('Schema public is owned by role "pg_database_owner"');
      expect(e.message).toContain('Minimum required administrator action: GRANT USAGE ON SCHEMA public TO tenant_admin WITH GRANT OPTION;');
    }
    expect(failed).toBe(true);

    // Clean rollback must precede resetting role outside the aborted transaction block
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
    const policyExists = await db.query("SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select'");
    expect(policyExists.rows.length).toBe(0);
  });

  it('14. Accurately classifies mixed and non-assuming membership paths in PostgreSQL 16+', async () => {
    const db = await createBaselineDb();

    await db.exec(`
      CREATE ROLE role_a WITH NOLOGIN;
      CREATE ROLE user_set_then_inherit WITH LOGIN INHERIT;
      GRANT txtli_read_only TO role_a WITH SET TRUE, INHERIT FALSE;
      GRANT role_a TO user_set_then_inherit WITH SET FALSE, INHERIT TRUE;

      CREATE ROLE role_b WITH NOLOGIN INHERIT;
      CREATE ROLE user_inherit_then_set WITH LOGIN;
      GRANT txtli_read_only TO role_b WITH SET FALSE, INHERIT TRUE;
      GRANT role_b TO user_inherit_then_set WITH SET TRUE, INHERIT FALSE;

      CREATE ROLE user_no_inherit WITH LOGIN NOINHERIT;
      GRANT txtli_read_only TO user_no_inherit WITH SET FALSE, INHERIT TRUE;

      CREATE ROLE user_with_inherit_false WITH LOGIN INHERIT;
      GRANT txtli_read_only TO user_with_inherit_false WITH SET FALSE, INHERIT FALSE;

      CREATE ROLE role_c WITH NOLOGIN;
      CREATE ROLE user_pure_set WITH LOGIN;
      GRANT txtli_read_only TO role_c WITH SET TRUE, INHERIT FALSE;
      GRANT role_c TO user_pure_set WITH SET TRUE, INHERIT FALSE;
    `);

    const queryRes = await db.query<{
      rolname: string;
      depth: number;
      path_can_set: boolean;
      path_can_inherit: boolean;
    }>(`
      WITH RECURSIVE
      target_role AS (
          SELECT oid, rolname FROM pg_roles WHERE rolname = 'txtli_read_only'
      ),
      upstream_graph AS (
          SELECT
              m.roleid,
              m.member,
              m.admin_option,
              m.inherit_option,
              m.set_option,
              ARRAY[m.roleid, m.member] AS path,
              1 AS depth,
              (m.inherit_option) AS path_can_inherit,
              (m.set_option) AS path_can_set
          FROM pg_auth_members m
          JOIN target_role t ON m.roleid = t.oid
          JOIN pg_roles r ON r.oid = m.member

          UNION ALL

          SELECT
              m.roleid,
              m.member,
              m.admin_option,
              m.inherit_option,
              m.set_option,
              g.path || m.member AS path,
              g.depth + 1 AS depth,
              (g.path_can_inherit AND m.inherit_option) AS path_can_inherit,
              (g.path_can_set AND m.set_option) AS path_can_set
          FROM pg_auth_members m
          JOIN upstream_graph g ON m.roleid = g.member
          JOIN pg_roles r ON r.oid = m.member
          WHERE NOT (m.member = ANY(g.path))
            AND g.depth < 50
      )
      SELECT 
          r.rolname, 
          g.depth, 
          g.path_can_set, 
          g.path_can_inherit
      FROM upstream_graph g
      JOIN pg_roles r ON r.oid = g.member
    `);

    const roleMap = new Map<string, { path_can_set: boolean; path_can_inherit: boolean }>();
    for (const row of queryRes.rows) {
      roleMap.set(row.rolname, {
        path_can_set: row.path_can_set,
        path_can_inherit: row.path_can_inherit,
      });
    }

    // 1. Mixed SET -> INHERIT: user_set_then_inherit cannot set role and cannot inherit
    const setThenInherit = roleMap.get('user_set_then_inherit')!;
    expect(setThenInherit.path_can_set).toBe(false);
    expect(setThenInherit.path_can_inherit).toBe(false);

    // 2. Mixed INHERIT -> SET: user_inherit_then_set cannot set role and cannot inherit
    const inheritThenSet = roleMap.get('user_inherit_then_set')!;
    expect(inheritThenSet.path_can_set).toBe(false);
    expect(inheritThenSet.path_can_inherit).toBe(false);

    // 3. Member with rolinherit = false but explicit INHERIT TRUE: inherits privileges at runtime
    const noInherit = roleMap.get('user_no_inherit')!;
    expect(noInherit.path_can_inherit).toBe(true);
    expect(noInherit.path_can_set).toBe(false);
    const runtimePrivCheck1 = await db.query<{ can_sel: boolean }>(
      "SELECT has_table_privilege('user_no_inherit', 'public.pastes', 'SELECT') AS can_sel"
    );
    expect(runtimePrivCheck1.rows[0].can_sel).toBe(true);

    // 4. Member with rolinherit = true but explicit INHERIT FALSE: does NOT inherit privileges at runtime
    const withInheritFalse = roleMap.get('user_with_inherit_false')!;
    expect(withInheritFalse.path_can_inherit).toBe(false);
    expect(withInheritFalse.path_can_set).toBe(false);
    const runtimePrivCheck2 = await db.query<{ can_sel: boolean }>(
      "SELECT has_table_privilege('user_with_inherit_false', 'public.pastes', 'SELECT') AS can_sel"
    );
    expect(runtimePrivCheck2.rows[0].can_sel).toBe(false);

    // 5. Pure SET chain: user_pure_set CAN assume transitively via SET ROLE
    const pureSet = roleMap.get('user_pure_set')!;
    expect(pureSet.path_can_set).toBe(true);
    expect(pureSet.path_can_inherit).toBe(false);

    // 6. Verified production postgres membership: neither assumes nor inherits
    const pgAdmin = roleMap.get('postgres')!;
    expect(pgAdmin.path_can_set).toBe(false);
    expect(pgAdmin.path_can_inherit).toBe(false);
  });

  it('15. Valid PostgreSQL 17-compatible administrative configuration: non-superuser administrator with explicit schema grant authority executes and commits setup SQL', async () => {
    const db = await createBaselineDb();

    // Baseline public schema is owned by pg_database_owner
    const schemaOwnerBefore = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwnerBefore).toBe('pg_database_owner');

    // Create a non-superuser administrator with CREATEROLE and explicit GRANT OPTION on schema public
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin WITH GRANT OPTION;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
    `);

    const tableOwnerBefore = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace"
    )).rows[0].rolname;
    expect(tableOwnerBefore).toBe('tenant_admin');

    await db.exec('SET ROLE tenant_admin;');

    // Execute the exact setup script from disk
    await db.exec(setupSql);

    // Return to superuser to verify invariants across roles
    await db.exec('RESET ROLE;');

    // 1. Verify view owner created with NOLOGIN, NOINHERIT
    const ownerRes = await db.query<{ rolname: string; rolcanlogin: boolean; rolinherit: boolean }>(
      "SELECT rolname, rolcanlogin, rolinherit FROM pg_roles WHERE rolname = 'txtli_view_owner'"
    );
    expect(ownerRes.rows.length).toBe(1);
    expect(ownerRes.rows[0].rolcanlogin).toBe(false);
    expect(ownerRes.rows[0].rolinherit).toBe(false);

    // 2. Verify view ownership and 5 columns
    const viewRes = await db.query<{ viewname: string; viewowner: string }>(
      `SELECT c.relname AS viewname, r.rolname AS viewowner 
       FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner 
       WHERE c.relname = 'pastes_metadata_vw' AND c.relnamespace = 'public'::regnamespace`
    );
    expect(viewRes.rows.length).toBe(1);
    expect(viewRes.rows[0].viewowner).toBe('txtli_view_owner');

    // 3. Verify schema owner was NOT modified (remains pg_database_owner)
    const schemaOwnerAfter = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwnerAfter).toBe('pg_database_owner');

    // 4. Verify table owner was NOT modified
    const tableOwnerAfter = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace"
    )).rows[0].rolname;
    expect(tableOwnerAfter).toBe(tableOwnerBefore);

    // 5. Verify temporary membership in tenant_admin was cleaned up (neither set nor inherit remain true)
    const activeMemberRes = await db.query(
      `SELECT 1 FROM pg_auth_members 
       WHERE roleid = (SELECT oid FROM pg_roles WHERE rolname = 'txtli_view_owner')
         AND member = (SELECT oid FROM pg_roles WHERE rolname = 'tenant_admin')
         AND (set_option = true OR inherit_option = true)`
    );
    expect(activeMemberRes.rows.length).toBe(0);

    // 6. Verify schema CREATE privilege was revoked from txtli_view_owner
    const createPrivRes = await db.query<{ has_create: boolean }>(
      "SELECT has_schema_privilege('txtli_view_owner', 'public', 'CREATE') AS has_create"
    );
    expect(createPrivRes.rows[0].has_create).toBe(false);
  });

  it('16. Failure during ownership transfer: rolls back cleanly and leaves no artifacts', async () => {
    const db = await createBaselineDb();

    // In this test, we demonstrate that attempting ALTER VIEW OWNER without txtli_view_owner
    // having schema CREATE fails at the PostgreSQL engine level and rolls back cleanly.
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin WITH GRANT OPTION;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Prepare modified SQL where schema CREATE grant to txtli_view_owner is omitted
    const sqlWithoutSchemaGrant = setupSql
      .replaceAll(
        "EXECUTE 'GRANT CREATE ON SCHEMA public TO txtli_view_owner';",
        "NULL; -- OMITTED GRANT CREATE"
      );

    let failed = false;
    try {
      await db.exec(sqlWithoutSchemaGrant);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('permission denied for schema public');
    }
    expect(failed).toBe(true);

    // Clean rollback
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
  });

  it('17. Failure during postconditions rolls back transaction and leaves no verifier role, view, or policy behind', async () => {
    const db = await createBaselineDb();

    // Prepare setup SQL with an injected postcheck failure to test rollback mechanics
    const modifiedSql = setupSql.replace(
      "IF v_col_names != 'id,version,views_remaining,expires_at,has_password' THEN",
      "IF true THEN -- simulate postcheck assertion failure"
    );

    let failed = false;
    try {
      await db.exec(modifiedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: pastes_metadata_vw columns do not match exact ordered specification');
    }
    expect(failed).toBe(true);

    // Clean rollback
    await db.exec('ROLLBACK;');

    // Verify ZERO verifier objects or roles persist
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);

    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);

    const policyExists = await db.query("SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select'");
    expect(policyExists.rows.length).toBe(0);
  });

  it('18. Confirms setup SQL preserves schema owner and application-table owner invariants', async () => {
    const db = await createBaselineDb();

    const initialSchemaOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(initialSchemaOwner).toBe('pg_database_owner');

    const initialTableOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace"
    )).rows[0].rolname;

    // Execute setup SQL
    await db.exec(setupSql);

    const postSchemaOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(postSchemaOwner).toBe(initialSchemaOwner);

    const postTableOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace"
    )).rows[0].rolname;
    expect(postTableOwner).toBe(initialTableOwner);
  });

  it('19. Confirms setup SQL preserves all intended read-only and metadata-isolation properties', async () => {
    const db = await createBaselineDb();

    // Execute setup SQL
    await db.exec(setupSql);

    // 1. Metadata view SELECT allowed
    const canSelectView = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'SELECT') AS can"
    )).rows[0].can;
    expect(canSelectView).toBe(true);

    // 2. Direct pastes table access denied
    const canSelectTable = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes', 'SELECT') AS can"
    )).rows[0].can;
    expect(canSelectTable).toBe(false);

    // 3. Sensitive columns explicitly denied
    const colChecks = await db.query<{ col: string; can: boolean }>(`
      SELECT 'content' AS col, has_column_privilege('txtli_read_only', 'public.pastes', 'content', 'SELECT') AS can
      UNION ALL
      SELECT 'password_hash' AS col, has_column_privilege('txtli_read_only', 'public.pastes', 'password_hash', 'SELECT') AS can
      UNION ALL
      SELECT 'password_salt' AS col, has_column_privilege('txtli_read_only', 'public.pastes', 'password_salt', 'SELECT') AS can
    `);
    for (const row of colChecks.rows) {
      expect(row.can).toBe(false);
    }

    // 4. Sync tables readable
    const canSelectTombstones = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'SELECT') AS can"
    )).rows[0].can;
    expect(canSelectTombstones).toBe(true);

    const canSelectState = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.system_state', 'SELECT') AS can"
    )).rows[0].can;
    expect(canSelectState).toBe(true);

    // 5. Zero write privileges
    const writeChecks = await db.query<{ can_write: boolean }>(`
      SELECT (
        has_table_privilege('txtli_read_only', 'public.pastes', 'INSERT') OR
        has_table_privilege('txtli_read_only', 'public.pastes', 'UPDATE') OR
        has_table_privilege('txtli_read_only', 'public.pastes', 'DELETE') OR
        has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'INSERT') OR
        has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'UPDATE') OR
        has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'DELETE')
      ) AS can_write
    `);
    expect(writeChecks.rows[0].can_write).toBe(false);

    // 6. txtli_view_owner is NOLOGIN, NOINHERIT, non-superuser
    const voAttrs = (await db.query<{ rolcanlogin: boolean; rolinherit: boolean; rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolcanlogin, rolinherit, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'txtli_view_owner'"
    )).rows[0];
    expect(voAttrs.rolcanlogin).toBe(false);
    expect(voAttrs.rolinherit).toBe(false);
    expect(voAttrs.rolsuper).toBe(false);
    expect(voAttrs.rolbypassrls).toBe(false);

    // 7. PUBLIC has no grants on pastes_metadata_vw
    const publicGrants = await db.query(
      `SELECT 1 FROM pg_class c, aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a 
       WHERE c.relname = 'pastes_metadata_vw' AND c.relnamespace = 'public'::regnamespace AND a.grantee = 0`
    );
    expect(publicGrants.rows.length).toBe(0);
  });

  it('20. Valid PostgreSQL 17 / Supabase configuration: non-superuser administrator who owns database executes setup SQL cleanly without persistent GRANT OPTION', async () => {
    const db = await createBaselineDb();

    // In Supabase, postgres owns the database postgres, schema public is owned by pg_database_owner,
    // and postgres has CREATE on public without GRANT OPTION.
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      REVOKE ALL ON SCHEMA public FROM tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin; -- without GRANT OPTION
    `);

    // Verify tenant_admin does NOT have grant option initially
    const grantOptBefore = await db.query<{ is_grantable: boolean }>(`
      SELECT a.is_grantable 
      FROM pg_namespace n, aclexplode(n.nspacl) a 
      WHERE n.nspname = 'public' AND a.grantee = 'tenant_admin'::regrole AND a.privilege_type = 'CREATE';
    `);
    expect(grantOptBefore.rows[0].is_grantable).toBe(false);

    // Verify tenant_admin is recognized as eligible to SET ROLE pg_database_owner
    const isDbOwnerMember = (await db.query<{ is_member: boolean }>(
      "SELECT pg_has_role('tenant_admin', 'pg_database_owner', 'SET') AS is_member"
    )).rows[0].is_member;
    expect(isDbOwnerMember).toBe(true);

    // Execute as tenant_admin
    await db.exec('SET ROLE tenant_admin;');
    await db.exec(setupSql);
    await db.exec('RESET ROLE;');

    // 1. Verify view owner created with NOLOGIN, NOINHERIT
    const ownerRes = await db.query<{ rolname: string; rolcanlogin: boolean; rolinherit: boolean }>(
      "SELECT rolname, rolcanlogin, rolinherit FROM pg_roles WHERE rolname = 'txtli_view_owner'"
    );
    expect(ownerRes.rows.length).toBe(1);
    expect(ownerRes.rows[0].rolcanlogin).toBe(false);
    expect(ownerRes.rows[0].rolinherit).toBe(false);

    // 2. Verify view ownership
    const viewRes = await db.query<{ viewowner: string }>(
      `SELECT r.rolname AS viewowner 
       FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner 
       WHERE c.relname = 'pastes_metadata_vw' AND c.relnamespace = 'public'::regnamespace`
    );
    expect(viewRes.rows[0].viewowner).toBe('txtli_view_owner');

    // 3. Verify schema owner was NOT modified (remains pg_database_owner)
    const schemaOwnerAfter = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwnerAfter).toBe('pg_database_owner');

    // 4. Verify tenant_admin STILL has NO grant option (zero persistent privilege escalation)
    const grantOptAfter = await db.query<{ is_grantable: boolean }>(`
      SELECT a.is_grantable 
      FROM pg_namespace n, aclexplode(n.nspacl) a 
      WHERE n.nspname = 'public' AND a.grantee = 'tenant_admin'::regrole AND a.privilege_type = 'CREATE';
    `);
    expect(grantOptAfter.rows[0].is_grantable).toBe(false);

    // 5. Verify schema CREATE privilege was revoked from txtli_view_owner
    const createPrivRes = await db.query<{ has_create: boolean }>(
      "SELECT has_schema_privilege('txtli_view_owner', 'public', 'CREATE') AS has_create"
    );
    expect(createPrivRes.rows[0].has_create).toBe(false);

    // 6. Verify tenant_admin membership options on txtli_view_owner (engine ADMIN OPTION, SET FALSE, INHERIT FALSE)
    const memberRows = await db.query<{ admin_option: boolean; inherit_option: boolean; set_option: boolean }>(`
      SELECT admin_option, inherit_option, set_option 
      FROM pg_auth_members 
      WHERE roleid = 'txtli_view_owner'::regrole AND member = 'tenant_admin'::regrole;
    `);
    expect(memberRows.rows.length).toBe(1);
    expect(memberRows.rows[0].admin_option).toBe(true);
    expect(memberRows.rows[0].inherit_option).toBe(false);
    expect(memberRows.rows[0].set_option).toBe(false);

    // 7. Verify tenant_admin cannot assume or inherit txtli_view_owner
    const canSet = (await db.query<{ can_set: boolean }>(
      "SELECT pg_has_role('tenant_admin', 'txtli_view_owner', 'SET') AS can_set"
    )).rows[0].can_set;
    expect(canSet).toBe(false);

    const canInherit = (await db.query<{ can_inherit: boolean }>(
      "SELECT pg_has_role('tenant_admin', 'txtli_view_owner', 'USAGE') AS can_inherit"
    )).rows[0].can_inherit;
    expect(canInherit).toBe(false);
  });

  it('21. Demonstrates exact reversal of delegated GRANT OPTION without removing base CREATE privilege', async () => {
    const db = await createBaselineDb();

    // Administrator receives delegated GRANT OPTION from schema owner
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      SET ROLE pg_database_owner;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin WITH GRANT OPTION;
      RESET ROLE;
    `);

    // Verify grant option is active
    const optBefore = await db.query<{ is_grantable: boolean }>(`
      SELECT a.is_grantable 
      FROM pg_namespace n, aclexplode(n.nspacl) a 
      WHERE n.nspname = 'public' AND a.grantee = 'tenant_admin'::regrole AND a.privilege_type = 'CREATE';
    `);
    expect(optBefore.rows[0].is_grantable).toBe(true);

    // Reversal procedure: REVOKE GRANT OPTION FOR CREATE without CASCADE
    await db.exec(`
      SET ROLE pg_database_owner;
      REVOKE GRANT OPTION FOR CREATE ON SCHEMA public FROM tenant_admin;
      RESET ROLE;
    `);

    // Verify base CREATE privilege remains, but is_grantable is false
    const optAfter = await db.query<{ privilege_type: string; is_grantable: boolean }>(`
      SELECT a.privilege_type, a.is_grantable 
      FROM pg_namespace n, aclexplode(n.nspacl) a 
      WHERE n.nspname = 'public' AND a.grantee = 'tenant_admin'::regrole AND a.privilege_type = 'CREATE';
    `);
    expect(optAfter.rows.length).toBe(1);
    expect(optAfter.rows[0].privilege_type).toBe('CREATE');
    expect(optAfter.rows[0].is_grantable).toBe(false);
  });

  it('22. Fails closed when caller has membership in database-owner role but lacks SET ROLE capability (SET FALSE) and cleanly rolls back without persistent changes', async () => {
    const db = await createBaselineDb();

    // Database is owned by real_db_owner
    // tenant_admin is granted real_db_owner WITH SET FALSE, INHERIT FALSE
    await db.exec(`
      CREATE ROLE real_db_owner WITH LOGIN;
      ALTER DATABASE postgres OWNER TO real_db_owner;

      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      GRANT real_db_owner TO tenant_admin WITH SET FALSE, INHERIT FALSE;

      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;

      REVOKE ALL ON SCHEMA public FROM tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin; -- without GRANT OPTION
    `);

    // Verify tenant_admin has membership in pg_database_owner, but lacks SET capability
    const privCheck = (await db.query<{ is_member: boolean; can_set: boolean }>(`
      SELECT 
        pg_has_role('tenant_admin', 'pg_database_owner', 'MEMBER') AS is_member,
        pg_has_role('tenant_admin', 'pg_database_owner', 'SET') AS can_set;
    `)).rows[0];
    expect(privCheck.is_member).toBe(true);
    expect(privCheck.can_set).toBe(false);

    // Record baseline owners
    const schemaOwnerBefore = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwnerBefore).toBe('pg_database_owner');

    const tableOwnerBefore = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace"
    )).rows[0].rolname;
    expect(tableOwnerBefore).toBe('tenant_admin');

    await db.exec('SET ROLE tenant_admin;');

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Executing identity "tenant_admin" lacks authority to grant USAGE on schema public to verification roles.');
      expect(e.message).toContain('lacks SET ROLE eligibility on pg_database_owner');
    }
    expect(failed).toBe(true);

    // Rollback and reset role
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    // Verify zero persistent changes or artifacts
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);

    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);

    const policyExists = await db.query("SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select'");
    expect(policyExists.rows.length).toBe(0);

    // Verify schema and table ownership invariants remain strictly preserved
    const schemaOwnerAfter = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwnerAfter).toBe('pg_database_owner');

    const tableOwnerAfter = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace"
    )).rows[0].rolname;
    expect(tableOwnerAfter).toBe('tenant_admin');
  });

  it('23. Failure during ownership transfer: fails closed when caller is not a member of txtli_view_owner (cannot SET ROLE) and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Prepare modified SQL omitting the temporary GRANT txtli_view_owner TO caller
    const sqlWithoutMemberGrant = setupSql.replace(
      /EXECUTE format\('GRANT txtli_view_owner TO %I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE', (?:current_user|v_caller_role)\);/,
      "-- OMITTED GRANT txtli_view_owner TO caller"
    );

    let failed = false;
    try {
      await db.exec(sqlWithoutMemberGrant);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('must be able to SET ROLE "txtli_view_owner"');
    }
    expect(failed).toBe(true);

    // Rollback and reset role
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    // Verify zero persistent artifacts
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
    const policyExists = await db.query("SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select'");
    expect(policyExists.rows.length).toBe(0);
  });

  it('24. Failure during postconditions: fails closed if temporary txtli_view_owner membership is not revoked from caller and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Prepare modified SQL omitting the REVOKE txtli_view_owner FROM caller
    const sqlWithoutMemberRevoke = setupSql.replace(
      /EXECUTE format\('REVOKE txtli_view_owner FROM %I', current_user\);/,
      "-- OMITTED REVOKE txtli_view_owner FROM caller"
    );

    let failed = false;
    try {
      await db.exec(sqlWithoutMemberRevoke);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: Temporary membership of txtli_view_owner in "tenant_admin" was not cleaned up');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
  });

  it('25. Failure during postconditions: fails closed if temporary schema CREATE privilege is not revoked from txtli_view_owner and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Prepare modified SQL omitting REVOKE CREATE ON SCHEMA public FROM txtli_view_owner
    const sqlWithoutSchemaRevoke = setupSql
      .replace(
        "EXECUTE 'REVOKE CREATE ON SCHEMA public FROM txtli_view_owner';",
        "-- OMITTED REVOKE CREATE ON SCHEMA public FROM txtli_view_owner;"
      )
      .replace(
        "EXECUTE 'REVOKE CREATE ON SCHEMA public FROM txtli_view_owner';",
        "-- OMITTED REVOKE CREATE ON SCHEMA public FROM txtli_view_owner;"
      );

    let failed = false;
    try {
      await db.exec(sqlWithoutSchemaRevoke);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: txtli_view_owner still possesses schema CREATE privileges');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
  });

  it('26. Failure during temporary membership grant: fails closed when caller has CREATEROLE but lacks ADMIN OPTION on txtli_view_owner and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Create a helper SECURITY DEFINER function to simulate a scenario where
    // tenant_admin created txtli_view_owner but had ADMIN OPTION stripped/lacked
    await db.exec(`
      CREATE FUNCTION _test_strip_admin(rol text, target text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        EXECUTE format('REVOKE ADMIN OPTION FOR %I FROM %I;', target, rol);
      END;
      $$;

      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Inject call to strip ADMIN OPTION immediately after role creation
    const injectedSql = setupSql.replace(
      'CREATE ROLE txtli_view_owner WITH NOLOGIN NOINHERIT;',
      "CREATE ROLE txtli_view_owner WITH NOLOGIN NOINHERIT; SELECT _test_strip_admin('tenant_admin', 'txtli_view_owner');"
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Executing identity "tenant_admin" lacks ADMIN OPTION on txtli_view_owner required to grant temporary membership');
    }
    expect(failed).toBe(true);

    // Rollback and reset role
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    // Verify zero persistent artifacts
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
    const policyExists = await db.query("SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select'");
    expect(policyExists.rows.length).toBe(0);
  });

  it('27. Static analysis: setup SQL uses valid pg_auth_members catalog validation and zero unsupported pg_has_role privilege types', () => {
    // 1. Verify absence of invalid privilege argument
    expect(setupSql).not.toContain('MEMBER WITH ADMIN OPTION');

    // 2. Extract all calls to pg_has_role in setupSql
    const pgHasRoleCalls = setupSql.match(/pg_has_role\s*\([^)]+\)/g) || [];
    expect(pgHasRoleCalls.length).toBeGreaterThan(0);

    // 3. Verify each call with 3 arguments uses strictly supported privilege types ('MEMBER', 'USAGE', 'SET')
    for (const call of pgHasRoleCalls) {
      const match = call.match(/pg_has_role\s*\(\s*([^,]+)\s*,\s*([^,]+)\s*,\s*'([^']+)'\s*\)/);
      if (match) {
        const privType = match[3].toUpperCase();
        expect(['SET', 'USAGE', 'MEMBER']).toContain(privType);
      }
    }

    // 4. Verify catalog-based validation on pg_auth_members joining pg_roles is present
    expect(setupSql).toContain("r_target.rolname = 'txtli_view_owner'");
    expect(setupSql).toContain("r_member.rolname = current_user");
    expect(setupSql).toContain("m.admin_option = true");
  });

  it('28. Failure during postconditions: fails closed when creator membership record lacks admin_option=true and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Helper functions to tamper with pg_auth_members before postconditions
    await db.exec(`
      CREATE FUNCTION _test_strip_creator_admin(rol text, target text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        EXECUTE format('REVOKE ADMIN OPTION FOR %I FROM %I;', target, rol);
      END;
      $$;

      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Tamper with creator membership by stripping admin_option right before postconditions run
    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      "SELECT _test_strip_creator_admin('tenant_admin', 'txtli_view_owner'); -- 3. Enforce Post-Creation Assertions"
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: Engine-managed creator membership for "tenant_admin" lacks admin_option=true');
    }
    expect(failed).toBe(true);

    // Rollback and reset role
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    // Verify zero persistent artifacts and preserved invariants
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
    const policyExists = await db.query("SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select'");
    expect(policyExists.rows.length).toBe(0);

    const schemaOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwner).toBe('pg_database_owner');

    const tableOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace"
    )).rows[0].rolname;
    expect(tableOwner).toBe('tenant_admin');
  });

  it('29. Failure during postconditions: fails closed when an unauthorized role is granted membership on txtli_view_owner and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      CREATE ROLE rogue_member WITH NOLOGIN;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Inject unauthorized membership grant right after ownership transfer and before postconditions
    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      "GRANT txtli_view_owner TO rogue_member; -- 3. Enforce Post-Creation Assertions"
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toMatch(/Post-Check Failed: txtli_view_owner has unauthorized (?:direct members|UPSTREAM assumers)/);
    }
    expect(failed).toBe(true);

    // Rollback and reset role
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    // Verify zero persistent artifacts
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
    const policyExists = await db.query("SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select'");
    expect(policyExists.rows.length).toBe(0);

    const schemaOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwner).toBe('pg_database_owner');

    const tableOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace"
    )).rows[0].rolname;
    expect(tableOwner).toBe('tenant_admin');
  });

  it('30. Full transaction lifecycle: creator ADMIN OPTION authorizes guarded membership, SET TRUE is cleaned up, and postconditions accept verified creator state', async () => {
    const db = await createBaselineDb();

    // Setup tenant_admin as database owner (Path A)
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Execute setup SQL
    await db.exec(setupSql);
    await db.exec('RESET ROLE;');

    // 1. Verify creator membership in pg_auth_members: exactly 1 record
    const memberRows = await db.query<{ admin_option: boolean; inherit_option: boolean; set_option: boolean }>(`
      SELECT admin_option, inherit_option, set_option 
      FROM pg_auth_members 
      WHERE roleid = 'txtli_view_owner'::regrole AND member = 'tenant_admin'::regrole;
    `);
    expect(memberRows.rows.length).toBe(1);
    expect(memberRows.rows[0].admin_option).toBe(true);
    expect(memberRows.rows[0].inherit_option).toBe(false);
    expect(memberRows.rows[0].set_option).toBe(false);

    // 2. Verify tenant_admin cannot SET ROLE or inherit privileges from txtli_view_owner
    const canSet = (await db.query<{ can_set: boolean }>(
      "SELECT pg_has_role('tenant_admin', 'txtli_view_owner', 'SET') AS can_set"
    )).rows[0].can_set;
    expect(canSet).toBe(false);

    const canInherit = (await db.query<{ can_inherit: boolean }>(
      "SELECT pg_has_role('tenant_admin', 'txtli_view_owner', 'USAGE') AS can_inherit"
    )).rows[0].can_inherit;
    expect(canInherit).toBe(false);

    // 3. Verify txtli_read_only has zero membership in txtli_view_owner or tenant_admin
    const roInOwner = (await db.query<{ is_member: boolean }>(
      "SELECT pg_has_role('txtli_read_only', 'txtli_view_owner', 'MEMBER') AS is_member"
    )).rows[0].is_member;
    expect(roInOwner).toBe(false);

    // 4. Verify txtli_view_owner has zero schema CREATE privilege
    const ownerHasCreate = (await db.query<{ has_create: boolean }>(
      "SELECT has_schema_privilege('txtli_view_owner', 'public', 'CREATE') AS has_create"
    )).rows[0].has_create;
    expect(ownerHasCreate).toBe(false);

    // 5. Verify view ownership is transferred to txtli_view_owner
    const viewOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes_metadata_vw'"
    )).rows[0].rolname;
    expect(viewOwner).toBe('txtli_view_owner');
  });

  it('31. Precondition failure: fails closed when txtli_read_only has rolcanlogin = false (NOLOGIN) and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Modify txtli_read_only to NOLOGIN
    await db.exec('ALTER ROLE txtli_read_only WITH NOLOGIN;');

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only has rolcanlogin=false. It must be LOGIN.');
    }
    expect(failed).toBe(true);

    // Rollback and reset
    await db.exec('ROLLBACK;');

    // Verify zero persistent artifacts
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
    const policyExists = await db.query("SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select'");
    expect(policyExists.rows.length).toBe(0);

    const schemaOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwner).toBe('pg_database_owner');
  });

  it('32. Precondition failure: fails closed when caller lacks table ownership on public.pastes and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Setup tenant_admin as database owner with SELECT on pastes, but pastes is owned by supabase_admin
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO supabase_admin;
      GRANT SELECT ON public.pastes TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Executing identity "tenant_admin" lacks ownership authority on table public.pastes required to manage policies, grants, and revocations. Table owner is "supabase_admin".');
    }
    expect(failed).toBe(true);

    // Rollback and reset
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    // Verify zero persistent artifacts
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
    const policyExists = await db.query("SELECT 1 FROM pg_policy WHERE polname = 'txtli_view_owner_select'");
    expect(policyExists.rows.length).toBe(0);

    const tableOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes' AND c.relnamespace = 'public'::regnamespace"
    )).rows[0].rolname;
    expect(tableOwner).toBe('supabase_admin');
  });

  it('33. Precondition failure: fails closed when caller lacks authority to grant SELECT on sync_tombstones or system_state and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Setup tenant_admin as database owner, but sync_tombstones is owned by supabase_admin without grant option
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO supabase_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Executing identity "tenant_admin" lacks authority to grant SELECT on public.sync_tombstones to txtli_read_only. Table owner is "supabase_admin".');
    }
    expect(failed).toBe(true);

    // Rollback and reset
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    // Verify zero persistent artifacts
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
  });

  it('34. Precondition failure: fails closed when caller is a non-superuser database owner who lacks authority over schema public and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Setup tenant_admin as database owner with base CREATE on public, but schema public is owned by supabase_admin (and tenant_admin cannot assume supabase_admin or grant)
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      ALTER SCHEMA public OWNER TO supabase_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Executing identity "tenant_admin" lacks authority to grant USAGE on schema public to verification roles. Schema public is owned by role "supabase_admin"');
    }
    expect(failed).toBe(true);

    // Rollback and reset
    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    // Verify zero persistent artifacts
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);

    const schemaOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public'"
    )).rows[0].rolname;
    expect(schemaOwner).toBe('supabase_admin');
  });

  it('35. Supported Path A execution: verifies schema operations execute under valid authority context, table authority is validated, and transaction commits cleanly', async () => {
    const db = await createBaselineDb();

    // Path A baseline: tenant_admin owns database, public schema owned by pg_database_owner, tenant_admin owns application tables
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Execute setup SQL
    await db.exec(setupSql);
    await db.exec('RESET ROLE;');

    // 1. Verify txtli_read_only has USAGE on schema public (granted under pg_database_owner authority)
    const hasUsage = (await db.query<{ has_usage: boolean }>(
      "SELECT has_schema_privilege('txtli_read_only', 'public', 'USAGE') AS has_usage"
    )).rows[0].has_usage;
    expect(hasUsage).toBe(true);

    // 2. Verify txtli_read_only has SELECT on pastes_metadata_vw
    const hasViewSelect = (await db.query<{ has_select: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'SELECT') AS has_select"
    )).rows[0].has_select;
    expect(hasViewSelect).toBe(true);

    // 3. Verify txtli_read_only has NO access to public.pastes
    const hasPastesSelect = (await db.query<{ has_select: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes', 'SELECT') AS has_select"
    )).rows[0].has_select;
    expect(hasPastesSelect).toBe(false);

    // 4. Verify txtli_view_owner owns pastes_metadata_vw and has NO schema CREATE
    const viewOwner = (await db.query<{ rolname: string }>(
      "SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relname = 'pastes_metadata_vw'"
    )).rows[0].rolname;
    expect(viewOwner).toBe('txtli_view_owner');

    const ownerHasCreate = (await db.query<{ has_create: boolean }>(
      "SELECT has_schema_privilege('txtli_view_owner', 'public', 'CREATE') AS has_create"
    )).rows[0].has_create;
    expect(ownerHasCreate).toBe(false);
  });

  it('36. Precondition failure: fails closed when PUBLIC holds grants on public.pastes and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Grant SELECT on public.pastes to PUBLIC
    await db.exec('GRANT SELECT ON public.pastes TO PUBLIC;');

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: PUBLIC pseudo-role holds grants on table public.pastes in relacl');
      expect(e.message).toContain('Required remediation: REVOKE ALL ON public.pastes FROM PUBLIC;');
    }
    expect(failed).toBe(true);

    // Rollback and reset
    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
  });

  it('37. Precondition failure: fails closed when caller holds CREATE grant option but lacks USAGE grant option on schema public and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Setup: schema public owned by supabase_admin, tenant_admin given CREATE WITH GRANT OPTION but NO USAGE grant option
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      ALTER SCHEMA public OWNER TO supabase_admin;
      GRANT CREATE ON SCHEMA public TO tenant_admin WITH GRANT OPTION;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Executing identity "tenant_admin" lacks authority to grant USAGE on schema public to verification roles. Schema public is owned by role "supabase_admin"');
      expect(e.message).toContain('Minimum required administrator action: GRANT USAGE ON SCHEMA public TO tenant_admin WITH GRANT OPTION;');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('38. Precondition failure: fails closed when caller holds USAGE grant option but lacks CREATE grant option on schema public and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Setup: schema public owned by supabase_admin, tenant_admin given USAGE WITH GRANT OPTION and base CREATE (no grant option on CREATE)
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      ALTER SCHEMA public OWNER TO supabase_admin;
      GRANT USAGE ON SCHEMA public TO tenant_admin WITH GRANT OPTION;
      GRANT CREATE ON SCHEMA public TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Executing identity "tenant_admin" lacks authority to grant temporary CREATE on schema public to txtli_view_owner. Schema public is owned by role "supabase_admin"');
      expect(e.message).toContain('Minimum required administrator action: GRANT CREATE ON SCHEMA public TO tenant_admin WITH GRANT OPTION;');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('39. Precondition failure: fails closed when txtli_read_only holds pre-existing direct grants on an unrelated table and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Create an unrelated table and grant SELECT to txtli_read_only
    await db.exec(`
      CREATE TABLE public.unrelated_credentials (id int, secret text);
      GRANT SELECT ON public.unrelated_credentials TO txtli_read_only;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only already holds direct grants on unrelated table "public.unrelated_credentials". Verifier role access must be strictly confined to verification objects.');
      expect(e.message).toContain('Required remediation: REVOKE ALL ON public.unrelated_credentials FROM txtli_read_only;');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
  });

  it('40. Comprehensive effective privilege audit: verifies zero sensitive-column access, complete relation confinement, sequence denial, and role restoration', async () => {
    const db = await createBaselineDb();

    // Setup Path A environment
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      CREATE SEQUENCE public.pastes_id_seq;
      ALTER SEQUENCE public.pastes_id_seq OWNER TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Execute setup SQL
    await db.exec(setupSql);
    await db.exec('RESET ROLE;');

    // 1. Verify txtli_read_only CAN SELECT metadata view and sync tables
    const viewSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'SELECT') AS can"
    )).rows[0].can;
    expect(viewSelect).toBe(true);

    const tombSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'SELECT') AS can"
    )).rows[0].can;
    expect(tombSelect).toBe(true);

    const stateSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.system_state', 'SELECT') AS can"
    )).rows[0].can;
    expect(stateSelect).toBe(true);

    // 2. Verify txtli_read_only CANNOT SELECT pastes directly
    const pastesSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes', 'SELECT') AS can"
    )).rows[0].can;
    expect(pastesSelect).toBe(false);

    // 3. Verify txtli_read_only CANNOT SELECT sensitive columns (content, password_hash, password_salt)
    const contentSelect = (await db.query<{ can: boolean }>(
      "SELECT has_column_privilege('txtli_read_only', 'public.pastes', 'content', 'SELECT') AS can"
    )).rows[0].can;
    expect(contentSelect).toBe(false);

    const hashSelect = (await db.query<{ can: boolean }>(
      "SELECT has_column_privilege('txtli_read_only', 'public.pastes', 'password_hash', 'SELECT') AS can"
    )).rows[0].can;
    expect(hashSelect).toBe(false);

    const saltSelect = (await db.query<{ can: boolean }>(
      "SELECT has_column_privilege('txtli_read_only', 'public.pastes', 'password_salt', 'SELECT') AS can"
    )).rows[0].can;
    expect(saltSelect).toBe(false);

    // 4. Verify txtli_read_only has ZERO write privileges on any table
    const pastesInsert = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes', 'INSERT') AS can"
    )).rows[0].can;
    expect(pastesInsert).toBe(false);

    const viewInsert = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'INSERT') AS can"
    )).rows[0].can;
    expect(viewInsert).toBe(false);

    // 5. Verify txtli_read_only has ZERO privileges on sequences
    const seqUsage = (await db.query<{ can: boolean }>(
      "SELECT has_sequence_privilege('txtli_read_only', 'public.pastes_id_seq', 'USAGE') AS can"
    )).rows[0].can;
    expect(seqUsage).toBe(false);

    // 6. Verify database and schema privileges
    const dbConnect = (await db.query<{ can: boolean }>(
      "SELECT has_database_privilege('txtli_read_only', 'postgres', 'CONNECT') AS can"
    )).rows[0].can;
    expect(dbConnect).toBe(true);

    const dbCreate = (await db.query<{ can: boolean }>(
      "SELECT has_database_privilege('txtli_read_only', 'postgres', 'CREATE') AS can"
    )).rows[0].can;
    expect(dbCreate).toBe(false);

    const schemaUsage = (await db.query<{ can: boolean }>(
      "SELECT has_schema_privilege('txtli_read_only', 'public', 'USAGE') AS can"
    )).rows[0].can;
    expect(schemaUsage).toBe(true);

    const schemaCreate = (await db.query<{ can: boolean }>(
      "SELECT has_schema_privilege('txtli_read_only', 'public', 'CREATE') AS can"
    )).rows[0].can;
    expect(schemaCreate).toBe(false);

    // 7. Verify txtli_view_owner cannot login and has no schema CREATE
    const ownerCreate = (await db.query<{ can: boolean }>(
      "SELECT has_schema_privilege('txtli_view_owner', 'public', 'CREATE') AS can"
    )).rows[0].can;
    expect(ownerCreate).toBe(false);

    const ownerLogin = (await db.query<{ rolcanlogin: boolean }>(
      "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'txtli_view_owner'"
    )).rows[0].rolcanlogin;
    expect(ownerLogin).toBe(false);
  });

  it('41. Precondition failure: fails closed when txtli_read_only holds effective USAGE on an external non-system schema and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Create external schema and grant USAGE to txtli_read_only
    await db.exec(`
      CREATE SCHEMA private;
      GRANT USAGE ON SCHEMA private TO txtli_read_only;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only has unexpected effective USAGE privilege on non-system schema "private".');
      expect(e.message).toContain('Required remediation: REVOKE USAGE ON SCHEMA private FROM txtli_read_only (and/or PUBLIC if inherited);');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
    const viewExists = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewExists.rows.length).toBe(0);
  });

  it('42. The extensions.pg_stat_statements_info case: PUBLIC holds SELECT on an external relation, verifier lacks schema USAGE -> setup SQL executes and commits without false positive', async () => {
    const db = await createBaselineDb();

    // Recreate the exact Supabase production state:
    // Schema "extensions" exists, containing "pg_stat_statements_info", with SELECT granted to PUBLIC.
    // txtli_read_only does NOT have USAGE on extensions.
    await db.exec(`
      CREATE SCHEMA extensions;
      CREATE TABLE extensions.pg_stat_statements_info (dealloc bigint, stats_reset timestamptz);
      GRANT SELECT ON extensions.pg_stat_statements_info TO PUBLIC;
    `);

    // Setup SQL must execute and commit cleanly without false-positive failure
    await db.exec(setupSql);

    // 1. Verify txtli_read_only lacks USAGE on extensions
    const extUsage = (await db.query<{ can: boolean }>(
      "SELECT has_schema_privilege('txtli_read_only', 'extensions', 'USAGE') AS can"
    )).rows[0].can;
    expect(extUsage).toBe(false);

    // 2. Verify PUBLIC still holds SELECT on extensions.pg_stat_statements_info (Supabase monitoring preserved)
    const publicPriv = (await db.query<{ has_priv: boolean }>(
      `SELECT EXISTS (
        SELECT 1 
        FROM pg_class c, aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a 
        WHERE c.relname = 'pg_stat_statements_info' 
          AND c.relnamespace = 'extensions'::regnamespace 
          AND a.grantee = 0
          AND a.privilege_type = 'SELECT'
      ) AS has_priv`
    )).rows[0].has_priv;
    expect(publicPriv).toBe(true);

    // 3. Verify that querying the external table AS txtli_read_only is correctly denied by PostgreSQL due to missing schema USAGE
    let queryFailed = false;
    try {
      await db.exec(`
        SET ROLE txtli_read_only;
        SELECT * FROM extensions.pg_stat_statements_info;
      `);
    } catch (e: any) {
      queryFailed = true;
      expect(e.message).toContain('permission denied for schema extensions');
    } finally {
      await db.exec('RESET ROLE;');
    }
    expect(queryFailed).toBe(true);

    // 4. Verify verifier can still access metadata view in public
    const viewSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'SELECT') AS can"
    )).rows[0].can;
    expect(viewSelect).toBe(true);
  });

  it('43. Precondition failure: fails closed when txtli_read_only holds direct grants on a sequence in an external non-system schema and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Create external schema and sequence, and grant USAGE to txtli_read_only
    await db.exec(`
      CREATE SCHEMA private;
      CREATE SEQUENCE private.secret_seq;
      GRANT USAGE ON SEQUENCE private.secret_seq TO txtli_read_only;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only holds direct grants on sequence "private.secret_seq" in an external schema.');
      expect(e.message).toContain('Required remediation: REVOKE ALL ON SEQUENCE private.secret_seq FROM txtli_read_only;');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('44. Precondition failure: fails closed when txtli_read_only holds effective CREATE privilege on schema public and cleanly rolls back', async () => {
    const db = await createBaselineDb();

    // Grant CREATE on schema public to txtli_read_only
    await db.exec('GRANT CREATE ON SCHEMA public TO txtli_read_only;');

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only holds CREATE privilege on schema "public".');
      expect(e.message).toContain('Required remediation: REVOKE CREATE ON SCHEMA public FROM txtli_read_only;');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('45. Comprehensive multi-schema Path A execution: verifies cross-schema isolation, non-system schema audit, relation confinement, and clean transaction commit', async () => {
    const db = await createBaselineDb();

    // Setup Path A environment with multiple non-system schemas and isolated tables
    await db.exec(`
      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      CREATE SEQUENCE public.pastes_id_seq;
      ALTER SEQUENCE public.pastes_id_seq OWNER TO tenant_admin;

      -- External non-system schemas and tables (owned by other roles, ungranted to verifier)
      CREATE SCHEMA private;
      CREATE TABLE private.vault (id text, secret text);
      CREATE SEQUENCE private.vault_seq;

      CREATE SCHEMA analytics;
      CREATE TABLE analytics.events (id text, payload text);

      SET ROLE tenant_admin;
    `);

    // Execute setup SQL
    await db.exec(setupSql);
    await db.exec('RESET ROLE;');

    // 1. Verify txtli_read_only CAN access the 3 verification objects in public
    const viewSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes_metadata_vw', 'SELECT') AS can"
    )).rows[0].can;
    expect(viewSelect).toBe(true);

    const tombSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.sync_tombstones', 'SELECT') AS can"
    )).rows[0].can;
    expect(tombSelect).toBe(true);

    const stateSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.system_state', 'SELECT') AS can"
    )).rows[0].can;
    expect(stateSelect).toBe(true);

    // 2. Verify txtli_read_only CANNOT access public.pastes
    const pastesSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'public.pastes', 'SELECT') AS can"
    )).rows[0].can;
    expect(pastesSelect).toBe(false);

    // 3. Verify txtli_read_only CANNOT access external non-system schemas or their tables
    const privateUsage = (await db.query<{ can: boolean }>(
      "SELECT has_schema_privilege('txtli_read_only', 'private', 'USAGE') AS can"
    )).rows[0].can;
    expect(privateUsage).toBe(false);

    const analyticsUsage = (await db.query<{ can: boolean }>(
      "SELECT has_schema_privilege('txtli_read_only', 'analytics', 'USAGE') AS can"
    )).rows[0].can;
    expect(analyticsUsage).toBe(false);

    const vaultSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'private.vault', 'SELECT') AS can"
    )).rows[0].can;
    expect(vaultSelect).toBe(false);

    const eventsSelect = (await db.query<{ can: boolean }>(
      "SELECT has_table_privilege('txtli_read_only', 'analytics.events', 'SELECT') AS can"
    )).rows[0].can;
    expect(eventsSelect).toBe(false);

    const vaultSeqUsage = (await db.query<{ can: boolean }>(
      "SELECT has_sequence_privilege('txtli_read_only', 'private.vault_seq', 'USAGE') AS can"
    )).rows[0].can;
    expect(vaultSeqUsage).toBe(false);

    // 4. Verify txtli_view_owner has zero CREATE privilege on ANY non-system schema
    const ownerPublicCreate = (await db.query<{ can: boolean }>(
      "SELECT has_schema_privilege('txtli_view_owner', 'public', 'CREATE') AS can"
    )).rows[0].can;
    expect(ownerPublicCreate).toBe(false);

    const ownerPrivateCreate = (await db.query<{ can: boolean }>(
      "SELECT has_schema_privilege('txtli_view_owner', 'private', 'CREATE') AS can"
    )).rows[0].can;
    expect(ownerPrivateCreate).toBe(false);

    const ownerAnalyticsCreate = (await db.query<{ can: boolean }>(
      "SELECT has_schema_privilege('txtli_view_owner', 'analytics', 'CREATE') AS can"
    )).rows[0].can;
    expect(ownerAnalyticsCreate).toBe(false);
  });

  it('46. Precondition failure: fails closed when external schema with PUBLIC SELECT is reachable via schema USAGE granted to verifier', async () => {
    const db = await createBaselineDb();

    // Create external schema with PUBLIC SELECT on a table, AND grant USAGE to txtli_read_only
    await db.exec(`
      CREATE SCHEMA extensions;
      CREATE TABLE extensions.pg_stat_statements_info (dealloc bigint, stats_reset timestamptz);
      GRANT SELECT ON extensions.pg_stat_statements_info TO PUBLIC;
      GRANT USAGE ON SCHEMA extensions TO txtli_read_only;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only has unexpected effective USAGE privilege on non-system schema "extensions".');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('47. Precondition failure: fails closed when txtli_read_only holds direct grant on an external relation even without schema USAGE', async () => {
    const db = await createBaselineDb();

    // Create external schema and grant SELECT directly to txtli_read_only (without granting USAGE)
    await db.exec(`
      CREATE SCHEMA extensions;
      CREATE TABLE extensions.custom_table (id text);
      GRANT SELECT ON extensions.custom_table TO txtli_read_only;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only already holds direct grants on relation "extensions.custom_table" in an external schema.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('48. Rerun / Idempotency prevention: fails closed when setup SQL is re-executed on an already-configured database', async () => {
    const db = await createBaselineDb();

    // First execution succeeds
    await db.exec(setupSql);

    // Second execution must fail closed (Precondition 1d policy collision or 1f role collision)
    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Existing policies on public.pastes already target the verifier roles.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    // Verify existing configuration was not corrupted by the failed rerun
    const viewRes = await db.query("SELECT 1 FROM pg_class WHERE relname = 'pastes_metadata_vw'");
    expect(viewRes.rows.length).toBe(1);
    const roleRes = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleRes.rows.length).toBe(1);
  });

  it('49. Precondition failure: fails closed when public.pastes has an existing RLS policy targeting PUBLIC (polroles contains 0)', async () => {
    const db = await createBaselineDb();

    // Create an RLS policy targeting PUBLIC on public.pastes
    await db.exec(`
      CREATE POLICY pastes_public_read ON public.pastes FOR SELECT TO PUBLIC USING (true);
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Table public.pastes has existing RLS policy targeting PUBLIC');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('50. Precondition failure: fails closed when txtli_read_only holds direct column-level grant on an external relation', async () => {
    const db = await createBaselineDb();

    // Create external schema and grant column-level SELECT directly to txtli_read_only
    await db.exec(`
      CREATE SCHEMA reporting;
      CREATE TABLE reporting.audit_events (id text, event_type text);
      GRANT SELECT (event_type) ON reporting.audit_events TO txtli_read_only;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only already holds direct column-level grants on "reporting.audit_events (event_type)" in an external schema.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('51. Precondition failure: fails closed when txtli_read_only holds unapproved TRIGGER privilege on a public verification table', async () => {
    const db = await createBaselineDb();

    // Grant unapproved TRIGGER privilege on public.sync_tombstones to txtli_read_only
    await db.exec(`
      GRANT TRIGGER ON public.sync_tombstones TO txtli_read_only;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only already holds unapproved write or administrative privileges on public.sync_tombstones.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('52. Precondition failure: fails closed when PostgreSQL version is lower than 17 (server_version_num < 170000)', async () => {
    const db = await createBaselineDb();

    // Simulate PostgreSQL 16 environment by replacing the version check expression
    const legacyVersionSql = setupSql.replace(
      "current_setting('server_version_num')::int < 170000",
      "160000 < 170000"
    );

    let failed = false;
    try {
      await db.exec(legacyVersionSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: PostgreSQL version must be 17 or higher (server_version_num >= 170000).');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('53. Precondition failure: fails closed when platform administrator has unauthorized upstream assumers via SET TRUE', async () => {
    const db = await createBaselineDb();

    // Create an unauthorized rogue role and grant it postgres membership with SET TRUE
    await db.exec(`
      CREATE ROLE rogue_operator WITH LOGIN;
      GRANT postgres TO rogue_operator WITH SET TRUE;
    `);

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: platform administrator roles (postgres, supabase_admin) have unauthorized upstream assumers outside (postgres, supabase_admin).');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('54. Postcondition failure: fails closed when creator membership record on txtli_view_owner has unauthorized grantor', async () => {
    const db = await createBaselineDb();

    // Create a SECURITY DEFINER helper as superuser to simulate unauthorized grantor mutation
    await db.exec(`
      CREATE ROLE rogue_grantor WITH NOLOGIN;
      CREATE FUNCTION _test_set_unauthorized_grantor(target text, rogue text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        UPDATE pg_auth_members
        SET grantor = (SELECT oid FROM pg_roles WHERE rolname = rogue)
        WHERE roleid = (SELECT oid FROM pg_roles WHERE rolname = target);
      END;
      $$;

      CREATE ROLE tenant_admin WITH LOGIN CREATEROLE;
      ALTER DATABASE postgres OWNER TO tenant_admin;
      ALTER TABLE public.pastes OWNER TO tenant_admin;
      ALTER TABLE public.sync_tombstones OWNER TO tenant_admin;
      ALTER TABLE public.system_state OWNER TO tenant_admin;
      GRANT USAGE, CREATE ON SCHEMA public TO tenant_admin;
      SET ROLE tenant_admin;
    `);

    // Inject unauthorized grantor update in pg_auth_members right before postconditions
    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `SELECT _test_set_unauthorized_grantor('txtli_view_owner', 'rogue_grantor');
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: Engine-managed creator membership record for "tenant_admin" on txtli_view_owner has unauthorized grantor.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    await db.exec('RESET ROLE;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('55. Postcondition failure: fails closed when an unapproved RLS policy targets PUBLIC on public.pastes', async () => {
    const db = await createBaselineDb();

    // Inject a rogue PUBLIC policy on public.pastes right before postconditions
    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `CREATE POLICY rogue_public_policy ON public.pastes FOR SELECT TO PUBLIC USING (true);
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: A policy on public.pastes targets PUBLIC (polroles contains 0 or empty). Verifier isolation violated.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('56. Postcondition failure: fails closed when txtli_read_only is granted TRIGGER or REFERENCES on metadata view', async () => {
    const db = await createBaselineDb();

    // Inject TRIGGER grant on metadata view right before postconditions
    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `GRANT TRIGGER ON public.pastes_metadata_vw TO txtli_read_only;
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: txtli_read_only has unexpected write or administrative privileges on pastes_metadata_vw.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');

    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('57. Precondition failure: fails closed when upstream role graph recursion reaches safety limit (depth >= 50)', async () => {
    const db = await createBaselineDb();

    const depthLimitSql = setupSql.replace(
      'SELECT 1 FROM upstream_graph WHERE depth >= 50',
      'SELECT 1'
    );

    let failed = false;
    try {
      await db.exec(depthLimitSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: Role membership recursion depth reached safety limit (50). Traversal aborted to prevent incomplete verification.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('58. Postcondition failure: fails closed when txtli_view_owner upstream graph reaches safety limit (depth >= 50)', async () => {
    const db = await createBaselineDb();

    const depthLimitSql = setupSql.replace(
      'SELECT 1 FROM upstream_view_owner_graph WHERE depth >= 50',
      'SELECT 1'
    );

    let failed = false;
    try {
      await db.exec(depthLimitSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: Role membership recursion depth for txtli_view_owner reached safety limit (50). Traversal aborted to prevent incomplete verification.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('59. Precondition failure: fails closed when txtli_read_only holds column-level INSERT, UPDATE, or REFERENCES in public', async () => {
    const db = await createBaselineDb();

    // Grant column-level UPDATE on public.system_state to txtli_read_only before setup
    await db.exec("GRANT UPDATE (status) ON public.system_state TO txtli_read_only;");

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only holds direct column-level write or foreign key grants');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('60. Postcondition failure: fails closed when txtli_read_only holds column-level write or foreign key grants in public', async () => {
    const db = await createBaselineDb();

    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `GRANT UPDATE (version) ON public.sync_tombstones TO txtli_read_only;
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: txtli_read_only holds direct column-level write or foreign key grants on');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('61. Postcondition failure: fails closed when txtli_view_owner holds column-level write or foreign key grant on public.pastes', async () => {
    const db = await createBaselineDb();

    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `GRANT UPDATE (version) ON public.pastes TO txtli_view_owner;
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: txtli_view_owner has unexpected write or foreign key privilege on "public.pastes.version".');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('62. Precondition failure: fails closed when txtli_read_only holds MAINTAIN privilege on public.pastes', async () => {
    const db = await createBaselineDb();

    // In PGlite (PostgreSQL 18.3), MAINTAIN is supported.
    await db.exec("GRANT MAINTAIN ON public.pastes TO txtli_read_only;");

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: txtli_read_only already holds MAINTAIN privilege on public.pastes.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('63. Postcondition failure: fails closed when txtli_read_only holds MAINTAIN on pastes_metadata_vw', async () => {
    const db = await createBaselineDb();

    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `GRANT MAINTAIN ON public.pastes_metadata_vw TO txtli_read_only;
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: txtli_read_only has unexpected MAINTAIN privilege on pastes_metadata_vw.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('64. Postcondition failure: fails closed when txtli_view_owner holds table-level SELECT on public.pastes', async () => {
    const db = await createBaselineDb();

    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `GRANT SELECT ON public.pastes TO txtli_view_owner;
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: txtli_view_owner has unexpected table-level SELECT on public.pastes. Must hold column-level SELECT only.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('65. Postcondition failure: fails closed when txtli_view_owner holds column-level SELECT on sensitive column content on public.pastes', async () => {
    const db = await createBaselineDb();

    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `GRANT SELECT (content) ON public.pastes TO txtli_view_owner;
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: txtli_view_owner has unexpected column-level SELECT access to "content" on public.pastes.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('66. Postcondition failure: fails closed when txtli_view_owner holds column-level SELECT on sensitive column password_salt on public.pastes', async () => {
    const db = await createBaselineDb();

    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `GRANT SELECT (password_salt) ON public.pastes TO txtli_view_owner;
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: txtli_view_owner has unexpected column-level SELECT access to "password_salt" on public.pastes.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('67. Postcondition failure: fails closed when txtli_view_owner lacks column-level SELECT on a required column', async () => {
    const db = await createBaselineDb();

    const injectedSql = setupSql.replace(
      '-- 3. Enforce Post-Creation Assertions',
      `REVOKE SELECT (id) ON public.pastes FROM txtli_view_owner;
       -- 3. Enforce Post-Creation Assertions`
    );

    let failed = false;
    try {
      await db.exec(injectedSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Post-Check Failed: txtli_view_owner lacks required column-level SELECT privileges on public.pastes');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });

  it('68. Precondition failure: fails closed when public.pastes is missing a required column', async () => {
    const db = await createBaselineDb();
    await db.exec('ALTER TABLE public.pastes DROP COLUMN password_hash CASCADE;');

    let failed = false;
    try {
      await db.exec(setupSql);
    } catch (e: any) {
      failed = true;
      expect(e.message).toContain('Precondition Failed: public.pastes is missing "password_hash" column.');
    }
    expect(failed).toBe(true);

    await db.exec('ROLLBACK;');
    const roleExists = await db.query("SELECT 1 FROM pg_roles WHERE rolname = 'txtli_view_owner'");
    expect(roleExists.rows.length).toBe(0);
  });
});



