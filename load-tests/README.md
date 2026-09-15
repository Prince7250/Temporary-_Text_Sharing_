# PasteDrop Load Testing System

This repository contains a complete, automated k6-based load testing system for PasteDrop. It is designed to measure the real-world capacity of the Cloudflare Workers + D1 architecture by using a safely isolated staging environment.

## 1. Prerequisites

- **k6 Load Tester**: You must have `k6` installed to run these tests.
  - Windows: `choco install k6 -y` or download the binary from [GitHub Releases](https://github.com/grafana/k6/releases).
  - Mac: `brew install k6`
  - Linux: `sudo apt-get install k6`
- **Cloudflare Account**: Authenticated via `npx wrangler login`.

## 2. Staging Environment Setup

**WARNING:** NEVER run these load tests against your production database.

A separate staging environment has been configured in `wrangler.toml` under `[env.staging]`.

To completely recreate or update staging:

1. **Create the staging database** (if not already done):
   ```powershell
   npx wrangler d1 create pastedrop-staging-db
   ```
   *(Copy the `database_id` from the output into `wrangler.toml` under `[env.staging.d1_databases]`)*

2. **Apply migrations to staging**:
   ```powershell
   npx wrangler d1 migrations apply pastedrop-staging-db --remote --env staging
   ```

3. **Deploy the staging worker**:
   ```powershell
   npx wrangler deploy --env staging
   ```

## 3. Configuration

The tests use standard k6 environment variables. The default URL is the staging URL configured in the repository.

To override the URL or password for testing:
```powershell
k6 run -e BASE_URL=https://my-custom-staging.workers.dev load-tests/smoke.js
```

## 4. Running the Tests

Convenience npm scripts have been added to `package.json`:

| Command | Description | Purpose |
|---------|-------------|---------|
| `npm run load:smoke` | `k6 run load-tests/smoke.js` | Quick verification of all endpoints |
| `npm run load:homepage` | `k6 run load-tests/homepage.js` | Measures CDN static asset delivery |
| `npm run load:create` | `k6 run load-tests/create-paste.js` | Ramping write test to find D1 bottleneck |
| `npm run load:read` | `k6 run load-tests/read-paste.js` | Ramping read test using a pre-warmed pool |
| `npm run load:unlock` | `k6 run load-tests/password-unlock.js` | Measures PBKDF2 CPU consumption limit |
| `npm run load:view-limit` | `k6 run load-tests/view-limit.js` | Tests atomic view decrement concurrency |
| `npm run load:mixed` | `k6 run load-tests/mixed-workload.js` | Realistic 70% read / 20% static / 8% write / 2% unlock |
| `npm run load:breakpoint` | `k6 run load-tests/breakpoint.js` | Aggressive master breakpoint test |

## 5. Interpreting Results

When a test finishes, k6 provides a summary. Pay attention to:

- `http_reqs`: Total requests processed.
- `http_req_failed`: Error rate (should be < 1%).
- `http_req_duration`: Latency (P95 should be < 500ms).
- `dropped_iterations`: If this is high, the system couldn't keep up with the requested load profile.

## 6. Large-Scale Distributed Testing (100K Users)

**Do NOT attempt to simulate 100,000 concurrent users from a single laptop.** Your local network interface, OS connection limits, and CPU will bottleneck long before Cloudflare does, resulting in inaccurate "false failures."

To test >10,000 concurrent users:
1. Use [k6 Cloud](https://k6.io/cloud/) or distribute the load across multiple AWS EC2 / DigitalOcean droplets.
2. Ensure you have Cloudflare WAF rate limiting temporarily disabled **ON STAGING ONLY** for the test IPs.
3. Use the `load:mixed` script, as 100K users hitting *only* the create endpoint will instantly queue and fail due to D1's single-writer limitation.

## 7. WAF & Security Controls

The Cloudflare WAF (Web Application Firewall) will naturally block aggressive load testing if rate limiting rules are enabled. 
**Ensure rate limiting rules are disabled on your `*staging*.workers.dev` domain during load testing.**

## 8. Cleanup

The staging database does not need explicit cleanup unless you approach the 10GB limit. You can drop and recreate the staging DB at any time using:
```powershell
npx wrangler d1 delete pastedrop-staging-db
```
Then repeat the Setup steps.
