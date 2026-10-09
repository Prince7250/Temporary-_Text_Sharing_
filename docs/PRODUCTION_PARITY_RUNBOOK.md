# Production Parity Runbook

## Overview
This runbook explains how to independently verify data parity between the primary D1 database and the standby PostgreSQL database **without** altering database states or exposing sensitive credentials to the public network.

It must be executed before approving any manual failover operation.

## Prerequisites
1. **Authorization:** You must be an authorized Lead Engineer.
2. **Access:** You must execute this from the secured Staging or Bastion execution environment that has the `pastedrop-db` Cloudflare D1 binding and network access to the PostgreSQL database.
3. **Dependencies:** Node.js, `wrangler` CLI, and access to Cloudflare Workers secrets vault.

## Execution Steps

### 1. Fetch Temporary Credentials
To run `scripts/dr/verify-parity.ts`, you need the raw PostgreSQL connection string. Do **NOT** copy this to a local `.env` file or paste it in chat.

Use the Cloudflare Secrets command to temporarily pull the string into an environment variable in memory:
```bash
export SECURE_PG_URL=$(npx wrangler secret get PRODUCTION_PG_URL --plain)
```

### 2. Run the Verifier via Wrapper Script
Because the D1 bindings require the Cloudflare environment, we cannot run `verify-parity.ts` directly via `node`. We must execute a temporary read-only wrapper script using the Wrangler D1 executor.

Create a temporary script `temp-verify.ts`:
```typescript
import { verifyParity } from './scripts/dr/verify-parity';

export default {
  async fetch(req: any, env: any) {
    if (!env.DB) throw new Error("Missing D1 Binding");
    // Inject the SECURE_PG_URL from process environment
    const pgUrl = process.env.SECURE_PG_URL;
    if (!pgUrl) throw new Error("Missing PG Connection String");
    
    const result = await verifyParity(env.DB, pgUrl);
    
    // Explicit non-zero exit simulation on failure
    if (!result.success) throw new Error("PARITY FAILED");
    return new Response("PARITY SUCCESS");
  }
}
```

Run it locally against remote D1:
```bash
npx wrangler dev temp-verify.ts --remote
# In a separate terminal:
curl http://localhost:8787
```

### 3. Review the Output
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

### 5. Cleanup
Purge the temporary credentials from memory and delete the scratch script:
```bash
unset SECURE_PG_URL
rm temp-verify.ts
```

### 6. Sign-off
Record the verification timestamp and the specific Worker revision in your incident management system.
Do not paste the raw script output if it accidentally captured any environment dump.
**The Lead Engineer must formally approve the failover only if parity is 100% successful.**
