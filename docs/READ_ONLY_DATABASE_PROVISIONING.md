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
-- 1. Create the dedicated login role
CREATE ROLE txtli_read_only WITH LOGIN PASSWORD 'REPLACE_WITH_SECURE_PASSWORD';

-- 2. Revoke default schema creation rights that some PG versions grant to PUBLIC
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON DATABASE pastedrop FROM txtli_read_only;

-- 3. Grant connection and minimal schema usage
GRANT CONNECT ON DATABASE pastedrop TO txtli_read_only;
GRANT USAGE ON SCHEMA public TO txtli_read_only;

-- 4. Explicitly grant strictly SELECT privileges to the required tables
GRANT SELECT ON pastes TO txtli_read_only;
GRANT SELECT ON tombstones TO txtli_read_only;
GRANT SELECT ON system_state TO txtli_read_only;

-- 5. (Optional but recommended) Alter default privileges for future tables
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO txtli_read_only;
```

## 3. Verify Effective Privileges
The administrator should verify the effective privileges before handing off the credentials:

```sql
-- Verify read access works
SET ROLE txtli_read_only;
SELECT count(*) FROM system_state;

-- Verify write access fails (should raise permission denied)
INSERT INTO system_state (id, epoch, primary_db, status) VALUES (999, 1, 'TEST', 'STANDBY');
RESET ROLE;
```

## 4. Provisioning the `HYPERDRIVE_RO` Binding
Once the database role is verified:
1. The Administrator creates a new Hyperdrive connection targeting the cluster, specifically utilizing the `txtli_read_only` credentials.
2. The new Hyperdrive ID is assigned to the `HYPERDRIVE_RO` binding in `wrangler-parity.toml`.

## 5. Security Validation Guarantees
If `HYPERDRIVE_RO` is missing or accidentally points to an invalid credential, the Temporary Parity Worker is hard-coded to **FAIL CLOSED** (`500 Missing Read-Only Hyperdrive Binding`). It natively refuses to fallback to the production `HYPERDRIVE` binding, ensuring that accidental write-credential bleed is structurally impossible.
