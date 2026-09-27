# 📝 Txtli

### Anonymous. Temporary. Fast.

**Txtli** is a lightweight, privacy-focused text-sharing service for creating temporary text links without creating an account.

Paste your text → choose an expiration → create a link → share it.

Built on **React + TypeScript + Cloudflare Workers + D1**, Txtli is designed to be fast, minimal, secure, and easy to deploy.

<p align="center">

[![Live](https://img.shields.io/badge/Live-Online-success?style=for-the-badge)](https://txtli.example.com)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge\&logo=react\&logoColor=white)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?style=for-the-badge\&logo=typescript\&logoColor=white)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=for-the-badge\&logo=cloudflare\&logoColor=white)](https://workers.cloudflare.com/)
[![D1](https://img.shields.io/badge/Database-D1-F38020?style=for-the-badge\&logo=cloudflare\&logoColor=white)](https://developers.cloudflare.com/d1/)
[![License](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](#-license)

</p>

<p align="center">
  <strong>Share text without accounts, complicated setup, or unnecessary friction.</strong>
</p>

---

## ✨ Why Txtli?

Most text-sharing tools are either permanent, require authentication, or provide far more functionality than necessary.

Txtli focuses on one thing:

> **Create a temporary text link and share it instantly.**

No account.
No profile.
No complicated dashboard.

Just text.

---

## 🚀 Features

| Feature                    | Description                                                 |
| -------------------------- | ----------------------------------------------------------- |
| ⚡ **Instant Sharing**      | Paste text and create a shareable link in seconds           |
| 🕐 **Expiration Control**  | Automatically expire content from minutes to 30 days        |
| ♾️ **Never Expire**        | Optionally keep a paste without automatic expiration        |
| 🔐 **Password Protection** | Protect sensitive pastes with a password                    |
| 👤 **Anonymous**           | No account or signup required                               |
| 🛡️ **XSS Safe**           | Content is handled and rendered as plain text               |
| 📱 **Responsive UI**       | Works across desktop, tablet, and mobile                    |
| 🌍 **Edge Powered**        | Runs on Cloudflare's global edge infrastructure             |
| 🧹 **Automatic Cleanup**   | Expired pastes are periodically removed                     |
| 🚦 **Rate Limiting**       | Protection against automated abuse and brute-force attempts |
| 📦 **1 MB Paste Limit**    | Server-enforced content size protection                     |

The core application is intentionally minimal while the backend provides production-oriented validation and security controls.

---

## 🎯 How It Works

```text
             ┌──────────────────────┐
             │       Write Text     │
             └──────────┬───────────┘
                        │
                        ▼
             ┌──────────────────────┐
             │  Choose Expiration   │
             └──────────┬───────────┘
                        │
                        ▼
             ┌──────────────────────┐
             │     Create Paste     │
             └──────────┬───────────┘
                        │
                        ▼
             ┌──────────────────────┐
             │   Shareable Link     │
             └──────────┬───────────┘
                        │
                        ▼
             ┌──────────────────────┐
             │      Recipient       │
             └──────────────────────┘
```

No account management is involved in the basic sharing flow.

---

## 🖥️ Architecture

Txtli uses a single-origin architecture where the Cloudflare Worker handles both the frontend assets and API requests.

```text
                         ┌─────────────────┐
                         │     Browser     │
                         └────────┬────────┘
                                  │
                                  ▼
                    ┌─────────────────────────┐
                    │     Cloudflare Edge     │
                    │      CDN / WAF / TLS    │
                    └────────────┬────────────┘
                                 │
                    ┌────────────┴────────────┐
                    │                         │
                    ▼                         ▼
             ┌──────────────┐          ┌──────────────┐
             │ React SPA    │          │ API Routes   │
             │ Static Assets│          │ /api/*       │
             └──────────────┘          └──────┬───────┘
                                              │
                                              ▼
                                      ┌──────────────┐
                                      │ Cloudflare   │
                                      │ Worker       │
                                      └──────┬───────┘
                                             │
                                             ▼
                                      ┌──────────────┐
                                      │ Cloudflare D1│
                                      │   SQLite     │
                                      └──────────────┘
```

### Why this architecture?

* 🌍 Edge-based execution
* ⚡ Low-latency API requests
* 🔄 Stateless Worker architecture
* 🗄️ Serverless SQLite database
* 🔒 Same-origin API and frontend
* 📈 Automatic Worker scaling
* 🧩 Minimal infrastructure

The Worker serves the frontend and `/api/*` routes from the same origin, eliminating the need for frontend CORS configuration.

---

## 🧰 Tech Stack

### Frontend

* **React 19**
* **TypeScript**
* **Vite**
* **Tailwind CSS**

### Backend

* **Cloudflare Workers**
* REST API
* Server-side validation
* Security middleware

### Database

* **Cloudflare D1**
* SQLite
* Parameterized queries

### Infrastructure

* **Cloudflare Pages / Workers**
* Cloudflare CDN
* Cloudflare WAF
* Cloudflare Rate Limiting
* Scheduled Worker Cron

The documented stack is React 19, TypeScript, Tailwind CSS, Vite, Cloudflare Workers, and Cloudflare D1.

---

## 📁 Project Structure

```text
txtli/
│
├── src/
│   ├── components/        # Reusable UI components
│   ├── pages/             # Application pages
│   ├── hooks/             # Custom React hooks
│   ├── lib/               # API clients & utilities
│   ├── config/            # Frontend configuration
│   ├── App.tsx            # Application router
│   └── main.tsx           # Frontend entry point
│
├── worker/
│   ├── routes/             # API route handlers
│   ├── services/           # Business logic
│   ├── utils/              # Validation & response helpers
│   ├── config.ts           # Server configuration
│   ├── types.ts            # Backend types
│   └── index.ts            # Worker entry point
│
├── migrations/             # D1 database migrations
├── public/                 # Static assets
├── wrangler.toml           # Cloudflare configuration
├── vite.config.ts          # Vite configuration
└── package.json
```

---

# 🔐 Security

Security is treated as a backend responsibility—not just a frontend feature.

### XSS Protection

Pastes are stored and rendered as plain text.

React's default escaping prevents HTML injection, and the application does not use `dangerouslySetInnerHTML`.

### Server-Side Validation

Content, expiration values, and paste IDs are validated before database operations are performed.

### SQL Injection Protection

D1 queries use parameterized bindings rather than dynamically constructed SQL.

### Security Headers

The application applies:

* Content Security Policy
* `X-Content-Type-Options`
* HSTS
* `X-Frame-Options`
* Referrer Policy
* Permissions Policy

### Error Handling

Internal database errors, stack traces, and implementation details are never returned to clients.

### Content Limits

Each paste is limited to a maximum of **1 MB**, enforced server-side.

### Secure IDs

Paste IDs use cryptographically random **8-character Base62 identifiers**.

That's approximately:

```text
62⁸ ≈ 218 trillion possible combinations
```

These security measures are documented in the current implementation specification.

---

# 🔒 Password-Protected Pastes

Txtli can optionally protect a paste with a password.

```text
                    Create Paste
                         │
                         ▼
                  Set Password?
                    /       \
                  No         Yes
                  │           │
                  ▼           ▼
              Store Text   Hash Password
                              │
                              ▼
                         Store Hash
                              │
                              ▼
                        Create Link
```

### Password Security

* PBKDF2
* HMAC-SHA-256
* 100,000 iterations
* Unique 16-byte random salt
* Password plaintext is never stored
* Password is not placed in URLs
* Password is not included in QR codes
* Password hash/salt is not exposed through API responses
* Server only returns protected content after successful verification

The current implementation also recommends WAF protection for the unlock endpoint to reduce brute-force attempts.

---

# ⏳ Expiration

Pastes can use the following expiration values:

```text
10 minutes
1 hour
6 hours
12 hours
1 day
3 days
7 days
30 days
Never
```

Expired records are cleaned automatically by a scheduled Worker cron job running hourly.

---

# 🧑‍💻 Local Development

## Prerequisites

```text
Node.js 18+
npm 9+
Wrangler CLI
```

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

## Start Worker

```bash
npm run worker:dev
```

Worker:

```text
http://localhost:8787
```

## Start Frontend

In another terminal:

```bash
npm run dev
```

Frontend:

```text
http://localhost:5173
```

The documented development workflow uses separate Worker and Vite processes, with the frontend proxying `/api` requests to the Worker.

---

# 🧪 Testing

Run the complete test suite:

```bash
npm test
```

Watch mode:

```bash
npm run test:watch
```

---

# ☁️ Production Deployment

Txtli is designed for deployment on Cloudflare Workers with D1.

## 1. Create D1 Database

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

This builds the React application and deploys the Worker together with the static assets.

## 4. Configure Custom Domain

From Cloudflare:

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

Cloudflare automatically handles HTTPS for the custom domain.

---

# 🚦 Production Rate Limiting

For production traffic, use Cloudflare's native WAF Rate Limiting rather than relying on an in-memory Worker limiter.

### Recommended Rules

| Endpoint               | Method | Suggested Limit | Action |
| ---------------------- | -----: | --------------: | ------ |
| `/api/pastes`          |   POST |       10/min/IP | Block  |
| `/api/pastes/*/unlock` |   POST |        5/min/IP | Block  |

These rules provide an additional defense layer against automated creation and password-guessing attempts.

---

# 🔌 API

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

```json
{
  "id": "a8Kx92mP",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}
```

---

## Get Paste

```http
GET /api/pastes/:id
```

### Response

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

The API contract and documented error states are based on the current README specification.

---

# 📊 Production Architecture & Scaling

```text
                    ┌──────────────────────┐
                    │        Users         │
                    └──────────┬───────────┘
                               │
                               ▼
                  ┌─────────────────────────┐
                  │     Cloudflare Edge     │
                  │   CDN + WAF + DDoS      │
                  └────────────┬────────────┘
                               │
                     ┌─────────┴─────────┐
                     │                   │
                     ▼                   ▼
              Static Assets           API
                     │                   │
                     │                   ▼
                     │          ┌───────────────┐
                     │          │ Cloudflare    │
                     │          │ Worker        │
                     │          └───────┬───────┘
                     │                  │
                     │                  ▼
                     │          ┌───────────────┐
                     └─────────►│ D1 Database   │
                                └───────────────┘
```

### Scaling Characteristics

| Component       | Scaling Model            |
| --------------- | ------------------------ |
| Static Assets   | Cloudflare CDN           |
| Worker          | Horizontally auto-scaled |
| D1 Reads        | Edge read replicas       |
| D1 Writes       | Primary-region writes    |
| Password Unlock | CPU-bound PBKDF2         |

The primary architectural bottleneck identified in the current design is D1 write throughput; PBKDF2 also adds CPU cost to password verification.

---

# 📈 Load Testing

Before major launches or advertising campaigns, test against a **staging deployment**.

Example:

```bash
# Baseline
hey -n 1000 -c 50 https://staging.example.com/

# CREATE stress
hey -n 5000 -c 100 -m POST \
  -H "Content-Type: application/json" \
  -d '{"content":"test","expiration":"10m"}' \
  https://staging.example.com/api/pastes

# GET stress
hey -n 10000 -c 200 \
  https://staging.example.com/api/pastes/{known-id}

# Mixed workload
k6 run --vus 500 --duration 5m load-test.js
```

### Target Metrics

| Metric       |     Target |
| ------------ | ---------: |
| P50 latency  |  `< 200ms` |
| P95 latency  |  `< 500ms` |
| P99 latency  | `< 1000ms` |
| 5xx rate     |     `< 1%` |
| Success rate |    `> 99%` |

These are project testing targets, not Cloudflare guarantees.

---

# 📦 Configuration

Application configuration is intentionally centralized.

```text
src/config/app.ts
      │
      ├── Application name
      ├── Maximum paste size
      └── Expiration options

worker/config.ts
      │
      ├── Server limits
      └── ID configuration

wrangler.toml
      │
      ├── D1 binding
      ├── Worker configuration
      └── Cron schedule
```

---

# 🗺️ Roadmap

### Sharing

* [ ] Burn after reading
* [ ] Maximum view count
* [ ] Custom slugs
* [ ] Creator-side paste deletion

### Developer Experience

* [ ] Raw text endpoint
* [ ] API keys
* [ ] Programmatic API access
* [ ] Download as `.txt`

### Editor Experience

* [ ] Markdown preview
* [ ] Syntax highlighting

### Safety

* [ ] Abuse reporting
* [ ] Additional abuse prevention controls

The roadmap is based on the future improvements listed in the current project documentation.

---

# 🤝 Contributing

Contributions are welcome.

```bash
# Fork the repository

# Create your feature branch
git checkout -b feature/my-feature

# Make your changes
git add .

# Commit
git commit -m "feat: add my feature"

# Push
git push origin feature/my-feature
```

Then open a Pull Request.

### Before submitting

* Keep changes focused
* Follow the existing TypeScript conventions
* Add tests for new behavior
* Verify the production build
* Avoid exposing sensitive information
* Update documentation when behavior changes

---

# 📜 License

This project is licensed under the **MIT License**.

---

<div align="center">

### Built for simple, temporary text sharing.

**Txtli** · Anonymous · Temporary · Fast

<br/>

⭐ **If you find Txtli useful, consider giving the repository a star.**

</div>
