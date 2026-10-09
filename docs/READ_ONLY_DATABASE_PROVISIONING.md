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

-- 5. Revoke direct access to the sensitive 'pastes' table
REVOKE ALL ON pastes FROM txtli_read_only;

-- 6. Create the Metadata-Only Security Definer View
-- This view acts as a database-layer projection, converting password_hash into a boolean.
-- Because it is created by the superuser (Security Definer by default), it intrinsically
-- bypasses the RLS constraints on 'pastes' when queried, exposing the metadata to the DR worker
-- without exposing the underlying ciphertext payloads or requiring a dangerous BYPASSRLS grant.
CREATE OR REPLACE VIEW public.pastes_metadata_vw AS
SELECT 
    id, 
    version, 
    views_remaining, 
    expires_at, 
    (password_hash IS NOT NULL) AS has_password
FROM public.pastes;

-- 7. Secure the View and Grant Access
-- Supabase frequently assigns default privileges to public, anon, or authenticated.
-- We must explicitly revoke these to prevent exposing the view globally.
REVOKE ALL ON public.pastes_metadata_vw FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.pastes_metadata_vw TO txtli_read_only;
```

## 3. Verify Effective Privileges
The administrator should verify the effective privileges before handing off the credentials. Do not use `SET ROLE` inside the Superuser SQL editor as failures can leave the session downgraded.

Instead, execute the safe local validation script in your authorized terminal using the exact read-only credentials:

*(Windows PowerShell)*
```powershell
$env:PG_RO_URL="postgresql://txtli_read_only:<PASSWORD>@db.mrdbfqqwzvnbfyivmbmh.supabase.co:5432/postgres"
npx tsx scripts/dr/test-ro-visibility.ts
```

If the row counts return values greater than 0, the RLS policy is successfully engaged.

## 4. Securely Provisioning the `HYPERDRIVE_RO` Binding
**CRITICAL SECURITY REQUIREMENT:** Do not use `wrangler hyperdrive create --connection-string="..."` in the local terminal. Command-line flags are exposed to `process.argv` and can be captured by system monitoring daemons, shell histories, or crash dumps.

To provision the Hyperdrive configuration securely:
1. Log into the **Cloudflare Dashboard**.
2. Navigate to **Workers & Pages** -> **Hyperdrive**.
3. Click **Create Hyperdrive**.
4. Set the name to `txtli-production-ro`.
5. Enter the database details manually into the secure UI form (Host: `db.mrdbfqqwzvnbfyivmbmh.supabase.co`, User: `txtli_read_only`, Password: `<YOUR_SECURE_PASSWORD>`, Database: `postgres`, Port: `5432`).
6. Save the configuration and copy the resulting **Hyperdrive ID**.
7. Assign this ID to the `HYPERDRIVE_RO` binding in `wrangler-parity.toml`.

## 5. Security Validation Guarantees
If `HYPERDRIVE_RO` is missing or accidentally points to an invalid credential, the Temporary Parity Worker is hard-coded to **FAIL CLOSED** (`500 Missing Read-Only Hyperdrive Binding`). It natively refuses to fallback to the production `HYPERDRIVE` binding, ensuring that accidental write-credential bleed is structurally impossible.
