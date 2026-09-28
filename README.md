<div align="center">

⚡ Txtli

Anonymous. Temporary. Fast.

A minimal text-sharing service for the "I just need to send this once" moment.

No accounts. No clutter. Just a link.

<p>







</p>

Live Demo · Report Bug · Request Feature

</div>

<br>

📌 Why Txtli?

Most text-sharing tools ask you to sign up, keep everything forever, or bury a simple paste box under a dashboard you don't need.

Txtli does one thing: create a temporary text link and share it, instantly.

Write text  →  Pick expiration  →  Get a link  →  It disappears on its own

<br>

✨ Features





⚡ Instant sharing

Paste text and create a shareable link

🔐 Password protection

PBKDF2-hashed, server-enforced access control

⏳ Flexible expiration

10 minutes to 30 days, or never

🛡️ XSS-safe by design

Content is always handled as plain text

👤 Zero signup

No account required for basic sharing

🚦 Rate limited

Cloudflare WAF can protect creation and unlock endpoints

🌍 Edge-deployed

Runs on Cloudflare Workers

📦 1 MiB cap

Server-enforced content size limit

📱 Responsive

Designed for desktop, tablet, and mobile

🧹 Self-cleaning

Expired pastes are removed automatically

<br>

🏗️ Architecture

Txtli runs as a single-origin application: one Cloudflare Worker serves the API and the frontend, keeping the deployment simple and avoiding a separate frontend/backend origin.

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
                                      │   edge SQLite   │
                                      └─────────────────┘

Why this architecture?

Stateless Worker execution

Edge-delivered frontend assets

Serverless SQLite database

Same-origin API and frontend

Cloudflare WAF and TLS integration

Scheduled cleanup through Worker Cron

<br>

🧱 Tech Stack

Layer

Technology

Frontend

React 19 · TypeScript · Tailwind CSS · Vite

Backend

Cloudflare Workers · REST API

Database

Cloudflare D1 (SQLite) · parameterized queries

Infrastructure

Cloudflare Workers/Pages · CDN · WAF · Cron

<br>

🚀 Quick Start

Prerequisites

Node.js 18+

npm 9+

Wrangler CLI

Installation

git clone https://github.com/your-username/txtli.git
cd txtli
npm install

Initialize local D1

npm run db:migrate:local

Start the Worker

Terminal 1:

npm run worker:dev

Start Vite

Terminal 2:

npm run dev

Service

URL

Frontend (HMR)

http://localhost:5173

Worker (full-stack)

http://localhost:8787

Run tests

npm test

Watch mode:

npm run test:watch

<br>

📂 Project Structure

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
│   ├── config.ts             # Server config
│   ├── types.ts              # TypeScript types
│   └── index.ts              # Worker entry point
│
├── migrations/              # D1 database migrations
├── public/                  # Static assets
├── wrangler.toml            # Cloudflare Workers config
├── vite.config.ts           # Vite build config
└── package.json

<br>

☁️ Production Deployment

<details>
<summary><strong>1 · Create the D1 database</strong></summary>

npx wrangler d1 create pastedrop-db

Copy the returned database ID into wrangler.toml:

[[d1_databases]]
binding = "DB"
database_name = "pastedrop-db"
database_id = "YOUR_DATABASE_ID"

</details>

<details>
<summary><strong>2 · Apply migrations</strong></summary>

npm run db:migrate:prod

</details>

<details>
<summary><strong>3 · Build & deploy</strong></summary>

npm run deploy

Builds the frontend with Vite and deploys the Worker and static assets together.

</details>

<details>
<summary><strong>4 · Add a custom domain</strong></summary>

Cloudflare Dashboard → Workers & Pages → your Worker → Settings → Triggers → Custom Domains.

HTTPS is configured automatically by Cloudflare.

</details>

<details>
<summary><strong>5 · Configure rate limiting</strong></summary>

Use Cloudflare's native WAF rate limiting in production.

Dashboard → Security → WAF → Rate limiting rules

Endpoint

Method

Limit

Action

/api/pastes

POST

10/min/IP

Block (429)

