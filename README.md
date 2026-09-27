<div align="center">

# ⚡ Txtli

**The fastest way to drop text and share a link.**

Anonymous. Ephemeral. Edge-powered.

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-lightgrey?style=for-the-badge)](#-license)

[Live Demo](#) · [Report Bug](#) · [Request Feature](#)

</div>

<br>

## 📌 What is Txtli?

Txtli is a minimal, no-signup text-sharing service. Paste text, pick how long it lives, get a link. That's it — no accounts, no clutter, no tracking. Built on Cloudflare's edge network so it's fast wherever your reader is.

```
Paste text  →  Pick expiration  →  Share link  →  Auto-deletes itself
```

<br>

## ✨ Features

| | |
|---|---|
| ⚡ **Instant sharing** | Paste text, get a link in milliseconds |
| ⏳ **Expiration control** | From 10 minutes to 30 days — or forever |
| 👤 **Zero signup** | Fully anonymous, no accounts |
| 🔒 **Password protection** | PBKDF2-hashed, server-enforced access control |
| 🛡️ **XSS-safe** | Content always rendered as plain text |
| 🌍 **Edge-deployed** | Runs on Cloudflare Workers, globally distributed |
| 📱 **Responsive** | Looks right on desktop, tablet, and mobile |
| 🧹 **Self-cleaning** | Expired pastes vanish automatically, hourly |

<br>

## 🧱 Tech Stack

<div align="center">

| Layer | Technology |
|---|---|
| **Frontend** | React 19 · TypeScript · Tailwind CSS · Vite |
| **Backend** | Cloudflare Workers |
| **Database** | Cloudflare D1 (edge SQLite) |
| **Deployment** | Cloudflare Pages / Workers |

</div>

<br>

## 🏗️ Architecture

```
                     ┌─────────────────────┐
   Browser  ──────▶  │   Cloudflare Edge    │
                     └──────────┬───────────┘
                                │
                     ┌──────────▼───────────┐
                     │   Cloudflare Worker   │
                     │                       │
                     │  /api/*  → REST + D1  │
                     │  /*      → React SPA  │
                     └───────────────────────┘
```

One origin, no CORS headaches — the Worker serves both API and frontend.

<br>

## 🚀 Quick Start

### Prerequisites

- Node.js 18+
- npm 9+
- Wrangler CLI *(installed as a dev dependency)*

### Setup

```bash
# 1. Install dependencies
npm install

# 2. Spin up local D1 + apply migrations
npm run db:migrate:local

# 3. Start the Worker (backend + static assets) — terminal 1
npm run worker:dev

# 4. Start Vite (frontend with HMR) — terminal 2
npm run dev
```

| Service | URL |
|---|---|
| Frontend (HMR) | `http://localhost:5173` |
| Worker (full-stack) | `http://localhost:8787` |

```bash
npm test              # run all tests
npm run test:watch    # watch mode
```

<br>

## 📂 Project Structure

```
├── src/                    # React frontend
│   ├── components/         # UI components
│   ├── pages/               # Page components
│   ├── hooks/               # Custom React hooks
│   ├── lib/                 # API client, utilities
│   ├── config/               # App configuration
│   ├── App.tsx                # Router setup
│   └── main.tsx                # Entry point
├── worker/                 # Cloudflare Worker backend
│   ├── routes/              # API route handlers
│   ├── services/             # Business logic
│   ├── utils/                 # Validation, response helpers
│   ├── config.ts               # Server config
│   ├── types.ts                 # TypeScript types
│   └── index.ts                  # Worker entry point
├── migrations/             # D1 database migrations
├── public/                 # Static assets
├── wrangler.toml           # Cloudflare Workers config
└── vite.config.ts          # Vite build config
```

<br>

## ☁️ Production Deployment

<details>
<summary><strong>1. Create the D1 database</strong></summary>

```bash
npx wrangler d1 create pastedrop-db
```

Copy the returned database ID into `wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "pastedrop-db"
database_id = "your-actual-database-id"
```
</details>

<details>
<summary><strong>2. Apply migrations</strong></summary>

```bash
npm run db:migrate:prod
```
</details>

<details>
<summary><strong>3. Build & deploy</strong></summary>

```bash
npm run deploy
```

Builds the frontend with Vite and deploys the Worker + static assets to Cloudflare.
</details>

<details>
<summary><strong>4. Add a custom domain</strong></summary>

1. **Cloudflare Dashboard** → **Workers & Pages** → your worker
2. **Settings** → **Triggers** → **Custom Domains**
3. Add your domain — HTTPS is configured automatically
</details>

<details>
<summary><strong>5. Configure rate limiting</strong></summary>

Use Cloudflare's native WAF rate limiting rather than the dev-only in-memory limiter:

**Dashboard** → **Security** → **WAF** → **Rate limiting rules**

| Rule | Method | Path | Limit | Action |
|---|---|---|---|---|
| Paste creation | `POST` | `/api/pastes` | 10/min/IP | Block (429) |
| Password unlock | `POST` | `/api/pastes/*/unlock` | 5/min/IP | Block (429) |
</details>

<details>
<summary><strong>6. Scheduled cleanup</strong></summary>

A cron trigger (`0 * * * *`, hourly) automatically deletes expired pastes — already configured in `wrangler.toml`.
</details>

<br>

## 📡 API Reference

### Create a paste

```http
POST /api/pastes
Content-Type: application/json

{
  "content": "Hello world",
  "expiration": "1d"
}
```

**→ 201 Created**
```json
{
  "id": "a8Kx92mP",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}
```

**Expiration values:** `10m` `1h` `6h` `12h` `1d` `3d` `7d` `30d` `never`

### Fetch a paste

```http
GET /api/pastes/:id
```

**→ 200 OK**
```json
{
  "id": "a8Kx92mP",
  "content": "Hello world",
  "createdAt": "2025-09-02T11:30:00.000Z",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}
```

### Error codes

| Status | Meaning |
|:---:|---|
| `400` | Invalid request |
| `404` | Paste not found |
| `410` | Paste expired |
| `413` | Content too large |
| `429` | Rate limited |
| `500` | Internal server error |

<br>

## 🔐 Security

- **XSS protection** — content is always stored and rendered as plain text; React auto-escaping means `dangerouslySetInnerHTML` is never used
- **Input validation** — content, expiration, and ID are validated server-side before touching the database
- **Parameterized queries** — every D1 query uses bound parameters, no SQL injection surface
- **Security headers** — strict CSP, HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy on every response
- **Rate limiting** — Cloudflare-native in production
- **No data leakage** — error responses never expose stack traces or internals
- **1 MB content cap** — enforced server-side
- **Secure IDs** — cryptographically random 8-char Base62 IDs (~218 trillion possibilities)

### 🔑 Password-protected pastes

| Guarantee | How |
|---|---|
| Hashing | PBKDF2-HMAC-SHA-256, 100,000 iterations, unique 16-byte salt |
| No plaintext storage | Password never touches the DB, localStorage, or cookies |
| No leakage | Never in the URL, QR code, or API response |
| Server-enforced | Content withheld until `/unlock` validates the password |
| Brute-force defense | Recommended WAF rule: 5 attempts/min/IP |

<br>

## 📈 Scale & Load Testing

<details>
<summary><strong>Architecture at scale</strong></summary>

```
User → Cloudflare Edge (CDN + WAF + DDoS)
        ├── Static assets → cached at edge
        └── /api/*        → Worker (stateless, auto-scaled) → D1
```

| Component | Scaling model | Notes |
|---|---|---|
| Static assets | Cloudflare CDN | Effectively unlimited |
| Worker compute | Horizontal, auto-scaled | Isolates spawned on demand |
| D1 reads | Edge read replicas | Low latency, high throughput |
| D1 writes | Single primary region | **Primary bottleneck under heavy load** |
| Password unlock | CPU-bound (PBKDF2) | ~15ms/attempt, WAF rate-limited |

</details>

<details>
<summary><strong>D1 capacity</strong></summary>

- **Free tier:** 100K rows written/day · 5M rows read/day · 5 GB storage
- **Workers Paid:** 25M rows written/month included, then $1/1M
- Worst-case storage: 1 MB/paste × 100K pastes ≈ 100 GB (unrealistic — most pastes are small)

</details>

<details>
<summary><strong>Traffic spike model — 100K visitors</strong></summary>

Assumptions: 10% create pastes, 50% read pastes, ~1,000 concurrent peak.

| Metric | Expected | D1 limit (Paid) |
|---|---|---|
| Creates/hour | 2,500–10,000 | ~35,000/hour |
| Reads/hour | 12,500–50,000 | High (read replicas) |
| Storage growth | 10–100 MB | 5–10+ GB |

**Verdict:** the Workers Paid plan comfortably absorbs a 100K-visitor spike; static assets add zero Worker/D1 load.

</details>

<details>
<summary><strong>Load testing plan</strong></summary>

```bash
# Phase 1 — baseline
hey -n 1000 -c 50 https://staging.example.com/

# Phase 2 — CREATE stress
hey -n 5000 -c 100 -m POST \
  -H "Content-Type: application/json" \
  -d '{"content":"test","expiration":"10m"}' \
  https://staging.example.com/api/pastes

# Phase 3 — GET stress
hey -n 10000 -c 200 https://staging.example.com/api/pastes/{known-id}

# Phase 4 — mixed load
k6 run --vus 500 --duration 5m load-test.js
```

**Target metrics:**

| Metric | Target |
|---|---|
| P50 latency | < 200ms |
| P95 latency | < 500ms |
| P99 latency | < 1000ms |
| 5xx error rate | < 1% |
| Success rate | > 99% |

</details>

<details>
<summary><strong>When to scale up</strong></summary>

If load testing shows D1 write limits being hit, P95 create latency > 2s, or 5xx rates > 5%, consider (in order):

1. Move to D1 Workers Paid
2. Shorten default expiration to speed up cleanup
3. Add Cloudflare KV for read caching on non-protected pastes
4. Migrate to Durable Objects for write partitioning

</details>

<br>

## 🗺️ Roadmap

- [ ] Burn-after-reading (single view)
- [ ] Maximum view count
- [ ] Custom slugs
- [ ] Markdown preview
- [ ] Syntax highlighting
- [ ] Raw text endpoint (`/raw/:id`)
- [ ] Download as `.txt`
- [ ] API keys for programmatic access
- [ ] Paste deletion by creator
- [ ] Abuse reporting

<br>

## 📄 License

Released under the [MIT License](#).

<br>

<div align="center">

**Built with ⚡ on Cloudflare's edge**

</div>