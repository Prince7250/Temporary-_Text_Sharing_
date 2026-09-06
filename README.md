# PasteDrop

**Simple Temporary Text Sharing**

PasteDrop is a minimal anonymous text-sharing service. Write or paste text, choose an expiration, get a shareable link. No account required.

## Features

- **Instant sharing** — Paste text, get a link
- **Expiration control** — 10 minutes to 30 days, or never
- **No signup** — Completely anonymous
- **Secure** — Content stored as plain text, XSS-safe rendering
- **Fast** — Powered by Cloudflare Workers at the edge
- **Responsive** — Works on desktop, tablet, and mobile
- **Auto-cleanup** — Expired pastes are automatically removed

## Tech Stack

- **Frontend**: React 19, TypeScript, Tailwind CSS, Vite
- **Backend**: Cloudflare Workers
- **Database**: Cloudflare D1 (SQLite at the edge)
- **Deployment**: Cloudflare Pages/Workers

## Architecture

```
Browser → Cloudflare → Worker
                        ├── /api/* → REST API + D1
                        └── /*    → React SPA (static assets)
```

The Cloudflare Worker serves both the API and the frontend from the same origin. No CORS configuration needed.

## Project Structure

```
├── src/                    # React frontend
│   ├── components/         # UI components
│   ├── pages/              # Page components
│   ├── hooks/              # Custom React hooks
│   ├── lib/                # API client, utilities
│   ├── config/             # App configuration
│   ├── App.tsx             # Router setup
│   └── main.tsx            # Entry point
├── worker/                 # Cloudflare Worker backend
│   ├── routes/             # API route handlers
│   ├── services/           # Business logic
│   ├── utils/              # Validation, response helpers
│   ├── config.ts           # Server config
│   ├── types.ts            # TypeScript types
│   └── index.ts            # Worker entry point
├── migrations/             # D1 database migrations
├── public/                 # Static assets
├── wrangler.toml           # Cloudflare Workers config
└── vite.config.ts          # Vite build config
```

## Local Development

### Prerequisites

- Node.js 18+
- npm 9+
- Wrangler CLI (installed as dev dependency)

### Setup

```bash
# Install dependencies
npm install

# Create local D1 database and apply migrations
npm run db:migrate:local

# Start the Cloudflare Worker (backend + static assets)
# In terminal 1:
npm run worker:dev

# Start the Vite dev server (frontend with HMR)
# In terminal 2:
npm run dev
```

- Frontend: http://localhost:5173 (proxies /api to worker)
- Worker: http://localhost:8787 (full-stack, no HMR)

### Running Tests

```bash
npm test              # Run all tests
npm run test:watch    # Watch mode
```

## Production Deployment

### 1. Create the D1 Database

```bash
npx wrangler d1 create pastedrop-db
```

Copy the database ID from the output and update `wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "pastedrop-db"
database_id = "your-actual-database-id"
```

### 2. Apply Migrations

```bash
npm run db:migrate:prod
```

### 3. Build and Deploy

```bash
npm run deploy
```

This builds the frontend with Vite and deploys the Worker + static assets to Cloudflare.

### 4. Custom Domain

1. Go to **Cloudflare Dashboard** → **Workers & Pages** → your worker
2. Click **Settings** → **Triggers** → **Custom Domains**
3. Add your domain
4. HTTPS is automatically configured by Cloudflare

### 5. Configure Rate Limiting (Production)

Rate limiting in production should use **Cloudflare's native Rate Limiting** rules:

1. Go to **Cloudflare Dashboard** → **Security** → **WAF** → **Rate limiting rules**
2. Create a rule:
   - **Match**: `POST` requests to `/api/pastes`
   - **Rate**: 20 requests per minute per IP
   - **Action**: Block with 429 response
3. Save and deploy

The dev-only in-memory rate limiter is for local development only and does not work in production.

### 6. Scheduled Cleanup

The worker includes a cron trigger (`0 * * * *` — every hour) that deletes expired pastes. This is configured in `wrangler.toml` and runs automatically.

## API Documentation

### Create Paste

