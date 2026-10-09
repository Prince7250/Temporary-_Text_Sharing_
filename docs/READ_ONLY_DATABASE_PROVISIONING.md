# Read-Only Database Provisioning for Disaster Recovery Parity

## Overview
To safely execute the parity verification worker (`parity-verifier-proxy`), the system must strictly adhere to the Principle of Least Privilege. The current production PostgreSQL Hyperdrive binding implicitly carries table write privileges.

To eliminate this residual risk, the Cloudflare Tenant Administrator must provision a dedicated read-only role (`txtli_read_only`) inside the PostgreSQL cluster.

## 1. Database Privilege Architecture
The `verify-parity.ts` script strictly requires:
- `CONNECT` to the `pastedrop` database.
- `USAGE` on the `public` schema.
- `SELECT` on `pastes`, `tombstones`, and `system_state`.

It actively **DOES NOT** require:
- `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER`
- `CREATE` or schema modification rights.
- Ownership or Superuser rights.

## 2. Administrator Execution Script
The Cloudflare Tenant/DB Administrator must connect to the primary PostgreSQL cluster via a secure internal bastion (e.g. `psql -h <host> -U postgres -d pastedrop`) and execute the following commands. 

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

-- 4. Explicitly grant SELECT exclusively on required tables
GRANT SELECT ON pastes TO txtli_read_only;
GRANT SELECT ON sync_tombstones TO txtli_read_only;
GRANT SELECT ON system_state TO txtli_read_only;

-- 5. Establish RLS Table Policies (Instead of BYPASSRLS)
-- Because 'pastes' has Row Level Security enabled, the txtli_read_only role will see 0 rows by default.
-- Creating this specific SELECT policy strictly whitelists visibility without granting broad superuser-like bypass flags.
CREATE POLICY txtli_read_only_select ON pastes FOR SELECT TO txtli_read_only USING (true);
```

## 3. Verify Effective Privileges
The administrator should verify the effective privileges before handing off the credentials:

```sql
-- Check role attributes (should be login=true, bypassrls=false, inherit=false, superuser=false)
SELECT rolname, rolsuper, rolinherit, rolcanlogin, rolbypassrls 
FROM pg_roles WHERE rolname = 'txtli_read_only';

-- Check table permissions (should show exactly and only 'SELECT' privileges)
SELECT table_name, privilege_type 
FROM information_schema.role_table_grants 
WHERE grantee = 'txtli_read_only' AND table_name IN ('pastes', 'sync_tombstones', 'system_state');

-- Verify write access actively fails (should raise permission denied)
SET ROLE txtli_read_only;
INSERT INTO system_state (id, epoch, primary_db, status) VALUES (999, 1, 'TEST', 'STANDBY');
RESET ROLE;
```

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
