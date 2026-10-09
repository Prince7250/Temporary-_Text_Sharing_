# Production Parity Runbook

## Overview
This runbook explains how to independently verify data parity between the primary D1 database and the standby PostgreSQL database **without** altering database states or exposing sensitive credentials to the public network.

It must be executed before approving any manual failover operation.

## Prerequisites
1. **Authorization:** You must be an authorized Lead Engineer.
2. **Access:** You must execute this from the secured Staging or Bastion execution environment that has the `pastedrop-db` Cloudflare D1 binding and network access to the PostgreSQL database.
3. **Dependencies:** Node.js, `wrangler` CLI, and access to Cloudflare Workers secrets vault.

## Execution Steps

### 1. Execute the Verifier via Wrapper Script
Cloudflare Worker secrets are strictly write-only and cannot be extracted via the CLI. However, the production PostgreSQL connection is natively managed via the Cloudflare Hyperdrive binding.

By executing a temporary read-only wrapper script using the Wrangler `dev --remote` executor, the authorized operator can run the parity verifier securely inside the Cloudflare edge environment. This uses the existing `DB` and `HYPERDRIVE` bindings without ever printing or exposing the underlying credentials.

Create a temporary script `temp-verify.ts`:
```typescript
import { verifyParity } from './scripts/dr/verify-parity';

export default {
  async fetch(req: any, env: any) {
    if (!env.DB) throw new Error("Missing D1 Binding");
    if (!env.HYPERDRIVE) throw new Error("Missing Hyperdrive Binding");
    
    // Natively injects the Hyperdrive connection string safely
    const pgUrl = env.HYPERDRIVE.connectionString;
    const result = await verifyParity(env.DB, pgUrl);
    
    // Explicit non-zero exit simulation on failure
    if (!result.success) {
      console.error("PARITY FAILED:", JSON.stringify(result.metrics));
      return new Response("PARITY FAILED", { status: 500 });
    }
    return new Response("PARITY SUCCESS");
  }
}
```

Run it locally against the remote environment. `wrangler dev` creates a secure, authenticated proxy strictly bound to `localhost`. It is not publicly accessible.
```bash
npx wrangler dev temp-verify.ts --remote
# In a separate terminal:
curl http://localhost:8787
```

### 2. Review the Output
The verifier only runs `SELECT` statements and will not expose contents or passwords.
Examine the logs printed by `wrangler dev`:
- Look for `[Parity] Total Records: D1=N, PG=N`.
- Look for `Mismatches -> Missing in PG: 0, Missing in D1: 0`.
- Look for `Divergences -> Version: 0, Views: 0, Passwords: 0`.

If parity is confirmed, the curl response will be `PARITY SUCCESS`.
If there is any failure, `PARITY FAILED` or connection timeouts will be thrown.

### 4. Handling Failures
- **Epoch Mismatch (`WARNING: Epoch mismatch!`):** Indicates split-brain or manual manipulation. **Do not failover**.
- **PostgreSQL Unavailable:** Check network routes. The script handles this gracefully and will reject the promise without crashing D1.
- **Data Mismatch:** If `missingInPg > 0`, the outbox has not drained. Verify `DB_SYNC_QUEUE` metrics.

### 4. Cleanup
Delete the scratch script:
```bash
rm temp-verify.ts
```

### 5. Sign-off
Record the verification timestamp and the specific Worker revision in your incident management system.
Do not paste the raw script output if it accidentally captured any environment dump.
**The Lead Engineer must formally approve the failover only if parity is 100% successful.**