```
POST /api/pastes
Content-Type: application/json

{
  "content": "Hello world",
  "expiration": "1d"
}
```

**Response** (201):
```json
{
  "id": "a8Kx92mP",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}
```

**Expiration values**: `10m`, `1h`, `6h`, `12h`, `1d`, `3d`, `7d`, `30d`, `never`

### Get Paste

```
GET /api/pastes/:id
```

**Response** (200):
```json
{
  "id": "a8Kx92mP",
  "content": "Hello world",
  "createdAt": "2025-09-02T11:30:00.000Z",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}
```

### Error Responses

| Status | Meaning |
|--------|----------------------------|
| 400 | Invalid request |
| 404 | Paste not found |
| 410 | Paste expired |
| 413 | Content too large |
| 429 | Rate limited |
| 500 | Internal server error |

## Security

- **XSS Protection**: All content is stored and rendered as plain text. React's auto-escaping prevents HTML injection. `dangerouslySetInnerHTML` is never used.
- **Input Validation**: Content, expiration, and ID are validated server-side before any database operation.
- **Parameterized Queries**: All D1 queries use parameterized bindings, preventing SQL injection.
- **Security Headers**: Strict CSP, X-Content-Type-Options, HSTS, X-Frame-Options, Referrer-Policy, Permissions-Policy applied to all responses.
- **Rate Limiting**: Cloudflare-native rate limiting in production; dev-only in-memory limiter for local development.
- **No Data Leakage**: Error responses never expose stack traces, database errors, or internal details.
- **Content Size Limit**: 1 MB maximum per paste, enforced server-side.
- **Secure IDs**: Cryptographically random 8-character Base62 IDs (62^8 ≈ 218 trillion possibilities).

## Configuration

All configuration is centralized:

- **Frontend**: `src/config/app.ts` — app name, max size, expiration options
- **Backend**: `worker/config.ts` — server-side limits, ID settings
- **Infrastructure**: `wrangler.toml` — Cloudflare bindings, cron schedule

## Password-Protected Pastes

Password-protected pastes add an additional access-control layer to your text.

- **Security model**: The creator can optionally provide a password. If a paste is protected, anyone with the link must enter the password to unlock the content.
- **Passwords are hashed**: PBKDF2 with HMAC-SHA-256 (100,000 iterations) and a unique 16-byte random salt per paste.
- **No plaintext storage**: The plaintext password is never stored in the database, localStorage, or cookies.
- **No leakage**: The password is never included in the URL, QR code, or API responses. The hash/salt is never returned by the API.
- **Server enforced**: The server drops the content from the response payload entirely until a successful `/unlock` API request validates the password.
- **Rate limiting**: Configure Cloudflare WAF rate limiting for `POST /api/pastes/*/unlock` to prevent brute-force guessing attacks (recommended: 5 attempts per minute per IP).

## Production Scale & Load Testing

### Architecture Overview

```
User → Cloudflare Edge (CDN + WAF + DDoS)
        ├── Static assets: cached at edge (HTML, JS, CSS)
        └── /api/* → Cloudflare Worker (stateless, auto-scaled)
                     └── D1 (SQLite at the edge)
```

### Scalability Characteristics

| Component | Scaling Model | Notes |
|-----------|---------------|-------|
| Static assets | Cloudflare CDN | Globally cached, effectively unlimited |
| Worker compute | Horizontal, auto-scaled | Cloudflare spawns isolates on demand |
| D1 reads | Read replicas at edge | Low latency, high throughput |
| D1 writes | Single primary region | **Primary bottleneck under heavy write load** |
| Password unlock | CPU-bound (PBKDF2) | ~15ms per attempt, rate-limited by WAF |

### D1 Capacity Analysis

- **D1 Free tier**: 100,000 rows written/day, 5M rows read/day, 5 GB storage
- **D1 Workers Paid**: 25M rows written/month (included), then $1 per 1M
- **Write pattern**: Each `POST /api/pastes` = 1 write operation
- **Read pattern**: Each `GET /api/pastes/:id` = 1 read operation
- **Storage**: Worst case 1 MB/paste × 100k pastes = ~100 GB (unrealistic; most pastes are small)

