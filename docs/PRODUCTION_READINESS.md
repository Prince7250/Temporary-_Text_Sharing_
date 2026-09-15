# PasteDrop Production Readiness & Launch Checklist

## Status Overview

| Component | Status | Details |
|-----------|--------|---------|
| SECURITY | 🟢 GREEN | Atomic D1 updates, PBKDF2 hashing, CSP headers, XSS prevention, streaming body rejections |
| FREE PLAN | 🟢 GREEN | Write-avoidance logic implemented. D1 reads stay under 5M/day easily |
| PERFORMANCE | 🟢 GREEN | No-store caching for API, 1-year caching for static assets |
| D1 | 🟢 GREEN | Queries optimized, expired paste cleanup uses indexed `expires_at` column |
| DOMAIN READY | 🟢 GREEN | Code uses `window.location.origin` / `VITE_EXTENSION_API_BASE_URL` exclusively |
| EXTENSION | 🟢 GREEN | Generates proper base URLs via `.env.production`, no workers.dev hardcoded |
| MONITORING | 🟡 YELLOW | Needs Cloudflare Dashboard rules activated manually (see below) |

---

## 1. Architecture Summary
- **Frontend:** React + Vite, deployed as Static Assets via Workers Sites/Assets.
- **Backend:** Cloudflare Workers (Single isolate).
- **Database:** Cloudflare D1 (Single database).
- **Caching:** Cloudflare Edge caches static assets. APIs use `Cache-Control: no-store`.

## 2. Cloudflare Free Plan Safety & Limits

The most critical bottleneck for PasteDrop on the Cloudflare Free Plan is the **100,000 D1 Writes per day** limit.
- **Before optimization:** Every `GET` request (read) consumed 1 write to check view limits, heavily draining the write quota.
- **After optimization:** Only `POST` creates and view-limited `GET` reads consume writes. Normal reads cost 0 writes (1 read).

### Capacity Estimation (Daily)

| Traffic | D1 Writes (Creates/Limits) | D1 Reads | Worker Requests | Risk Level |
|---------|---------------------------|----------|-----------------|------------|
| 1,000 users/day | ~1,500 | ~5,000 | ~10,000 | Safe |
| 5,000 users/day | ~7,500 | ~25,000 | ~50,000 | Safe |
| 10,000 users/day | ~15,000 | ~50,000 | ~100,000 | **Worker Free Limit (100K)** |

*Conclusion:* The Worker 100K requests/day limit will be hit *before* the D1 database limits. Do not exceed ~10K active sharing sessions per day without upgrading to the $5/mo Workers Paid plan.

## 3. Rate Limiting Requirements (Cloudflare Dashboard)

PasteDrop requires Cloudflare Web Application Firewall (WAF) Rate Limiting to prevent PBKDF2 CPU exhaustion and D1 Write exhaustion. 
The Free plan allows **5 custom WAF rate limiting rules**. 

**Rule 1: Create Paste Protection (D1 Write Exhaustion)**
- **If:** URI Path equals `/api/pastes` AND Method equals `POST`
- **Action:** Block / Rate Limit
- **Rate:** 10 requests per 1 minute per IP.

**Rule 2: Password Unlock Protection (CPU Exhaustion)**
- **If:** URI Path contains `/unlock` AND Method equals `POST`
- **Action:** Block / Rate Limit
- **Rate:** 5 requests per 1 minute per IP.

*(Do NOT add an aggressive rate limit to `GET /api/pastes/:id` as many users share IP addresses / NATs).*

## 4. Domain Setup Checklist

To move from `workers.dev` to your custom domain:

1. **Cloudflare Dashboard:** Add your custom domain to Cloudflare.
2. **Worker Custom Domains:** Go to your Production Worker -> Triggers -> Custom Domains -> Add your domain.
3. **Frontend Config:** Update `.env.production` in your repository:
   ```env
   VITE_EXTENSION_API_BASE_URL=https://your-custom-domain.com
   ```
4. **Deploy:** Run `npm run deploy` (this uploads the newly built frontend assets pointing to the correct API base).
5. **Extension Rebuild:** Run `npm run build:extension` to generate the final ZIP for the Chrome Web Store (it will automatically read `.env.production` for `host_permissions`).

## 5. Security Status & Fixes
- **SQL Injection:** Safe. All queries use `.bind()`.
- **Large Payloads:** Implemented `readJsonBody` streaming in the Worker. Aborts parsing safely at 1MB to prevent chunked OOM attacks.
- **Passwords:** PBKDF2 correctly salted. Constant-time comparison. Failed unlocks do NOT decrement views.
- **CORS:** Options preflight correctly configured to allow Chrome Extension `fetch()` across origins safely.
- **XSS/CSRF:** React escapes content. Strict CSP headers block inline execution.

## 6. Extension Readiness
- **Manifest V3:** Yes.
- **Permissions:** Kept to absolute minimum (`contextMenus`, `activeTab`, `storage`, `scripting`).
- **Assets:** Proper 16, 32, 48, 128px PNG icons generated. No external URLs used.
- **URLs:** Manifest `host_permissions` automatically patched from `.env.production` during the build process.

## 7. Known Limitations
- The atomic `RETURNING` SQL clause safely enforces view limits, but if 100 people click a `limit=1` paste at the exact same millisecond, 99 will fail with a 410. This is the correct behavior.
- High concurrent writes (> 150/sec) will queue and eventually time out D1. This requires sharding if traffic exceeds a Super Bowl ad scale.
