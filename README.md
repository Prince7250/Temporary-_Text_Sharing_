<div align="center">

# Txtli

### Simple. Private. Temporary.

Anonymous temporary text sharing with controlled access and expiration.

[**Visit Txtli**](https://txtli.in) &nbsp;·&nbsp; [Features](#key-features) &nbsp;·&nbsp; [Architecture](#architecture) &nbsp;·&nbsp; [Security](#security) &nbsp;·&nbsp; [API](#api-reference)

<br/>

[![Website](https://img.shields.io/badge/Website-txtli.in-F38020?style=flat-square)](https://txtli.in)
[![React](https://img.shields.io/badge/React_19-20232A?style=flat-square&logo=react&logoColor=61DAFB)](#technology-stack)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](#technology-stack)
[![Tailwind](https://img.shields.io/badge/Tailwind_CSS-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white)](#technology-stack)
[![Vite](https://img.shields.io/badge/Vite-646CFF?style=flat-square&logo=vite&logoColor=white)](#technology-stack)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white)](#architecture)
[![License](https://img.shields.io/badge/License-Proprietary-D00000?style=flat-square)](#license)

</div>

> [!NOTE]
> **Before publishing:** this README was written from the project owner's notes, not from a line-by-line audit of the code. Every statement that still needs checking is marked **Maintainer to confirm**. Search for that phrase, resolve each one against the repository, then delete the markers.

---

## Table of contents

1. [What is Txtli?](#what-is-txtli)
2. [Key features](#key-features)
3. [Quick start](#quick-start)
4. [Technology stack](#technology-stack)
5. [Architecture](#architecture)
6. [Database and consistency](#database-and-consistency)
7. [Security](#security)
8. [API reference](#api-reference)
9. [Repository structure](#repository-structure)
10. [Local development](#local-development)
11. [Testing](#testing)
12. [Deployment](#deployment)
13. [Disaster recovery and production readiness](#disaster-recovery-and-production-readiness)
14. [Privacy and data lifecycle](#privacy-and-data-lifecycle)
15. [Known limitations](#known-limitations)
16. [Roadmap](#roadmap)
17. [Contributing](#contributing)
18. [License](#license)
19. [Security reporting](#security-reporting)

---

## What is Txtli?

Most text-sharing tools ask you to sign up, keep everything forever, or bury a simple paste box under a dashboard you do not need.

Txtli does one thing: turn text into a temporary link.

**Write text → choose an expiration → get a link → it expires on its own.**

It runs as a single Cloudflare Worker that serves both the API and the React frontend, so there is no separate backend origin to manage.

---

## Key features

| Feature | What it does | Why it matters | Status |
| :--- | :--- | :--- | :---: |
| Anonymous pastes | Create a paste with no account | Nothing to sign up for | Documented |
| Shareable links | Each paste gets a random 8-character Base62 ID | Hard to guess, easy to share | Documented |
| Expiration | 10 minutes to 30 days, or never | Content removes itself | Documented |
| Password protection | Optional password, hashed with PBKDF2 | Content withheld until the password is verified server-side | Documented |
| View limits and burn-after-reading | Limit how many times a paste can be opened | Limits exposure of one-time content | **To confirm** |
| QR code generation | Share a link as a QR code | Quick hand-off to a phone | **To confirm** |
| Plain-text only | Content is stored and rendered as text | Removes a whole class of XSS risk | Documented |
| Content encryption | Server-side AES-256-GCM for eligible pastes | Protects stored content at rest | **To confirm** |
| Size cap | 1 MiB per paste, enforced server-side | Keeps the service fast and abuse-resistant | Documented |
| Chrome extension | Manifest V3 extension | Share text without leaving the page | **To confirm** |

> [!IMPORTANT]
> **Maintainer to confirm:** the earlier README listed *burn-after-reading* and *maximum view count* under the roadmap. If they are now implemented, they belong here and should be removed from [Roadmap](#roadmap). Also confirm that QR codes and the Chrome extension ship as described, and where the extension lives in the repository.

---

## Quick start

**Prerequisites:** Node.js 18+, npm 9+, and the [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/).

```bash
git clone https://github.com/Prince7250/txtli.git
cd txtli
npm install
npm run db:migrate:local
```

Then run the Worker and the frontend in two terminals:

```bash
npm run worker:dev   # terminal 1: Worker + API
npm run dev          # terminal 2: Vite dev server
```

| Service | URL |
| :--- | :--- |
| Frontend (HMR) | `http://localhost:5173` |
| Worker (full stack) | `http://localhost:8787` |

> [!IMPORTANT]
> **Maintainer to confirm:** the repository URL above, and that the `package.json` scripts shown here still match.

---

## Technology stack

| Layer | Technology | Responsibility |
| :--- | :--- | :--- |
| Frontend | React 19, TypeScript, Tailwind CSS, Vite | Single-page app and UI |
| Runtime | Cloudflare Workers | API routes and static asset delivery |
| Primary database | Cloudflare D1 (SQLite) | Authoritative paste storage |
| Cryptography | Web Crypto API | Password hashing and content encryption |
| Scheduled jobs | Worker Cron Triggers | Hourly deletion of expired pastes |
| Edge services | Cloudflare CDN, WAF, TLS | Delivery, rate limiting, HTTPS |
| Browser extension | Chrome Manifest V3 | Optional client |

Components that may be present but are **not confirmed as active**:

| Component | Intended role | Status |
| :--- | :--- | :---: |
| PostgreSQL (Supabase) | Standby copy of paste data | To confirm |
| Cloudflare Hyperdrive | Connection path to PostgreSQL | To confirm |
| Cloudflare Queues | Delivery of sync notifications | To confirm |

> [!IMPORTANT]
> **Maintainer to confirm:** which of the three components above are bound in production versus staging versus local only. List only the ones actually used.

---

## Architecture

### High-level

```mermaid
flowchart TD
    U["User browser"] --> E["Cloudflare edge<br/>CDN, WAF, TLS"]
    E --> S["React SPA<br/>static assets"]
    E --> W["Worker<br/>/api/* routes"]
    W --> D[("Cloudflare D1<br/>primary")]
    C["Cron trigger<br/>hourly"] -.->|"delete expired"| D
    W -.->|"unverified"| Q["Queue + outbox"]
    Q -.-> P[("PostgreSQL<br/>standby, unverified")]
```

Solid lines are documented behavior. Dotted lines to the queue and PostgreSQL are unverified. See [Database and consistency](#database-and-consistency).

### Paste lifecycle

```mermaid
flowchart TD
    A["POST /api/pastes"] --> B{"Valid input,<br/>size under 1 MiB?"}
    B -- no --> X1["400 or 413"]
    B -- yes --> C{"Password or<br/>view limit set?"}
    C -- yes --> D["Encrypt content"]
    C -- no --> E["Store plaintext"]
    D --> F["Store in D1 with expiry"]
    E --> F
    F --> G["201: id and expiresAt"]

    H["GET /api/pastes/:id"] --> I{"Exists?"}
    I -- no --> Y1["404"]
    I -- yes --> J{"Expired?"}
    J -- yes --> Y2["410"]
    J -- no --> K{"Password<br/>protected?"}
    K -- yes --> L["Withhold content<br/>until /unlock"]
    K -- no --> M["Apply view limit,<br/>return content"]
```

> [!IMPORTANT]
> **Maintainer to confirm:** this diagram follows the intended behavior from project notes. Check the encryption branch against the policy table in [Content encryption](#content-encryption), and check where the view-limit check happens.

### Password-protected content

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as Worker
    participant D as D1

    B->>W: POST /api/pastes/:id/unlock
    W->>D: Fetch salt, hash, stored content
    D-->>W: Record
    W->>W: PBKDF2-HMAC-SHA-256 verify
    alt Password matches
        W->>W: Decrypt content if encrypted
        W-->>B: Paste content
    else Password wrong
        W-->>B: Access denied, content withheld
    end
```

---

## Database and consistency

> [!WARNING]
> **Status: unverified.** The notes describe D1 as the production primary and PostgreSQL as a standby. Production replication and failover readiness have **not** been approved or verified. Do not read this section as a guarantee that two databases are in sync.

### Intended synchronization design

```mermaid
flowchart LR
    M["D1 mutation"] --> O["sync_outbox row"]
    O --> Q["Queue WAKEUP"]
    SW["Scheduled sweeper"] --> O
    Q --> CN["Consumer"]
    CN --> A["Apply to PostgreSQL"]
    A --> V{"Version and<br/>epoch check"}
    V -- current --> OK["Applied"]
    V -- stale --> R["Rejected"]
    A -- repeated failure --> QU["Quarantine"]
```

Terms used in the design:

| Concept | Meaning |
| :--- | :--- |
| `sync_outbox` | A durable record of a change that still has to reach the standby |
| Queue WAKEUP | A **notification** that work exists. It is not the durable record |
| Sweeper | A scheduled job that finds outbox rows whose notification was missed or failed |
| Version check | Rejects an update older than what the standby already holds |
| Epoch fencing | Rejects events from a previous authority period, for example after a failover |
| Tombstone | A record that a paste was deleted, so deletes are not undone by late updates |
| Quarantine | Holds events that keep failing instead of retrying forever |

The key distinction: a queue WAKEUP can be lost or delayed, while the outbox row is what guarantees the change is not forgotten.

> [!IMPORTANT]
> **Maintainer to confirm, in this order:**
> 1. Is the outbox row written in the **same D1 transaction or batch** as the paste mutation? Atomicity must not be claimed until this is verified in code.
> 2. Which tables exist: `pastes`, `sync_outbox`, `system_state`, tombstones.
> 3. Retry limits, quarantine rules, and tombstone retention.
> 4. Whether any of this runs in production, or only in staging or tests.

### Consistency expectations

Until verified, assume the standby can lag behind D1. Possible issues to analyze and document once confirmed: stale reads from the standby, lost updates if events are dropped or reordered, split-brain if two databases are both treated as authoritative, and incomplete deletion if a tombstone is lost.

---

## Security

### Password hashing

| Property | Value |
| :--- | :--- |
| Algorithm | PBKDF2-HMAC-SHA-256 |
| Iterations | 100,000 |
| Salt | Unique 16-byte random salt per paste |
| Storage | Hash and salt only; the password itself is never stored |

Hashing is one-way. It lets the server check a password, but it cannot recover the password or decrypt anything. It is **not** content encryption.

### Content encryption

Intended design for eligible pastes:

| Property | Value |
| :--- | :--- |
| Algorithm | AES-256-GCM via Web Crypto |
| Key | 32 bytes, held as the Worker secret `APP_ENCRYPTION_KEY` |
| IV | Random 12 bytes per encryption |
| Stored format | `$v1$<base64_iv>$<base64_ciphertext>` |

Intended encryption policy:

| Password | View limit | Content stored as |
| :---: | :---: | :---: |
| Off | Unlimited | Plaintext |
| On | Unlimited | Encrypted |
| Off | Limited | Encrypted |
| On | Limited | Encrypted |

Expiration alone does not trigger encryption.

> [!IMPORTANT]
> **Maintainer to confirm:** that the code matches this table, the exact stored format, key-loading behavior, and what happens when decryption fails.

> [!WARNING]
> **What this encryption is not.**
> - It is server-side encryption. It is **not end-to-end** and **not zero-knowledge**.
> - The Worker can decrypt content because it holds the key.
> - If the key and the ciphertext are both exposed, confidentiality is lost.
> - It does not protect against a fully compromised Worker environment.
> - Existing plaintext records are not encrypted retroactively unless a migration is implemented.
> - Password hashing does not encrypt paste content.

### Application and API controls

| Control | Detail |
| :--- | :--- |
| Input validation | Content, expiration, and ID are validated server-side before any database operation |
| Size limit | 1 MiB per paste, enforced server-side |
| SQL injection | Parameterized D1 bindings |
| XSS | Content is plain text; React's default escaping applies |
| Error responses | Generic; no stack traces or internals |
| Paste IDs | Cryptographically random, 8-character Base62 |
| Security headers | CSP, HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy` |

### Rate limiting

| Layer | Setting | Where configured | Status |
| :--- | :--- | :--- | :---: |
| Cloudflare WAF | `POST /api/pastes`: 10/min/IP, `POST /api/pastes/*/unlock`: 5/min/IP | Cloudflare dashboard | Cannot be verified from the repo |
| Application | Earlier notes mention 5 unlock attempts per 10 seconds, then a 10-second block | Worker code | To confirm |

> [!IMPORTANT]
> **Maintainer to confirm:** the actual application-level values, what it is keyed on, and where counters are stored. An in-memory limiter runs per Worker isolate and is **not** globally enforced. The two layers above also disagree (per minute versus per ten seconds), so decide which is the documented behavior.

### Threat model

| Threat | Mitigation | Remaining limitation |
| :--- | :--- | :--- |
| Link guessing | Random 8-character Base62 IDs | Short IDs are not a substitute for a password on sensitive content |
| Password guessing | PBKDF2 plus rate limiting | Strength depends on the password and on how rate limits are enforced |
| SQL injection | Parameterized queries | None identified |
| Cross-site scripting | Plain-text handling, escaping, CSP | Depends on headers staying correctly configured |
| Malicious content | Size limit, plain-text rendering | No abuse reporting or content scanning yet |
| Abuse and denial of service | WAF rules, size cap | Limits are only as strong as the deployed rules |
| Key compromise | Key held as a Worker secret | A leaked key plus ciphertext exposes encrypted content |
| Cache leakage | Cache-control behavior | **To confirm** |
| Database outage | D1 is primary; standby is planned | Failover is not verified |
| Replication inconsistency | Outbox, version checks, epochs | Not verified in production |
| Incomplete deletion | Hourly expiry cleanup | Backups, replicas, and logs may retain data |

---

## API reference

Base path: `/api`. Requests and responses use JSON.

| Method | Endpoint | Purpose |
| :---: | :--- | :--- |
| `POST` | `/api/pastes` | Create a paste |
| `GET` | `/api/pastes/:id` | Fetch a paste |
| `POST` | `/api/pastes/:id/unlock` | Unlock a password-protected paste |

> [!IMPORTANT]
> **Maintainer to confirm:** the field names for password and view limit on create, the unlock request body, and the status codes for a wrong password. Replace the examples below with schemas copied from the route handlers.

### Create a paste

```bash
curl -X POST https://txtli.in/api/pastes \
  -H "Content-Type: application/json" \
  -d '{"content": "Hello world", "expiration": "1d"}'
```

`201 Created`

```json
{
  "id": "a8Kx92mP",
  "expiresAt": "2026-09-03T11:30:00.000Z"
}
```

### Fetch a paste

```bash
curl https://txtli.in/api/pastes/a8Kx92mP
```

`200 OK`

```json
{
  "id": "a8Kx92mP",
  "content": "Hello world",
  "createdAt": "2026-09-02T11:30:00.000Z",
  "expiresAt": "2026-09-03T11:30:00.000Z"
}
```

For password-protected pastes, content is withheld until the unlock request succeeds.

### Unlock a paste

```bash
curl -X POST https://txtli.in/api/pastes/a8Kx92mP/unlock \
  -H "Content-Type: application/json" \
  -d '{"password": "<password>"}'
```

### Error codes

| Status | Meaning | Status | Meaning |
| :---: | :--- | :---: | :--- |
| `400` | Invalid request | `413` | Content too large |
| `404` | Paste not found | `429` | Rate limited |
| `410` | Paste expired | `500` | Internal server error |

Administrative, diagnostic, and recovery routes, if any exist, are intentionally not documented here.

---

## Repository structure

```text
txtli/
├── src/                 # React frontend
│   ├── components/      # UI components
│   ├── pages/           # Page components
│   ├── hooks/           # Custom hooks
│   ├── lib/             # API client, utilities
│   ├── config/          # App configuration
│   ├── App.tsx          # Router setup
│   └── main.tsx         # Entry point
├── worker/              # Cloudflare Worker
│   ├── routes/          # API route handlers
│   ├── services/        # Business logic
│   ├── utils/           # Validation, response helpers
│   ├── config.ts        # Server config
│   ├── types.ts         # Types
│   └── index.ts         # Worker entry point
├── migrations/          # D1 migrations
├── public/              # Static assets
├── wrangler.toml        # Worker configuration
├── vite.config.ts       # Vite configuration
└── package.json
```

> [!IMPORTANT]
> **Maintainer to confirm:** this tree comes from the earlier README. Regenerate it from the real repository, and add the Chrome extension directory, PostgreSQL migrations, and test directories.

---

## Local development

### Environment variables

| Variable | Purpose | Required | Configured in | Sensitive |
| :--- | :--- | :---: | :--- | :---: |
| `APP_ENCRYPTION_KEY` | 32-byte key for content encryption | If encryption is enabled | Worker secret, or local dev vars file | Yes |

> [!IMPORTANT]
> **Maintainer to confirm:** add every other variable and binding the code reads (the D1 binding is named `DB`; add any Hyperdrive, Supabase, or queue bindings that apply). List names only, never values.

Generate a suitable key (never commit a real one):

```bash
openssl rand -base64 32
```

### Commands

| Task | Command |
| :--- | :--- |
| Install | `npm install` |
| Apply local migrations | `npm run db:migrate:local` |
| Worker dev server | `npm run worker:dev` |
| Frontend dev server | `npm run dev` |
| Tests | `npm test` |
| Tests (watch) | `npm run test:watch` |

Type-check, lint, and build commands are not listed because they were not confirmed. Add them from `package.json`.

### Chrome extension

Load it unpacked from `chrome://extensions` with developer mode enabled, pointing at the extension directory.

> [!IMPORTANT]
> **Maintainer to confirm:** the extension directory path and any build step.

### Troubleshooting

| Problem | Check |
| :--- | :--- |
| Frontend loads but API calls fail | Make sure the Worker is running on port 8787 |
| Database errors locally | Re-run `npm run db:migrate:local` |
| Encryption errors | Confirm `APP_ENCRYPTION_KEY` is set and is a valid 32-byte key |

---

## Testing

```bash
npm test
npm run test:watch
```

> [!IMPORTANT]
> **Maintainer to confirm:** the test framework, which areas have tests (encryption, passwords, expiration, view limits, adapters, outbox, recovery), and known coverage gaps. Run the suite and record real results before claiming anything passes.

---

## Deployment

<details>
<summary><strong>Production deployment steps</strong></summary>

<br/>

**1. Create the D1 database**

```bash
npx wrangler d1 create <your-d1-database-name>
```

Add the returned ID to `wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "<your-d1-database-name>"
database_id = "YOUR_DATABASE_ID"
```

**2. Apply migrations**

```bash
npm run db:migrate:prod
```

**3. Build and deploy**

```bash
npm run deploy
```

**4. Custom domain:** Cloudflare Dashboard → Workers & Pages → your Worker → Settings → Triggers → Custom Domains.

**5. Rate limiting:** configure WAF rules as listed under [Rate limiting](#rate-limiting).

**6. Scheduled cleanup:** a cron trigger (`0 * * * *`, hourly) deletes expired pastes.

</details>

> [!IMPORTANT]
> **Maintainer to confirm:** the earlier README used the database name `pastedrop-db`, which looks like a leftover from a previous project name. Use whatever your `wrangler.toml` actually says.
>
> Also document, from your real setup: staging versus production bindings, secrets management, the CI/CD workflow if one exists, rollback steps, and post-deploy checks.

---

## Disaster recovery and production readiness

> [!WARNING]
> Recovery between D1 and PostgreSQL is **not approved or verified for production**. Nothing here promises automatic failover, continuous replication, or zero data loss.

### Maturity

| Capability | Source code | Tested locally | Tested in staging | Verified in production |
| :--- | :---: | :---: | :---: | :---: |
| D1 as primary | To confirm | To confirm | To confirm | To confirm |
| Outbox events | To confirm | To confirm | To confirm | Not verified |
| Queue WAKEUP and sweeper | To confirm | To confirm | To confirm | Not verified |
| Version and epoch checks | To confirm | To confirm | To confirm | Not verified |
| Failover and failback | To confirm | To confirm | To confirm | Not verified |
| Backup and restore | To confirm | To confirm | To confirm | Not verified |

### Readiness checklist

- [ ] Reproducible PostgreSQL migrations
- [ ] Backup and restore validated with a real restore test
- [ ] Failover and failback rehearsed
- [ ] Replication lag monitored
- [ ] Queue retry behavior verified
- [ ] Conflict resolution verified
- [ ] Tombstone retention policy defined and safe to apply
- [ ] Recovery objectives defined
- [ ] Operational alerts in place
- [ ] Production rollout approved

All items are unchecked until verified. Do not remove the standby database or prune tombstones without a verified recovery protocol.

---

## Privacy and data lifecycle

| Topic | Behavior |
| :--- | :--- |
| Accounts | None required |
| Content limit | 1 MiB per paste |
| Expiration | 10 minutes to 30 days, or never; expired pastes are deleted by an hourly cron |
| View limits | To confirm, including burn-after-reading semantics |
| Storage | Plaintext or encrypted, depending on the [policy](#content-encryption) |
| Deletion | Removed from D1 on expiry; copies in the standby, backups, and logs are **not guaranteed** to be removed at the same moment |
| Request metadata | Cloudflare and Worker logs may contain request metadata such as IP address and user agent; retention depends on your configuration |
| Caching | To confirm cache-control behavior per route |

> [!IMPORTANT]
> **Maintainer to confirm:** do not claim that Txtli collects no personal information until you have checked the complete deployed stack, including logs and analytics.

---

## Known limitations

- Server-side encryption only: not end-to-end, not zero-knowledge.
- Database replication and failover are not verified for production.
- Expiry removal is not an instant, guaranteed erase across every copy of the data.
- Rate limiting depends on Cloudflare dashboard rules that live outside this repository.
- No abuse reporting or content scanning yet.
- Passwords protect access, but link-based sharing means anyone with the link and password can read the paste.

No benchmark numbers are published. The latency targets in earlier notes (P50 under 200 ms, P95 under 500 ms) are goals, not measurements.

---

## Roadmap

Future work only. Move items out once implemented.

- [ ] Creator-side paste deletion
- [ ] Custom slugs
- [ ] Raw text endpoint (`/raw/:id`)
- [ ] Download as `.txt`
- [ ] API keys and programmatic access
- [ ] Markdown preview and syntax highlighting
- [ ] Abuse reporting and prevention controls
- [ ] Production-ready replication, backup validation, and recovery drills

---

## Contributing

Txtli is a private, proprietary project. Source access is limited to authorized collaborators.

If you have access, create a focused branch, follow the existing TypeScript conventions, add tests, verify the production build, and never commit secrets.

---

## License

**Copyright © 2026 Prince Agrawal. All rights reserved.**

Txtli is proprietary software. The source code, design, architecture, documentation, branding, and other project materials are the property of the copyright owner. Access to the repository does not grant ownership or a license to reuse it.

No permission is granted to copy, modify, redistribute, publish, sublicense, use commercially, or repackage the project unless the copyright owner gives explicit written permission.

---

## Security reporting

If you find a vulnerability, please report it privately instead of opening a public issue.

> [!IMPORTANT]
> **Maintainer to confirm:** add a verified contact method here, for example `security@your-domain` or a private advisory link, before publishing.

---

<div align="center">

<sub>Built for simple, temporary text sharing on the Cloudflare edge.</sub>

</div>