<div align="center">

# ⚡ Txtli

### The fastest way to drop text and share a link.

**Anonymous · Temporary · Edge-Powered**

<p>
  <img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Cloudflare Workers">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black" alt="React">
  <img src="https://img.shields.io/badge/TypeScript-Strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/D1-SQLite-F38020?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Cloudflare D1">
  <img src="https://img.shields.io/badge/License-MIT-lightgrey?style=for-the-badge" alt="MIT License">
</p>

<p>
  <a href="#">🌐 Live Demo</a>
  &nbsp;•&nbsp;
  <a href="#">🐛 Report Bug</a>
  &nbsp;•&nbsp;
  <a href="#">💡 Request Feature</a>
</p>

</div>

---

## 📌 What is Txtli?

**Txtli** is a minimal, no-signup text-sharing service for creating temporary, shareable text links.

Paste your text, choose how long it should remain available, and create a link.

```text
Paste text  →  Choose expiration  →  Create link  →  Share  →  Auto-cleanup
```

No account is required for the basic sharing flow.

Txtli is built around a simple idea:

> **Share text without unnecessary friction.**

---

## ✨ Features

| Feature                    | Description                                            |
| -------------------------- | ------------------------------------------------------ |
| ⚡ **Instant Sharing**      | Paste text and create a shareable link                 |
| ⏳ **Expiration Control**   | Keep pastes for 10 minutes to 30 days, or indefinitely |
| 👤 **No Signup**           | No account required for basic sharing                  |
| 🔐 **Password Protection** | Optional password-based access control                 |
| 🛡️ **XSS Protection**     | Content is stored and rendered as plain text           |
| 🌍 **Edge Powered**        | Backend runs on Cloudflare Workers                     |
| 📱 **Responsive**          | Designed for desktop, tablet, and mobile               |
| 🧹 **Automatic Cleanup**   | Expired pastes are removed by scheduled cleanup        |
| 🚦 **Rate Limiting**       | Production protection through Cloudflare WAF           |
| 📦 **1 MB Limit**          | Server-enforced maximum paste size                     |

---

## 🧱 Tech Stack

| Layer          | Technology                                  |
| -------------- | ------------------------------------------- |
| **Frontend**   | React 19 · TypeScript · Tailwind CSS · Vite |
| **Backend**    | Cloudflare Workers                          |
| **Database**   | Cloudflare D1 · SQLite                      |
| **Deployment** | Cloudflare Workers / Pages                  |
| **Security**   | Cloudflare WAF · PBKDF2 · Security Headers  |
| **Scheduling** | Cloudflare Worker Cron                      |

---

## 🏗️ Architecture

```text
                         ┌──────────────────┐
                         │     Browser      │
                         └────────┬─────────┘
                                  │
                                  ▼
                    ┌─────────────────────────┐
                    │     Cloudflare Edge     │
                    │       CDN / WAF         │
                    └────────────┬────────────┘
                                 │
                                 ▼
                    ┌─────────────────────────┐
                    │    Cloudflare Worker    │
                    │                         │
                    │  /api/* → REST API      │
                    │  /*     → React SPA      │
                    └────────────┬────────────┘
                                 │
                                 ▼
                    ┌─────────────────────────┐
                    │     Cloudflare D1        │
                    │         SQLite            │
                    └─────────────────────────┘
```

The Worker serves both the API and frontend from the same origin.

This keeps the deployment architecture simple and avoids requiring a separate frontend/backend origin.

---

# 🔐 Security

Security is enforced primarily on the server rather than relying on frontend behavior.

### XSS Protection

Paste content is treated as plain text and rendered through React's normal escaping behavior.

`dangerouslySetInnerHTML` is not used for paste content.

### Server-Side Validation

The Worker validates:

* Paste content
* Expiration values
* Paste IDs
* Request payloads
* Content size

before performing database operations.

### SQL Injection Protection

D1 queries use parameterized bindings rather than dynamically constructed SQL.

### Security Headers

Responses include security headers such as:

* Content Security Policy
* HSTS
* `X-Content-Type-Options`
* `X-Frame-Options`
* Referrer Policy
* Permissions Policy

### Error Handling

Internal implementation details, database errors, and stack traces are not exposed through API responses.

### Content Size

Each paste is limited to:

```text
1 MiB / 1,048,576 bytes
```

### Secure Paste IDs

Paste IDs use cryptographically random 8-character Base62 identifiers.

