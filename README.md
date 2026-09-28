<div align="center">

# ⚡ Txtli

**Anonymous. Temporary. Fast.**

*A minimal text-sharing service for the "I just need to send this once" moment.*

**No accounts. No clutter. Just a link.**

<br>

[![Cloudflare Workers](https://img.shields.io/badge/Deployed%20on-Cloudflare%20Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](#)
[![React](https://img.shields.io/badge/Frontend-React%2019-61DAFB?style=for-the-badge&logo=react&logoColor=black)](#)
[![License: Proprietary](https://img.shields.io/badge/License-Proprietary-red?style=for-the-badge)](#)

[Live Demo](#) · [Report Bug](#) · [Request Feature](#)

</div>

---

## 📌 Why Txtli?

> Most text-sharing tools ask you to sign up, keep everything forever, or bury a simple paste box under a dashboard you don't need.

**Txtli does one thing:** create a temporary text link and share it, instantly.

**Write text**  →  **Pick expiration**  →  **Get a link**  →  **It disappears on its own**

---

## ✨ Features

| | |
| :--- | :--- |
| ⚡ **Instant sharing** | Paste text and create a shareable link in seconds. |
| 🔐 **Password protection** | PBKDF2-hashed, server-enforced access control. |
| ⏳ **Flexible expiration** | 10 minutes to 30 days, or never. |
| 🛡️ **XSS-safe by design** | Content is always handled as plain text. |
| 👤 **Zero signup** | No account required for basic sharing. |
| 🚦 **Rate limited** | Cloudflare WAF protects creation and unlock endpoints. |
| 🌍 **Edge-deployed** | Runs globally on Cloudflare Workers. |
| 📦 **1 MiB cap** | Server-enforced content size limit. |
| 📱 **Responsive** | Designed flawlessly for desktop, tablet, and mobile. |
| 🧹 **Self-cleaning** | Expired pastes are removed automatically. |

---

## 🏗️ Architecture

Txtli runs as a single-origin application: one Cloudflare Worker serves the API and the frontend, keeping the deployment simple and avoiding a separate frontend/backend origin.

```text
                         ┌──────────────────┐
                         │      Browser     │
                         └─────────┬────────┘
                                   │
                                   ▼
                    ┌──────────────────────────┐
                    │     Cloudflare Edge      │
                    │       CDN · WAF · TLS    │
                    └─────────────┬────────────┘
                                  │
                    ┌─────────────┴─────────────┐
                    ▼                           ▼
             ┌─────────────────┐        ┌─────────────────┐
             │    React SPA    │        │   /api/* routes │
             │  static assets  │        │  Worker logic   │
             └─────────────────┘        └────────┬────────┘
                                                 │
                                                 ▼
                                      ┌─────────────────┐
                                      │  Cloudflare D1  │
                                      │    edge SQLite  │
                                      └─────────────────┘
```

**Why this architecture?**
* ✅ **Stateless** Worker execution
* ✅ **Edge-delivered** frontend assets
* ✅ **Serverless** SQLite database
* ✅ **Same-origin** API and frontend
* ✅ **Native** Cloudflare WAF and TLS integration
* ✅ **Scheduled cleanup** through Worker Cron

---

## 🧱 Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Frontend** | React 19 · TypeScript · Tailwind CSS · Vite |
| **Backend** | Cloudflare Workers · REST API |
| **Database** | Cloudflare D1 (SQLite) · Parameterized queries |
| **Infrastructure** | Cloudflare Workers/Pages · CDN · WAF · Cron |

---

## 🚀 Quick Start

### Prerequisites
* Node.js 18+
* npm 9+
* Wrangler CLI

### Installation

```bash
git clone [https://github.com/your-username/txtli.git](https://github.com/your-username/txtli.git)
cd txtli
npm install
```

### Initialize Local D1
```bash
npm run db:migrate:local
```

### Start Development Servers

**Terminal 1 (Worker):**
```bash
npm run worker:dev
```

**Terminal 2 (Vite):**
```bash
npm run dev
```

| Service | URL |
| :--- | :--- |
| **Frontend (HMR)** | `http://localhost:5173` |
| **Worker (Full-stack)** | `http://localhost:8787` |

### Testing
```bash
npm test
# Watch mode:
npm run test:watch
```

---

## 📂 Project Structure

```text
txtli/
│
├── src/
│   ├── components/          # UI components
│   ├── pages/               # Page components
│   ├── hooks/               # Custom React hooks
│   ├── lib/                 # API client, utilities
│   ├── config/              # App configuration
│   ├── App.tsx              # Router setup
│   └── main.tsx             # Entry point
│
├── worker/
│   ├── routes/              # API route handlers
│   ├── services/            # Business logic
│   ├── utils/               # Validation, response helpers
│   ├── config.ts            # Server config
│   ├── types.ts             # TypeScript types
│   └── index.ts             # Worker entry point
│
├── migrations/              # D1 database migrations
├── public/                  # Static assets
├── wrangler.toml            # Cloudflare Workers config
├── vite.config.ts           # Vite build config
└── package.json
```

---

## ☁️ Production Deployment

<details>
<summary><strong>1 · Create the D1 database</strong></summary>

```bash
npx wrangler d1 create pastedrop-db
```
*Copy the returned database ID into `wrangler.toml`:*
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
*Builds the frontend with Vite and deploys the Worker and static assets together.*
</details>

<details>
<summary><strong>4 · Add a custom domain</strong></summary>

Cloudflare Dashboard → Workers & Pages → your Worker → Settings → Triggers → Custom Domains. *(HTTPS is configured automatically)*
</details>

<details>
<summary><strong>5 · Configure rate limiting</strong></summary>

Use Cloudflare's native WAF rate limiting in production. *(Dashboard → Security → WAF → Rate limiting rules)*

| Endpoint | Method | Limit | Action |
| :--- | :--- | :--- | :--- |
| `/api/pastes` | POST | 10/min/IP | Block (429) |
| `/api/pastes/*/unlock` | POST | 5/min/IP | Block (429) |
</details>

<details>
<summary><strong>6 · Scheduled cleanup</strong></summary>

A cron trigger (`0 * * * *`, hourly) deletes expired pastes automatically.
</details>

---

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
**Response: `201 Created`**
```json
{
  "id": "a8Kx92mP",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}
```

### Fetch a paste
```http
GET /api/pastes/:id
```
**Response: `200 OK`**
```json
{
  "id": "a8Kx92mP",
  "content": "Hello world",
  "createdAt": "2025-09-02T11:30:00.000Z",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}
```

### Error Codes
| Status | Meaning | Status | Meaning |
| :--- | :--- | :--- | :--- |
| **400** | Invalid request | **413** | Content too large |
| **404** | Paste not found | **429** | Rate limited |
| **410** | Paste expired | **500** | Internal server error |

---

## 🔐 Security

*Security is a backend responsibility here, not a UI afterthought.*

* **XSS-safe** — Content is stored and rendered as plain text; React's default escaping prevents HTML injection.
* **Validated inputs** — Content, expiration, and ID are checked server-side before database operations.
* **Injection-safe** — D1 queries use parameterized bindings.
* **Security headers** — CSP, HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, and Permissions-Policy.
* **No leaky errors** — Stack traces and internal implementation details are not returned to clients.
* **Size-capped** — 1 MiB maximum per paste, enforced server-side.
* **Secure IDs** — Cryptographically random 8-character Base62 IDs.

### 🔑 Password-protected pastes

| Guarantee | Implementation |
| :--- | :--- |
| **Hashing** | PBKDF2-HMAC-SHA-256, 100,000 iterations, unique 16-byte salt |
| **No plaintext storage** | Password is never stored in the database, localStorage, or cookies |
| **No URL leakage** | Password is never included in the URL |
| **No QR leakage** | Password is never included in QR data |
| **No API leakage** | Password hash/salt is not returned by the API |
| **Server-enforced** | Content remains withheld until `/unlock` successfully validates the password |
| **Brute-force defense** | Recommended WAF rule: 5 attempts/min/IP |

---

## 📈 Scale & Load Testing

Txtli is designed around Cloudflare's edge infrastructure.

### Load Testing Commands
*Run load tests against a staging deployment, not production.*

```bash
# Baseline
hey -n 1000 -c 50 [https://staging.example.com/](https://staging.example.com/)

# CREATE stress
hey -n 5000 -c 100 -m POST \
  -H "Content-Type: application/json" \
  -d '{"content":"test","expiration":"10m"}' \
  [https://staging.example.com/api/pastes](https://staging.example.com/api/pastes)

# GET stress
hey -n 10000 -c 200 [https://staging.example.com/api/pastes/](https://staging.example.com/api/pastes/){known-id}

# Mixed workload
k6 run --vus 500 --duration 5m load-test.js
```

### Project Test Targets
| Metric | Target | Metric | Target |
| :--- | :--- | :--- | :--- |
| **P50 latency** | < 200ms | **5xx error rate** | < 1% |
| **P95 latency** | < 500ms | **Success rate** | > 99% |
| **P99 latency** | < 1000ms | | |

> **Note:** D1 writes (Primary-region) and PBKDF2 verification (CPU-bound) are the primary stateful bottlenecks during traffic spikes.

---

## 🗺️ Roadmap

**Sharing**
- [ ] Burn-after-reading
- [ ] Maximum view count
- [ ] Custom slugs
- [ ] Creator-side paste deletion

**Developer Experience**
- [ ] Raw text endpoint (`/raw/:id`)
- [ ] API keys
- [ ] Download as `.txt`
- [ ] Programmatic API access

**Editor Experience & Safety**
- [ ] Markdown preview & Syntax highlighting
- [ ] Abuse reporting & Additional prevention controls

---

## 🤝 Contributing

**Txtli is currently maintained as a private proprietary project.** Source-code access is restricted to authorized collaborators.

If you have authorized access and want to contribute:
```bash
git checkout -b feature/my-feature
# Make your changes
git add .
git commit -m "feat: add my feature"
git push origin feature/my-feature
```

* **Keep changes focused** and follow existing TypeScript conventions.
* **Never expose secrets** or sensitive information.
* **Add tests** and verify the production build before submitting changes.

---

## 🔒 Copyright & Proprietary License

**Copyright © 2026 Prince Agrawal. All rights reserved.**

**Txtli is proprietary software.** The source code, design, architecture, documentation, branding, and other project materials are the property of the copyright owner.

No permission is granted to:
* ❌ Copy or reproduce the source code
* ❌ Modify or create derivative works
* ❌ Redistribute the project or its source code
* ❌ Publish or sublicense the project
* ❌ Use the project commercially
* ❌ Repackage or present the project as another product

*(Unless explicit written permission is granted by the copyright owner. This repository is private. Access to the repository does not grant ownership or a license to reuse the project's source code.)*

---

<div align="center">

**⚡ Built for simple, temporary text sharing — powered by the edge.**

⭐ *If you have authorized access and find Txtli useful, consider starring the repo.*

</div>