### Traffic Spike Modeling (100,000 visitors)

Assumptions for an advertising campaign:
- 100,000 unique visitors over 1-4 hours
- ~10% create pastes = 10,000 creates
- ~50% view existing pastes = 50,000 reads
- Peak burst: ~1,000 concurrent users

| Metric | Expected | D1 Limit (Paid) |
|--------|----------|-----------------|
| Creates/hour | ~2,500-10,000 | ~35,000/hour (25M/month) |
| Reads/hour | ~12,500-50,000 | High (read replicas) |
| Storage growth | ~10-100 MB | 5 GB (free), 10 GB+ (paid) |

**Conclusion**: D1 on Workers Paid plan can handle 100k visitors. Static assets are served from Cloudflare CDN cache and impose zero Worker/D1 load.

### Cloudflare WAF Rate Limiting (Required)

Configure these rules in Cloudflare Dashboard → Security → WAF → Rate Limiting Rules:

| Rule | Method | Path | Limit | Action |
|------|--------|------|-------|--------|
| Password unlock | POST | `/api/pastes/*/unlock` | 5/min/IP | Block (429) |
| Paste creation | POST | `/api/pastes` | 10/min/IP | Block (429) |

**Note**: IP-based rate limiting is one defense layer. Combined with PBKDF2 cost, strong password requirements, 8-char random IDs, and no enumeration endpoints, it provides defense-in-depth against automated attacks.

### Known Bottlenecks

1. **D1 writes**: The only stateful, non-horizontally-scalable component. Monitor write throughput during traffic spikes.
2. **PBKDF2 CPU cost**: Each password unlock attempt uses ~15ms of Worker CPU for PBKDF2 (100k iterations). WAF rate limiting prevents this from being exploited for DoS.
3. **Cleanup cron**: Runs hourly, deletes up to 500 expired pastes per run. Under very heavy write load, expired records may accumulate between runs.

### Load Testing Plan

Before launch, run progressive load tests against a **staging deployment** (not production):

```bash
# Recommended tool: k6, wrk, or hey
# Test against staging worker URL

# Phase 1: Baseline
hey -n 1000 -c 50 https://staging.example.com/

# Phase 2: CREATE stress
hey -n 5000 -c 100 -m POST \
  -H "Content-Type: application/json" \
  -d '{"content":"test","expiration":"10m"}' \
  https://staging.example.com/api/pastes

# Phase 3: GET stress
hey -n 10000 -c 200 https://staging.example.com/api/pastes/{known-id}

# Phase 4: Mixed load
k6 run --vus 500 --duration 5m load-test.js
```

**Target metrics** (these are goals, not Cloudflare guarantees):

| Metric | Target |
|--------|--------|
| P50 latency | < 200ms |
| P95 latency | < 500ms |
| P99 latency | < 1000ms |
| 5xx error rate | < 1% |
| Success rate | > 99% |

### When to Upgrade Architecture

Consider upgrading if load testing reveals:
- D1 write throughput consistently exceeds plan limits
- P95 latency for creates exceeds 2 seconds under load
- 5xx error rate exceeds 5% during sustained traffic

Potential upgrades (in order of complexity):
1. Move to D1 Workers Paid plan (if on free tier)
2. Reduce default expiration to accelerate cleanup
3. Add Cloudflare KV for read caching of non-protected pastes
4. Migrate to Cloudflare Durable Objects for write partitioning

### Monitoring

Monitor these metrics in Cloudflare Dashboard during launch:
- **Workers → Analytics**: Request count, CPU time, errors
- **D1 → Analytics**: Read/write operations, latency
- **WAF → Analytics**: Rate-limited requests, blocked IPs
- **Browser console**: Frontend error rates

## Future Improvements

- Burn-after-reading (single view)
- Maximum view count
- Custom slugs
- Markdown preview
- Syntax highlighting
- Raw text endpoint (`/raw/:id`)
- Download as `.txt`
- API keys for programmatic access
- Paste deletion by creator
- Abuse reporting

## License

MIT