```text
62⁸ ≈ 218 trillion possible combinations
```

---

# 🔑 Password-Protected Pastes

Txtli supports optional password protection for individual pastes.

```text
                 Create Paste
                      │
                      ▼
              Password enabled?
                 /          \
               No            Yes
               │              │
               ▼              ▼
          Store paste     Hash password
                              │
                              ▼
                         Store hash
                              │
                              ▼
                         Create link
```

### Password Security

| Protection              | Implementation               |
| ----------------------- | ---------------------------- |
| **Hashing**             | PBKDF2-HMAC-SHA-256          |
| **Iterations**          | 100,000                      |
| **Salt**                | Unique 16-byte random salt   |
| **Plaintext password**  | Never stored                 |
| **URL exposure**        | Password never included      |
| **QR exposure**         | Password never included      |
| **API exposure**        | Hash/salt not returned       |
| **Verification**        | Server-side                  |
| **Brute-force defense** | Cloudflare WAF rate limiting |

For a protected paste, the server does not return the paste content until the password has been successfully verified.

---

# ⏳ Expiration

Supported expiration values:

```text
10m     10 minutes
1h      1 hour
6h      6 hours
12h     12 hours
1d      1 day
3d      3 days
7d      7 days
30d     30 days
never   No automatic expiration
```

Expired pastes are cleaned up automatically through a scheduled Worker cron job.

```text
0 * * * *
```

The cleanup job runs hourly.

---

# 🚀 Quick Start

## Prerequisites

* Node.js 18+
* npm 9+
* Wrangler CLI

## Installation

```bash
git clone https://github.com/your-username/txtli.git

cd txtli

npm install
```

## Initialize Local D1

```bash
npm run db:migrate:local
```

## Start the Worker

```bash
npm run worker:dev
```

Worker:

```text
http://localhost:8787
```

## Start Vite

Open another terminal:

```bash
npm run dev
```

Frontend:

```text
http://localhost:5173
```

### Run Tests

```bash
npm test
```

Watch mode:

```bash
npm run test:watch
```

---

# 📂 Project Structure

```text
txtli/
│
├── src/
│   ├── components/          # Reusable UI components
│   ├── pages/               # Application pages
│   ├── hooks/               # Custom React hooks
│   ├── lib/                 # API client & utilities
│   ├── config/              # Frontend configuration
│   ├── App.tsx              # Router setup
│   └── main.tsx             # Entry point
│
├── worker/
│   ├── routes/              # API route handlers
│   ├── services/            # Business logic
│   ├── utils/               # Validation & response helpers
│   ├── config.ts            # Server configuration
│   ├── types.ts             # TypeScript types
│   └── index.ts             # Worker entry point
│
├── migrations/              # D1 migrations
├── public/                  # Static assets
├── wrangler.toml            # Cloudflare configuration
├── vite.config.ts           # Vite configuration
└── package.json
```

---

# ☁️ Production Deployment

## 1. Create the D1 Database

```bash
npx wrangler d1 create pastedrop-db
```

Copy the generated database ID into `wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "pastedrop-db"
database_id = "YOUR_DATABASE_ID"
```

## 2. Apply Production Migrations

```bash
npm run db:migrate:prod
```

## 3. Build & Deploy

```bash
npm run deploy
```

This builds the frontend and deploys the Worker together with the static assets.

## 4. Add a Custom Domain

From the Cloudflare Dashboard:

```text
Workers & Pages
      ↓
Your Worker
      ↓
Settings
      ↓
Triggers
      ↓
Custom Domains
```

Cloudflare handles HTTPS configuration for the custom domain.

---

# 🚦 Production Rate Limiting

Production rate limiting should use Cloudflare's native WAF rather than the development-only in-memory limiter.

Recommended rules:

| Endpoint               | Method |     Limit | Action |
| ---------------------- | ------ | --------: | ------ |
| `/api/pastes`          | `POST` | 10/min/IP | Block  |
| `/api/pastes/*/unlock` | `POST` |  5/min/IP | Block  |

These rules provide an additional layer of protection against automated paste creation and password-guessing attempts.

---

# 📡 API Reference

## Create Paste

```http
POST /api/pastes
Content-Type: application/json
```

```json
{
  "content": "Hello world",
  "expiration": "1d"
}
```

### Response

```http
201 Created
```

```json
{
  "id": "a8Kx92mP",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}
```

### Expiration Values

