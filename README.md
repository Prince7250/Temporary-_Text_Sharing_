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

## Future Improvements

The architecture supports adding these features without major refactoring:

- Password-protected pastes
- Burn-after-reading (single view)
- Maximum view count
- Custom slugs
- QR code generation
- Markdown preview
- Syntax highlighting
- Raw text endpoint (`/raw/:id`)
- Download as `.txt`
- API keys for programmatic access
- Optional paste title
- Custom expiration times
- Paste deletion by creator
- Abuse reporting

## License

MIT

## Password-Protected Pastes

Password-protected pastes add an additional access-control layer to your text.

- **Security model**: The creator can optionally provide a password. If a paste is protected, anyone with the link must enter the password to unlock the content.
- **Passwords are hashed**: We use PBKDF2 with HMAC-SHA-256 (100,000 iterations) and a unique 16-byte random salt per paste to securely hash passwords.
- **No plaintext storage**: The plaintext password is never stored in the database, localStorage, or cookies.
- **No leakage**: The password is never included in the URL, never included in the QR code, and the password hash/salt is never returned by the API.
- **Server enforced**: The server drops the content from the response payload entirely until a successful \/unlock\ API request validates the password.
- **Rate limiting recommendation**: We strongly recommend configuring Cloudflare WAF rate limiting for \POST /api/pastes/*/unlock\ to prevent brute-force guessing attacks (e.g., limit to 5 attempts per minute per IP).

