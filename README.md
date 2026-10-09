<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&height=220&color=gradient&customColorList=12,20,24&text=Txtli&fontSize=78&fontColor=ffffff&fontAlignY=36&animation=fadeIn&desc=Anonymous%20%C2%B7%20Temporary%20%C2%B7%20Fast&descSize=20&descAlignY=58" alt="Txtli banner" width="100%" />

<!-- <a href="https://github.com/Prince7250/txtli"> -->
<a href="https://txtli.in/">
  <img src="https://readme-typing-svg.demolab.com?font=Fira+Code&weight=600&size=22&pause=1200&color=F38020&center=true&vCenter=true&width=640&lines=Write+text.;Pick+an+expiry.;Get+a+link.;It+disappears+on+its+own." alt="Write text. Pick an expiry. Get a link. It disappears on its own." />
</a>

<br/>

**A minimal text-sharing service for the "I just need to send this once" moment.**
*No accounts. No clutter. Just a link.*

<br/>

[![Cloudflare Workers](https://img.shields.io/badge/Edge-Cloudflare%20Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](#-architecture)
[![React](https://img.shields.io/badge/UI-React%2019-61DAFB?style=for-the-badge&logo=react&logoColor=black)](#-tech-stack)
[![TypeScript](https://img.shields.io/badge/Language-TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](#-tech-stack)
[![D1](https://img.shields.io/badge/Database-Cloudflare%20D1-F38020?style=for-the-badge&logo=sqlite&logoColor=white)](#-architecture)
[![License](https://img.shields.io/badge/License-Proprietary-D00000?style=for-the-badge)](#-copyright--proprietary-license)

![Size cap](https://img.shields.io/badge/paste%20limit-1%20MiB-informational?style=flat-square)
![Expiry](https://img.shields.io/badge/expiry-10%20min%20→%2030%20days-success?style=flat-square)
![Hashing](https://img.shields.io/badge/passwords-PBKDF2--SHA256-blueviolet?style=flat-square)
![Signup](https://img.shields.io/badge/signup-none-lightgrey?style=flat-square)

[**🚀 Live Demo**](#) &nbsp;·&nbsp; [**🐞 Report Bug**](#) &nbsp;·&nbsp; [**💡 Request Feature**](#) &nbsp;·&nbsp; [**📡 API Docs**](#-api-reference)

</div>

<br/>

## 📖 Table of Contents

<table>
<tr>
<td valign="top">

- [Why Txtli?](#-why-txtli)
- [How it works](#-how-it-works)
- [Features](#-features)
- [Architecture](#-architecture)
- [Tech stack](#-tech-stack)

</td>
<td valign="top">

- [Quick start](#-quick-start)
- [Project structure](#-project-structure)
- [Production deployment](#-production-deployment)
- [API reference](#-api-reference)
- [Security](#-security)

</td>
<td valign="top">

- [Performance & load testing](#-performance--load-testing)
- [Roadmap](#-roadmap)
- [Contributing](#-contributing)
- [License](#-copyright--proprietary-license)

</td>
</tr>
</table>

---

## 📌 Why Txtli?

> Most text-sharing tools make you sign up, keep everything forever, or bury a simple paste box under a dashboard you never asked for.

**Txtli does exactly one thing:** it turns text into a temporary link, instantly.

|  | Typical paste tools | **Txtli** |
| :--- | :---: | :---: |
| Account required | ✅ Often | ❌ Never |
| Content lives forever | ✅ Usually | ❌ Self-destructs |
| Password protection | ⚠️ Sometimes | ✅ Server-enforced |
| Cluttered UI | ✅ Yes | ❌ One box, one button |
| Global edge delivery | ⚠️ Rarely | ✅ Cloudflare network |

---

## 🔄 How it works

```mermaid
flowchart LR
    A([✍️ Write text]) --> B([⏳ Pick expiration])
    B --> C([🔐 Optional password])
    C --> D([🔗 Get a link])
    D --> E([📤 Share it])
    E --> F([🧹 Auto-deleted on expiry])

    style A fill:#1e293b,stroke:#F38020,color:#fff
    style D fill:#F38020,stroke:#F38020,color:#fff
    style F fill:#1e293b,stroke:#ef4444,color:#fff
```

---

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### ⚡ Instant sharing
Paste text and get a shareable link in seconds.

### ⏳ Flexible expiration
From **10 minutes to 30 days**, or never.

### 👤 Zero signup
No account needed for basic sharing.

### 📱 Fully responsive
Designed for desktop, tablet, and mobile.

### 🧹 Self-cleaning
Expired pastes are removed automatically by an hourly cron.

</td>
<td width="50%" valign="top">

### 🔐 Password protection
PBKDF2-hashed, **server-enforced** access control.

### 🛡️ XSS-safe by design
Content is always handled as plain text.

### 🚦 Rate limited
Cloudflare WAF protects the create and unlock endpoints.

### 🌍 Edge-deployed
Runs globally on Cloudflare Workers.

### 📦 1 MiB cap
Server-enforced content size limit.

</td>
</tr>
</table>

---

## 🏗️ Architecture

Txtli is a **single-origin application**: one Cloudflare Worker serves both the API and the frontend. That means no separate frontend/backend origins, no CORS headaches, and a much simpler deployment.

```mermaid
flowchart TD
    U([🌐 Browser]) --> E

    subgraph CF [☁️ Cloudflare]
        E[Edge<br/>CDN · WAF · TLS]
        E --> S[⚛️ React SPA<br/>static assets]
        E --> W[⚙️ Worker<br/>/api/* routes]
        W --> D[(🗄️ D1<br/>edge SQLite)]
        C([⏰ Cron · hourly]) -.->|delete expired| D
    end

    style CF fill:#fff7ed,stroke:#F38020,color:#000
    style E fill:#F38020,stroke:#F38020,color:#fff
    style D fill:#1e293b,stroke:#F38020,color:#fff
```

<details>
<summary><strong>Why this design?</strong></summary>

<br/>

| | Benefit |
| :--- | :--- |
| 🧠 **Stateless** | Worker execution holds no state between requests |
| 🚚 **Edge-delivered** | Frontend assets are served from the nearest location |
| 💾 **Serverless SQLite** | D1 means no database servers to manage |
| 🔗 **Same-origin** | API and frontend share one origin |
| 🛡️ **Native security** | Built-in Cloudflare WAF and TLS |
| 🧹 **Scheduled cleanup** | Worker Cron handles expiry housekeeping |

</details>

---

## 🧱 Tech Stack

| Layer | Technology |
| :--- | :--- |
| 🎨 **Frontend** | ![React](https://img.shields.io/badge/React_19-20232A?style=flat-square&logo=react&logoColor=61DAFB) ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white) ![Tailwind](https://img.shields.io/badge/Tailwind_CSS-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white) ![Vite](https://img.shields.io/badge/Vite-646CFF?style=flat-square&logo=vite&logoColor=white) |
| ⚙️ **Backend** | ![Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white) ![REST](https://img.shields.io/badge/REST_API-009688?style=flat-square) |
| 🗄️ **Database** | ![D1](https://img.shields.io/badge/Cloudflare_D1-F38020?style=flat-square&logo=sqlite&logoColor=white) Parameterized queries |
| 🌍 **Infrastructure** | Workers / Pages · CDN · WAF · Cron Triggers |

---

## 🚀 Quick Start

### Prerequisites

![Node](https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![npm](https://img.shields.io/badge/npm-9%2B-CB3837?style=flat-square&logo=npm&logoColor=white)
![Wrangler](https://img.shields.io/badge/Wrangler-CLI-F38020?style=flat-square&logo=cloudflare&logoColor=white)

### 1 · Install

```bash
git clone https://github.com/Prince7250/txtli.git
cd txtli
npm install
```

### 2 · Initialize the local database

```bash
npm run db:migrate:local
```

### 3 · Start the dev servers

Run these in two terminals:

```bash
# Terminal 1 — Worker
npm run worker:dev
```

```bash
# Terminal 2 — Vite
npm run dev
```

| Service | URL |
| :--- | :--- |
| 🎨 **Frontend (HMR)** | `http://localhost:5173` |
| ⚙️ **Worker (full-stack)** | `http://localhost:8787` |

### 4 · Run tests

```bash
npm test              # single run
npm run test:watch    # watch mode
```

---

## 📂 Project Structure

```text
txtli/
├── src/                     # ⚛️ Frontend
│   ├── components/          #    UI components
│   ├── pages/               #    Page components
│   ├── hooks/               #    Custom React hooks
│   ├── lib/                 #    API client, utilities
│   ├── config/              #    App configuration
│   ├── App.tsx              #    Router setup
│   └── main.tsx             #    Entry point
│
├── worker/                  # ⚙️ Backend
│   ├── routes/              #    API route handlers
│   ├── services/            #    Business logic
│   ├── utils/               #    Validation, response helpers
│   ├── config.ts            #    Server config
│   ├── types.ts             #    TypeScript types
│   └── index.ts             #    Worker entry point
│
├── migrations/              # 🗄️ D1 database migrations
├── public/                  # 🖼️ Static assets
├── wrangler.toml            # ☁️ Cloudflare Workers config
├── vite.config.ts           # 🔧 Vite build config
└── package.json
```

---

## ☁️ Production Deployment

<details>
<summary><strong>1 · Create the D1 database</strong></summary>

<br/>

```bash
npx wrangler d1 create txtli-db
```

Copy the returned database ID into `wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "txtli-db"
database_id = "YOUR_DATABASE_ID"
```

</details>

<details>
<summary><strong>2 · Apply migrations</strong></summary>

<br/>

```bash
npm run db:migrate:prod
```

</details>

<details>
<summary><strong>3 · Build & deploy</strong></summary>

<br/>

```bash
npm run deploy
```

Builds the frontend with Vite and deploys the Worker and static assets together.

</details>

<details>
<summary><strong>4 · Add a custom domain</strong></summary>

<br/>

**Cloudflare Dashboard → Workers & Pages → your Worker → Settings → Triggers → Custom Domains.**
HTTPS is configured automatically.

</details>

<details>
<summary><strong>5 · Configure rate limiting</strong></summary>

<br/>

Use Cloudflare's native WAF rate limiting in production:
**Dashboard → Security → WAF → Rate limiting rules**

| Endpoint | Method | Limit | Action |
| :--- | :---: | :---: | :---: |
| `/api/pastes` | `POST` | 10 / min / IP | 🚫 Block (429) |
| `/api/pastes/*/unlock` | `POST` | 5 / min / IP | 🚫 Block (429) |

</details>

<details>
<summary><strong>6 · Scheduled cleanup</strong></summary>

<br/>

A cron trigger (`0 * * * *`, hourly) deletes expired pastes automatically.

</details>

---

## 📡 API Reference

**Base path:** `/api` &nbsp;·&nbsp; **Format:** JSON

| Method | Endpoint | Description |
| :---: | :--- | :--- |
| ![POST](https://img.shields.io/badge/POST-49cc90?style=flat-square) | `/api/pastes` | Create a paste |
| ![GET](https://img.shields.io/badge/GET-61affe?style=flat-square) | `/api/pastes/:id` | Fetch a paste |
| ![POST](https://img.shields.io/badge/POST-49cc90?style=flat-square) | `/api/pastes/:id/unlock` | Unlock a password-protected paste |

### Create a paste

```bash
curl -X POST https://YOUR_DOMAIN/api/pastes \
  -H "Content-Type: application/json" \
  -d '{"content": "Hello world", "expiration": "1d"}'
```

**`201 Created`**

```json
{
  "id": "a8Kx92mP",
  "expiresAt": "2026-09-03T11:30:00.000Z"
}
```

### Fetch a paste

```bash
curl https://YOUR_DOMAIN/api/pastes/a8Kx92mP
```

**`200 OK`**

```json
{
  "id": "a8Kx92mP",
  "content": "Hello world",
  "createdAt": "2026-09-02T11:30:00.000Z",
  "expiresAt": "2026-09-03T11:30:00.000Z"
}
```

### Unlock a protected paste

<!-- TODO: verify request body and response codes against worker/routes -->

```bash
curl -X POST https://YOUR_DOMAIN/api/pastes/a8Kx92mP/unlock \
  -H "Content-Type: application/json" \
  -d '{"password": "correct horse battery staple"}'
```

Content stays withheld until the password is validated server-side.

### Error codes

| Status | Meaning | | Status | Meaning |
| :---: | :--- | :---: | :---: | :--- |
| `400` | Invalid request | | `413` | Content too large |
| `404` | Paste not found | | `429` | Rate limited |
| `410` | Paste expired | | `500` | Internal server error |

---

## 🔐 Security

> **Security is a backend responsibility here, not a UI afterthought.**

<table>
<tr>
<td width="50%" valign="top">

#### 🧼 Input & output

- **XSS-safe** — content is stored and rendered as plain text; React's default escaping prevents HTML injection
- **Validated inputs** — content, expiration, and ID are checked server-side before any database operation
- **Injection-safe** — D1 queries use parameterized bindings
- **Size-capped** — 1 MiB max per paste, enforced server-side

</td>
<td width="50%" valign="top">

#### 🛡️ Platform & transport

- **Security headers** — CSP, HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`
- **No leaky errors** — no stack traces or internals returned to clients
- **Secure IDs** — cryptographically random 8-character Base62
- **Rate limiting** — Cloudflare WAF on create and unlock

</td>
</tr>
</table>

### 🔑 Password-protected pastes

```mermaid
sequenceDiagram
    autonumber
    participant B as 🌐 Browser
    participant W as ⚙️ Worker
    participant D as 🗄️ D1

    B->>W: POST /api/pastes/:id/unlock
    W->>D: Fetch salt + hash
    D-->>W: salt, hash
    W->>W: PBKDF2-HMAC-SHA-256 (100k iterations)
    alt password matches
        W-->>B: Paste content
    else password wrong
        W-->>B: Access denied (content withheld)
    end
```

| Guarantee | Implementation |
| :--- | :--- |
| 🔒 **Hashing** | PBKDF2-HMAC-SHA-256 · 100,000 iterations · unique 16-byte salt |
| 🚫 **No plaintext storage** | Never stored in the database, localStorage, or cookies |
| 🔗 **No URL leakage** | Password is never part of the URL |
| 📷 **No QR leakage** | Password is never included in QR data |
| 📤 **No API leakage** | Hash and salt are never returned by the API |
| 🛂 **Server-enforced** | Content stays withheld until `/unlock` validates the password |
| 🧱 **Brute-force defense** | Recommended WAF rule: 5 attempts / min / IP |

---

## 📈 Performance & Load Testing

Txtli is designed around Cloudflare's edge infrastructure.

### 🎯 Targets

| Metric | Target | | Metric | Target |
| :--- | :---: | :---: | :--- | :---: |
| **P50 latency** | `< 200 ms` | | **5xx error rate** | `< 1%` |
| **P95 latency** | `< 500 ms` | | **Success rate** | `> 99%` |
| **P99 latency** | `< 1000 ms` | | | |

> [!NOTE]
> D1 writes (primary region) and PBKDF2 verification (CPU-bound) are the main stateful bottlenecks during traffic spikes.

<details>
<summary><strong>🧪 Load-testing commands</strong></summary>

<br/>

> [!WARNING]
> Run load tests against a **staging** deployment, never production.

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

</details>

---

## 🗺️ Roadmap

| Track | Feature | Status |
| :--- | :--- | :---: |
| 🔗 **Sharing** | Burn-after-reading | ![planned](https://img.shields.io/badge/-planned-blue?style=flat-square) |
| | Maximum view count | ![planned](https://img.shields.io/badge/-planned-blue?style=flat-square) |
| | Custom slugs | ![planned](https://img.shields.io/badge/-planned-blue?style=flat-square) |
| | Creator-side paste deletion | ![planned](https://img.shields.io/badge/-planned-blue?style=flat-square) |
| 🧑‍💻 **Developer experience** | Raw text endpoint (`/raw/:id`) | ![planned](https://img.shields.io/badge/-planned-blue?style=flat-square) |
| | API keys & programmatic access | ![planned](https://img.shields.io/badge/-planned-blue?style=flat-square) |
| | Download as `.txt` | ![planned](https://img.shields.io/badge/-planned-blue?style=flat-square) |
| ✏️ **Editor & safety** | Markdown preview & syntax highlighting | ![planned](https://img.shields.io/badge/-planned-blue?style=flat-square) |
| | Abuse reporting & prevention controls | ![planned](https://img.shields.io/badge/-planned-blue?style=flat-square) |

---

## 🤝 Contributing

> [!IMPORTANT]
> **Txtli is a private, proprietary project.** Source access is restricted to authorized collaborators.

If you have authorized access:

```bash
git checkout -b feature/my-feature
# make your changes
git add .
git commit -m "feat: add my feature"
git push origin feature/my-feature
```

- ✅ Keep changes focused and follow existing TypeScript conventions
- ✅ Add tests and verify the production build before submitting
- 🚫 Never expose secrets or sensitive information

---

## 🔒 Copyright & Proprietary License

**Copyright © 2026 Prince Agrawal. All rights reserved.**

Txtli is proprietary software. The source code, design, architecture, documentation, branding, and other project materials are the property of the copyright owner.

**No permission is granted to:**

| | |
| :--- | :--- |
| ❌ | Copy or reproduce the source code |
| ❌ | Modify or create derivative works |
| ❌ | Redistribute the project or its source code |
| ❌ | Publish or sublicense the project |
| ❌ | Use the project commercially |
| ❌ | Repackage or present the project as another product |

*Unless explicit written permission is granted by the copyright owner. This repository is private, and access to it does not grant ownership or a license to reuse the source code.*

---

<div align="center">

**⚡ Built for simple, temporary text sharing, powered by the edge.**

<sub>Made with ☕ by <a href="https://github.com/Prince7250">Prince Agrawal</a></sub>

<img src="https://capsule-render.vercel.app/api?type=waving&height=120&color=gradient&customColorList=12,20,24&section=footer" alt="" width="100%" />

</div>