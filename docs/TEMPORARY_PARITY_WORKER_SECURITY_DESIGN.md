# Temporary Parity Worker Security Design

## 1. Overview and Objective
Due to Cloudflare account limitations restricting `wrangler dev --remote` usage (Phase 5L.5), production parity verification requires executing the parity verifier script against actual bindings securely.

This design proposes a **Temporary Parity Worker**: a single-purpose, fully isolated Cloudflare Worker that natively mounts the production `DB` (D1) and `HYPERDRIVE` bindings to execute the parity check on-edge.

**Core Safety Principle:** This Worker is strictly single-use, access-controlled via pre-shared secret, constrained to a fixed parity operation (no arbitrary queries), and will be completely destroyed after the verification is logged.

## 2. Architecture Comparison: Separate Worker vs. Production Endpoint
### Option A: Add an endpoint to the existing `temporary--text-sharing` Worker
- **Pros:** Reuses existing bindings and domain.
- **Cons:** Violates "least privilege" by introducing operator administrative logic into user-facing production code. Increases risk of accidental public exposure or cache leaks. 

### Option B: Deploy a Separate Worker (`parity-verifier-proxy`) **[RECOMMENDED]**
- **Pros:** Total isolation. The temporary worker has no routes interacting with standard user logic. Can be deployed and instantly deleted (`wrangler delete`) without mutating the production application deployment baseline. 
- **Cons:** Requires a temporary `wrangler-parity.toml` configuration binding to the same D1 and Hyperdrive instances.

**Decision:** We will strictly proceed with **Option B**.

## 3. Worker Implementation Design

### A. Authentication & Abuse Protection
- The Worker will only respond to `POST /verify-parity`.
- Requires an `Authorization: Bearer <ADMIN_TOKEN>` header.
- The `<ADMIN_TOKEN>` will be generated securely via `openssl rand -hex 32` and injected securely at deployment time via Cloudflare Secrets. It is never checked in to source control.
- Invalid tokens or unauthorized paths instantly return `401 Unauthorized` or `404 Not Found` (failing closed).
- A basic in-memory rate limit prevents brute-forcing the token (e.g., maximum 5 requests per minute globally for the worker).

### B. Binding and Database Access
- **D1 Binding:** `pastedrop-db` (ID: `e24b62a4-ff83-45a7-9082-63d15cd1f1a1`)
- **Hyperdrive Binding:** `ac894692bb3c41399e03410a91da7a17`
- **Residual Risk:** Currently, the Hyperdrive connection string grants implicit write permissions to the PostgreSQL cluster. While the verifier code uses exclusively `SELECT` statements, a hypothetical RCE or bug could exploit the write capabilities. 
- **Least-Privilege Alternative:** The Cloudflare tenant administrator should eventually provision a dedicated `txtli_read_only` PostgreSQL user and generate a dedicated Hyperdrive config specifically for read-only DR verification. For this temporary execution, we accept the residual risk because the code is heavily audited, strictly parameterized, and the Worker is ephemeral.

### C. Execution Constraints & Sanitization
- The endpoint accepts **no JSON payload or SQL input**. The SQL executed is absolutely hardcoded in `scripts/dr/verify-parity.ts`.
- Responses are strictly composed of aggregate metrics: `{ missingInPg: 0, missingInD1: 0, versionMismatches: 0 }`.
- Under no circumstances will ciphertext, `password_hash`, or `encryption_salt` be returned or `console.log`ged. 
- Cacheable responses are prevented via hardcoded `Cache-Control: no-store, no-cache, must-revalidate` headers.

## 4. Deployment, Verification, and Removal Procedure (Checklist)

**Phase 1: Pre-flight**
- [ ] Review and approve this Design Document.
- [ ] Operator generates `<ADMIN_TOKEN>`.

**Phase 2: Ephemeral Deployment**
- [ ] Execute: `npx wrangler deploy worker/parity-worker.ts -c wrangler-parity.toml`
- [ ] Execute: `npx wrangler secret put ADMIN_TOKEN -c wrangler-parity.toml` (Input token).

**Phase 3: Execution**
- [ ] Execute: `curl -X POST https://parity-verifier-proxy.<tenant>.workers.dev/verify-parity -H "Authorization: Bearer <ADMIN_TOKEN>"`
- [ ] Record the sanitized output (e.g., `PARITY SUCCESS`, `{ mismatches: 0 }`).

**Phase 4: Eradication**
- [ ] Execute: `npx wrangler delete -c wrangler-parity.toml`
- [ ] Verify the endpoint returns DNS NXDOMAIN or Cloudflare 404.
- [ ] Unset `<ADMIN_TOKEN>` from local terminal memory.