/api/pastes/*/unlock

POST

5/min/IP

Block (429)

</details>

<details>
<summary><strong>6 · Scheduled cleanup</strong></summary>

A cron trigger (0 * * * *, hourly) deletes expired pastes automatically.

</details>

<br>

📡 API Reference

Create a paste

POST /api/pastes
Content-Type: application/json

{
  "content": "Hello world",
  "expiration": "1d"
}

Response:

201 Created

{
  "id": "a8Kx92mP",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}

Fetch a paste

GET /api/pastes/:id

Response:

200 OK

{
  "id": "a8Kx92mP",
  "content": "Hello world",
  "createdAt": "2025-09-02T11:30:00.000Z",
  "expiresAt": "2025-09-03T11:30:00.000Z"
}

Expiration values

10m
1h
6h
12h
1d
3d
7d
30d
never

Error codes

Status

Meaning

400

Invalid request

404

Paste not found

410

Paste expired

413

Content too large

429

Rate limited

500

Internal server error

<br>

🔐 Security

Security is a backend responsibility here, not a UI afterthought.

XSS-safe — content is stored and rendered as plain text; React's default escaping prevents HTML injection

Validated inputs — content, expiration, and ID are checked server-side before database operations

Injection-safe — D1 queries use parameterized bindings

Security headers — CSP, HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, and Permissions-Policy

No leaky errors — stack traces and internal implementation details are not returned to clients

Size-capped — 1 MiB maximum per paste, enforced server-side

Secure IDs — cryptographically random 8-character Base62 IDs

🔑 Password-protected pastes

Guarantee

Implementation

Hashing

PBKDF2-HMAC-SHA-256, 100,000 iterations, unique 16-byte salt

No plaintext storage

Password is never stored in the database, localStorage, or cookies

No URL leakage

Password is never included in the URL

No QR leakage

Password is never included in QR data

No API leakage

Password hash/salt is not returned by the API

Server-enforced

Content remains withheld until /unlock successfully validates the password

Brute-force defense

Recommended WAF rule: 5 attempts/min/IP

<br>

⏳ Expiration & Automatic Cleanup

Supported expiration values:

10 minutes
1 hour
6 hours
12 hours
1 day
3 days
7 days
30 days
Never

Expired pastes are removed automatically through a scheduled Worker Cron job that runs hourly.

<br>

📈 Scale & Load Testing

Txtli is designed around Cloudflare's edge infrastructure.

                   Users
                     │
                     ▼
          ┌──────────────────────┐
          │   Cloudflare Edge    │
          │    CDN + WAF + TLS   │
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

Scaling characteristics

Component

Scaling model

Consideration

Static assets

Cloudflare CDN

Edge cached

Worker compute

Auto-scaled

Stateless execution

D1 reads

Edge read replicas

Designed for read-heavy workloads

D1 writes

Primary-region writes

Potential bottleneck under heavy write load

Password unlock

CPU-bound

PBKDF2 adds verification cost

Load testing

Run load tests against a staging deployment, not production.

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

Project test targets

Metric

Target

P50 latency

< 200ms

P95 latency

< 500ms

P99 latency

< 1000ms

5xx error rate

< 1%

Success rate

> 99%

These are project testing targets, not guarantees of production performance.

When to scale up

If testing shows D1 write limits being reached, sustained high latency, or elevated error rates, potential next steps include:

Move to the appropriate D1/Workers plan

Shorten default expiration to accelerate cleanup

Add Cloudflare KV for caching suitable non-protected reads

Consider Durable Objects for write partitioning

Known bottlenecks

D1 writes are the primary stateful component and should be monitored during traffic spikes.

PBKDF2 password verification consumes additional Worker CPU and should remain protected by rate limiting.

Cleanup runs hourly, so expired records can remain until the next scheduled cleanup run.

<br>

🗺️ Roadmap

Sharing

Burn-after-reading

Maximum view count

Custom slugs

Creator-side paste deletion

Developer Experience

Raw text endpoint (/raw/:id)

API keys

Download as .txt

Programmatic API access

Editor Experience

Markdown preview

Syntax highlighting

Safety

Abuse reporting

Additional abuse-prevention controls

<br>

🤝 Contributing

Txtli is currently maintained as a private proprietary project.

Source-code access is restricted to authorized collaborators.

If you have authorized access and want to contribute:

git checkout -b feature/my-feature

# Make your changes

git add .

git commit -m "feat: add my feature"

git push origin feature/my-feature

Before submitting changes:

Keep changes focused

Follow the existing TypeScript conventions

Add tests for new behavior

Verify the production build

Never expose secrets or sensitive information

Update documentation when behavior changes

<br>

🔒 Copyright & Proprietary License

Copyright © 2026 Prince Agrawal. All rights reserved.

Txtli is proprietary software.

The source code, design, architecture, documentation, branding, and other project materials are the property of the copyright owner.

No permission is granted to:

Copy or reproduce the source code

Modify or create derivative works

Redistribute the project or its source code

Publish the source code

Sublicense the project

Use the project commercially

Repackage or present the project as another product

unless explicit written permission is granted by the copyright owner.

This repository is private. Access to the repository does not grant ownership or a license to reuse the project's source code.

<br>

<div align="center">

⚡ Built for simple, temporary text sharing — powered by the edge.

⭐ If you have authorized access and find Txtli useful, consider starring the repo.

</div>