```text
10m
1h
6h
12h
1d
3d
7d
30d
never
```

---

## Get Paste

```http
GET /api/pastes/:id
```

### Response

```http
200 OK
```

```json
{
  "id": "a8Kx92mP",
  "content": "Hello world",
  "createdAt": "2025-09-02T11:30:00.000Z",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}
```

---

## API Error Codes

| Status | Meaning               |
| -----: | --------------------- |
|  `400` | Invalid request       |
|  `404` | Paste not found       |
|  `410` | Paste expired         |
|  `413` | Content too large     |
|  `429` | Rate limited          |
|  `500` | Internal server error |

---

# 📈 Scaling & Load Testing

Txtli is designed around Cloudflare's edge infrastructure.

```text
                   Users
                     │
                     ▼
          ┌──────────────────────┐
          │   Cloudflare Edge    │
          │    CDN + WAF + DDoS  │
          └──────────┬───────────┘
                     │
              ┌──────┴──────┐
              │             │
              ▼             ▼
        Static Assets      API
              │             │
              │             ▼
              │      ┌──────────────┐
              │      │    Worker    │
              │      └──────┬───────┘
              │             │
              └─────────────┤
                            ▼
                     ┌──────────────┐
                     │      D1      │
                     └──────────────┘
```

### Scaling Characteristics

| Component       | Scaling Model         | Consideration                               |
| --------------- | --------------------- | ------------------------------------------- |
| Static Assets   | Cloudflare CDN        | Edge cached                                 |
| Worker Compute  | Auto-scaled           | Stateless execution                         |
| D1 Reads        | Edge read replicas    | Designed for read-heavy workloads           |
| D1 Writes       | Primary-region writes | Potential bottleneck under heavy write load |
| Password Unlock | CPU-bound             | PBKDF2 adds verification cost               |

The main stateful component is D1, making write throughput an important metric to monitor under heavy traffic.

---

## 🧪 Load Testing

Load tests should be performed against a **staging deployment**, not production.

### Baseline

```bash
hey -n 1000 -c 50 \
  https://staging.example.com/
```

### Create Stress

```bash
hey -n 5000 -c 100 -m POST \
  -H "Content-Type: application/json" \
  -d '{"content":"test","expiration":"10m"}' \
  https://staging.example.com/api/pastes
```

### Read Stress

```bash
hey -n 10000 -c 200 \
  https://staging.example.com/api/pastes/{known-id}
```

### Mixed Load

```bash
k6 run --vus 500 --duration 5m load-test.js
```

### Project Targets

| Metric         |     Target |
| -------------- | ---------: |
| P50 latency    |  `< 200ms` |
| P95 latency    |  `< 500ms` |
| P99 latency    | `< 1000ms` |
| 5xx error rate |     `< 1%` |
| Success rate   |    `> 99%` |

These are **testing targets**, not guarantees from Cloudflare.

---

# 🔧 Configuration

Application configuration is centralized across the project.

```text
src/config/app.ts
│
├── Application settings
├── Maximum paste size
└── Expiration options

worker/config.ts
│
├── Server-side limits
└── ID configuration

wrangler.toml
│
├── D1 configuration
├── Worker configuration
└── Cron schedule
```

---

# 🗺️ Roadmap

### Sharing

* [ ] Burn-after-reading
* [ ] Maximum view count
* [ ] Custom slugs
* [ ] Creator-side paste deletion

### Developer Experience

* [ ] Raw text endpoint
* [ ] Download as `.txt`
* [ ] API keys
* [ ] Programmatic API access

### Editor

* [ ] Markdown preview
* [ ] Syntax highlighting

### Safety

* [ ] Abuse reporting
* [ ] Additional abuse-prevention controls

---

# 🤝 Contributing

Contributions are welcome.

```bash
git checkout -b feature/my-feature

# Make your changes

git add .

git commit -m "feat: add my feature"

git push origin feature/my-feature
```

Then open a Pull Request.

### Before submitting

* Keep changes focused
* Follow the existing TypeScript conventions
* Add tests for new functionality
* Verify the production build
* Avoid exposing sensitive information
* Update documentation when behavior changes

---

# 📄 License

This project is released under the **MIT License**.

---

<div align="center">

## ⚡ Built for simple, temporary text sharing.

**Txtli · Anonymous · Temporary · Edge-Powered**

<br>

⭐ **If you find Txtli useful, consider giving the repository a star.**

</div>
