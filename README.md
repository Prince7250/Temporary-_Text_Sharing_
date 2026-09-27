<div align="center">

# ⚡ Txtli

### Anonymous. Temporary. Fast.

A minimal text-sharing service for the "I just need to send this once" moment.
No accounts. No clutter. Just a link.

<p>

[![Live](https://img.shields.io/badge/Live-Online-success?style=for-the-badge)](https://txtli.example.com)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![D1](https://img.shields.io/badge/Database-D1-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/d1/)
[![License: MIT](https://img.shields.io/badge/License-MIT-lightgrey?style=for-the-badge)](#-license)

</p>

[Live Demo](https://txtli.example.com) · [Report Bug](#) · [Request Feature](#)

</div>

<br>

## 📌 Why Txtli?

Most text-sharing tools ask you to sign up, keep everything forever, or bury a simple paste box under a dashboard you don't need.

> Txtli does one thing: **create a temporary text link and share it, instantly.**

```
Write text  →  Pick expiration  →  Get a link  →  It disappears on its own
```

<br>

## ✨ Features

| | | |
|---|---|---|
| ⚡ **Instant sharing** | Paste → link, in milliseconds | 🔐 **Password protection** | PBKDF2-hashed, server-enforced |
| ⏳ **Flexible expiration** | 10 minutes to 30 days, or never | 🛡️ **XSS-safe by design** | Content always rendered as plain text |
| 👤 **Zero signup** | Fully anonymous, no accounts | 🚦 **Rate limited** | Cloudflare WAF blocks abuse & brute force |
| 🌍 **Edge-deployed** | Runs on Cloudflare's global network | 📦 **1 MB cap** | Server-enforced content size limit |
| 📱 **Responsive** | Desktop, tablet, mobile | 🧹 **Self-cleaning** | Expired pastes purge automatically, hourly |

<br>

## 🏗️ Architecture

Txtli runs as a single-origin app: one Cloudflare Worker serves the API *and* the frontend, so there's no CORS to configure.

```
                         ┌──────────────────┐
                         │      Browser      │
                         └─────────┬─────────┘
                                   │
                                   ▼
                    ┌──────────────────────────┐
                    │      Cloudflare Edge      │
                    │     CDN · WAF · TLS       │
                    └─────────────┬─────────────┘
                                  │
                    ┌─────────────┴─────────────┐
                    ▼                           ▼
           ┌─────────────────┐         ┌─────────────────┐
           │   React SPA     │         │   /api/* routes  │
           │  (static, CDN)  │         │   (Worker logic) │
           └─────────────────┘         └────────┬─────────┘
                                                 ▼
                                        ┌─────────────────┐
                                        │  Cloudflare D1   │
                                        │  (edge SQLite)   │
                                        └─────────────────┘
```

**Why it works well:** stateless Workers auto-scale horizontally, D1 gives low-latency reads at the edge, and shipping the SPA from the same origin as the API removes an entire class of config headaches.

<br>

## 🧱 Tech Stack

<div align="center">

| Layer | Technology |
|---|---|
| **Frontend** | React 19 · TypeScript · Tailwind CSS · Vite |
| **Backend** | Cloudflare Workers · REST API |
| **Database** | Cloudflare D1 (edge SQLite) · parameterized queries |
| **Infra** | Cloudflare Pages/Workers · CDN · WAF · Cron |

</div>

<br>

## 🚀 Quick Start

**Prerequisites:** Node.js 18+ · npm 9+ · Wrangler CLI (installed as a dev dependency)

```bash
git clone https://github.com/your-username/txtli.git
cd txtli
npm install

# Spin up local D1 + apply migrations
npm run db:migrate:local

# Terminal 1 — Worker (backend + static assets)
npm run worker:dev

# Terminal 2 — Vite (frontend with HMR)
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
txtli/
├── src/                    # React frontend
│   ├── components/         # UI components
│   ├── pages/               # Page components
│   ├── hooks/                # Custom React hooks
│   ├── lib/                   # API client, utilities
│   ├── config/                 # App configuration
│   ├── App.tsx                  # Router setup
│   └── main.tsx                   # Entry point
├── worker/                 # Cloudflare Worker backend
│   ├── routes/               # API route handlers
│   ├── services/               # Business logic
│   ├── utils/                    # Validation, response helpers
│   ├── config.ts                   # Server config
│   ├── types.ts                      # TypeScript types
│   └── index.ts                        # Worker entry point
├── migrations/             # D1 database migrations
├── public/                 # Static assets
├── wrangler.toml           # Cloudflare Workers config
└── vite.config.ts          # Vite build config
```

<br>

## ☁️ Production Deployment

<details>
<summary><strong>1 · Create the D1 database</strong></summary>

```bash
npx wrangler d1 create pastedrop-db
```

Copy the returned database ID into `wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "pastedrop-db"
database_id = "YOUR_DATABASE_ID"
```
</details>

<details>
<summary><strong>2 · Apply migrations</strong></summary>

```bash
npm run db:migrate:prod
```
</details>

<details>
<summary><strong>3 · Build & deploy</strong></summary>

```bash
npm run deploy
```

Builds the frontend with Vite and deploys the Worker + static assets together.
</details>

<details>
<summary><strong>4 · Add a custom domain</strong></summary>

**Cloudflare Dashboard** → **Workers & Pages** → your worker → **Settings** → **Triggers** → **Custom Domains**. HTTPS is configured automatically.
</details>

<details>
<summary><strong>5 · Configure rate limiting</strong></summary>

Use Cloudflare's **native WAF rate limiting** in production — the in-memory limiter is dev-only.

**Dashboard** → **Security** → **WAF** → **Rate limiting rules**

| Endpoint | Method | Limit | Action |
|---|:---:|:---:|---|
| `/api/pastes` | `POST` | 10/min/IP | Block (429) |
| `/api/pastes/*/unlock` | `POST` | 5/min/IP | Block (429) |
</details>

<details>
<summary><strong>6 · Scheduled cleanup</strong></summary>

A cron trigger (`0 * * * *`, hourly) deletes expired pastes automatically — already wired up in `wrangler.toml`.
</details>

<br>

## 📡 API Reference

**Create a paste**
```http
POST /api/pastes
Content-Type: application/json

{ "content": "Hello world", "expiration": "1d" }
```
```json
→ 201  { "id": "a8Kx92mP", "expiresAt": "2025-09-03T11:30:00.000Z" }
```

**Fetch a paste**
```http
GET /api/pastes/:id
```
```json
→ 200  { "id": "a8Kx92mP", "content": "Hello world", "createdAt": "...", "expiresAt": "..." }
```

**Expiration values:** `10m` `1h` `6h` `12h` `1d` `3d` `7d` `30d` `never`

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

Security is a backend responsibility here, not a UI afterthought.

- **XSS-safe** — content is stored and rendered as plain text; React's default escaping means `dangerouslySetInnerHTML` is never used
- **Validated inputs** — content, expiration, and ID are checked server-side before any DB write
- **Injection-safe** — all D1 queries use parameterized bindings
- **Locked-down responses** — strict CSP, HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy on every response
- **No leaky errors** — stack traces and internals are never returned to clients
- **Size-capped** — 1 MB per paste, enforced server-side
- **Unguessable IDs** — 8-char random Base62 IDs (~218 trillion combinations)

**🔑 Password-protected pastes**

| Guarantee | How |
|---|---|
| Hashing | PBKDF2-HMAC-SHA-256, 100,000 iterations, unique 16-byte salt |
| No plaintext, ever | Never stored in DB, localStorage, or cookies |
| No leakage | Never in the URL, QR code, or API response |
| Server-enforced | Content withheld until `/unlock` validates the password |
| Brute-force defense | WAF rule: 5 attempts/min/IP recommended |

<br>

## 📈 Scale & Load Testing

<details>
<summary><strong>D1 capacity</strong></summary>

- **Free tier:** 100K rows written/day · 5M rows read/day · 5 GB storage
- **Workers Paid:** 25M rows written/month included, then $1/1M
- Worst-case storage: 1 MB × 100K pastes ≈ 100 GB (unrealistic — most pastes are tiny)
</details>

<details>
<summary><strong>100K-visitor spike model</strong></summary>

Assumptions: 10% create, 50% read, ~1,000 concurrent peak.

| Metric | Expected | D1 limit (Paid) |
|---|---|---|
| Creates/hour | 2,500–10,000 | ~35,000/hour |
| Reads/hour | 12,500–50,000 | High (read replicas) |
| Storage growth | 10–100 MB | 5–10+ GB |

**Verdict:** Workers Paid comfortably absorbs a 100K-visitor spike; static assets add zero Worker/D1 load.
</details>

<details>
<summary><strong>Load testing commands</strong></summary>

```bash
# Baseline
hey -n 1000 -c 50 https://staging.example.com/

# CREATE stress
hey -n 5000 -c 100 -m POST \
  -H "Content-Type: application/json" \
  -d '{"content":"test","expiration":"10m"}' \
  https://staging.example.com/api/pastes

# GET stress
hey -n 10000 -c 200 https://staging.example.com/api/pastes/{known-id}

# Mixed workload
k6 run --vus 500 --duration 5m load-test.js
```

| Metric | Target |
|---|---:|
| P50 latency | < 200ms |
| P95 latency | < 500ms |
| P99 latency | < 1000ms |
| 5xx error rate | < 1% |
| Success rate | > 99% |
</details>

<details>
<summary><strong>When to scale up</strong></summary>

If load testing shows D1 write limits being hit, P95 create latency exceeding 2s, or 5xx rates above 5%:

1. Move to D1 Workers Paid
2. Shorten default expiration to speed up cleanup
3. Add Cloudflare KV for read caching on non-protected pastes
4. Migrate to Durable Objects for write partitioning
</details>

**Known bottleneck:** D1 writes are the only non-horizontally-scalable component — monitor write throughput during spikes. PBKDF2 unlock attempts cost ~15ms of CPU each, kept in check by WAF rate limiting.

<br>

## 🗺️ Roadmap

**Sharing** — Burn-after-reading · Max view count · Custom slugs · Creator-side deletion
**Developer experience** — Raw text endpoint (`/raw/:id`) · API keys · Download as `.txt`
**Editor experience** — Markdown preview · Syntax highlighting
**Safety** — Abuse reporting · Additional abuse prevention

<br>

## 🤝 Contributing

```bash
git checkout -b feature/my-feature
# make your changes
git commit -m "feat: add my feature"
git push origin feature/my-feature
```

Then open a Pull Request. Please keep changes focused, follow the existing TypeScript conventions, add tests for new behavior, and verify the production build before submitting.

<br>

## 📄 License

Released under the [MIT License](#).

<br>

<div align="center">

**Built for simple, temporary text sharing — powered by the edge.**

⭐ If Txtli is useful to you, consider starring the repo.

</div>