# Read-Only Database Provisioning for Disaster Recovery Parity

## Overview
To safely execute the parity verification worker (`parity-verifier-proxy`), the system must strictly adhere to the Principle of Least Privilege. The current production PostgreSQL Hyperdrive binding implicitly carries table write privileges.

To eliminate this residual risk, the Cloudflare Tenant Administrator must provision a dedicated read-only role (`txtli_read_only`) inside the PostgreSQL cluster.

## 1. Database Privilege Architecture
The `verify-parity.ts` script strictly requires:
- `CONNECT` to the `postgres` database.
- `USAGE` on the `public` schema.
- `SELECT` on `pastes_metadata_vw`, `sync_tombstones`, and `system_state`.

It actively **DOES NOT** require:
- `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER`
- `CREATE` or schema modification rights.
- Ownership or Superuser rights.

## 2. Administrator Execution Script
The Cloudflare Tenant/DB Administrator must connect to the primary PostgreSQL cluster via a secure internal bastion (e.g. `psql -h <host> -U postgres -d postgres`) or use the Supabase Dashboard SQL Editor, and execute the following commands. 

**WARNING:** Do not paste the generated password in chat or commit it to source control. Generate it securely (e.g., `openssl rand -hex 24`).

**CRITICAL WARNING - METADATA EXPOSURE ACCEPTANCE:**
Because this view will be owned by the Supabase `postgres` superuser, it will act as a SECURITY DEFINER and inherently bypass all Row-Level Security (RLS) on `public.pastes`. This means the view will expose the metadata (`id`, `version`, `views_remaining`, `expires_at`, `has_password`) for **ALL rows** in the database to `txtli_read_only`. You must explicitly accept this global metadata exposure before proceeding. Note: `content`, `password_hash`, and `password_salt` will **never** be exposed.

**CRITICAL:** If `pastes_metadata_vw` already exists, **STOP**. Do not proceed. Do not automatically overwrite it.

```sql
-- 1. Create the dedicated login role with NOINHERIT to prevent accidental privilege escalation
-- Use a secure environment variable or vault for the password.
CREATE ROLE txtli_read_only WITH LOGIN NOINHERIT PASSWORD 'REPLACE_WITH_SECURE_PASSWORD';

-- 2. Revoke any default database permissions
REVOKE ALL ON DATABASE postgres FROM txtli_read_only;
REVOKE ALL ON SCHEMA public FROM txtli_read_only;

-- 3. Grant connection and schema traversal
GRANT CONNECT ON DATABASE postgres TO txtli_read_only;
GRANT USAGE ON SCHEMA public TO txtli_read_only;

-- 4. Explicitly grant SELECT exclusively on non-sensitive tables
GRANT SELECT ON sync_tombstones TO txtli_read_only;
GRANT SELECT ON system_state TO txtli_read_only;

-- 5. Revoke direct access to the sensitive 'pastes' table AND explicitly revoke column privileges
REVOKE ALL ON public.pastes FROM txtli_read_only;
REVOKE SELECT (id, content, created_at, expires_at, password_hash, password_salt, max_views, views_remaining, version) ON public.pastes FROM txtli_read_only;

-- 6. Create the Metadata-Only Security Definer View
-- Use CREATE VIEW (not OR REPLACE) to ensure we do not blindly overwrite existing custom definitions.
CREATE VIEW public.pastes_metadata_vw AS
SELECT 
    id, 
    version, 
    views_remaining, 
    expires_at, 
    (password_hash IS NOT NULL) AS has_password
FROM public.pastes;

-- 7. Secure the View and Grant Access
REVOKE ALL ON public.pastes_metadata_vw FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.pastes_metadata_vw TO txtli_read_only;
```

## 3. Verify Effective Privileges (Catalog Inspection)
Execute these queries to mathematically prove the privileges:

```sql
-- 1. Verify View Ownership, Security Invoker, and Columns
SELECT c.relname as viewname, a.rolname as viewowner, c.reloptions, pg_get_viewdef(c.oid) as definition
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_authid a ON a.oid = c.relowner
WHERE n.nspname = 'public' AND c.relname = 'pastes_metadata_vw';

-- 2. Verify 'txtli_read_only' CANNOT query 'pastes' directly (Expected: false)
SELECT has_table_privilege('txtli_read_only', 'public.pastes', 'SELECT') AS can_select_pastes;

-- 3. Verify exact sensitive columns are blocked (Expected: false, false, false)
SELECT 
    has_column_privilege('txtli_read_only', 'public.pastes', 'content', 'SELECT') as can_read_content,
    has_column_privilege('txtli_read_only', 'public.pastes', 'password_hash', 'SELECT') as can_read_hash,
    has_column_privilege('txtli_read_only', 'public.pastes', 'password_salt', 'SELECT') as can_read_salt;

-- 4. Verify PUBLIC/anon/authenticated cannot query the view (Expected: false, false, false)
SELECT 
    has_table_privilege('PUBLIC', 'public.pastes_metadata_vw', 'SELECT') as public_can_select,
    has_table_privilege('anon', 'public.pastes_metadata_vw', 'SELECT') as anon_can_select,
    has_table_privilege('authenticated', 'public.pastes_metadata_vw', 'SELECT') as auth_can_select;
```

## 4. Local Empirical Verification
The administrator should empirically verify the runtime security boundary. Do not use `SET ROLE` inside the Superuser SQL editor as failures can leave the session downgraded.

**Security Constraints:**
- Never print or request database passwords in chat.
- Never log connection strings, paste contents, ciphertext, password hashes, or salts.
- Do not claim that the test passed unless you have physically executed it.

*(Windows PowerShell)*
```powershell
# Ensure you set this privately, outside of chat or logs.
# $env:PG_RO_URL="postgresql://txtli_read_only:<PASSWORD>@db.mrdbfqqwzvnbfyivmbmh.supabase.co:5432/postgres"
npx tsx scripts/dr/test-ro-visibility.ts
```

If executed correctly, the script will actively confirm it is blocked from selecting `content` and `password_hash`, while successfully outputting a row count for `pastes_metadata_vw`.

## 5. Rollback Procedure
If verification fails, execute the following safe rollback in the Supabase Dashboard SQL Editor:
```sql
DROP VIEW IF EXISTS public.pastes_metadata_vw;
-- Note: Do NOT execute a GRANT SELECT ON public.pastes TO txtli_read_only.
```

## 6. Securely Provisioning the `HYPERDRIVE_RO` Binding
**CRITICAL SECURITY REQUIREMENT:** Do not use `wrangler hyperdrive create --connection-string="..."` in the local terminal. Command-line flags are exposed to `process.argv` and can be captured by system monitoring daemons, shell histories, or crash dumps.

To provision the Hyperdrive configuration securely:
1. Log into the **Cloudflare Dashboard**.
2. Navigate to **Workers & Pages** -> **Hyperdrive**.
3. Click **Create Hyperdrive**.
4. Set the name to `txtli-production-ro`.
5. Enter the database details manually into the secure UI form (Host: `db.mrdbfqqwzvnbfyivmbmh.supabase.co`, User: `txtli_read_only`, Password: `<YOUR_SECURE_PASSWORD>`, Database: `postgres`, Port: `5432`).
6. Save the configuration and copy the resulting **Hyperdrive ID**.
7. Assign this ID to the `HYPERDRIVE_RO` binding in `wrangler-parity.toml`.

## 7. Security Validation Guarantees
If `HYPERDRIVE_RO` is missing or accidentally points to an invalid credential, the Temporary Parity Worker is hard-coded to **FAIL CLOSED** (`500 Missing Read-Only Hyperdrive Binding`). It natively refuses to fallback to the production `HYPERDRIVE` binding, ensuring that accidental write-credential bleed is structurally impossible.
