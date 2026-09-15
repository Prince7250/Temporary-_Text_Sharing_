# PasteDrop Launch Checklist

### BEFORE DOMAIN
- [x] Security audit (Streaming body parser, CORS locked down)
- [x] Tests (47/47 passing)
- [x] Build (Frontend builds successfully)
- [x] Extension build (16/32/48/128 PNGs compiled, manifest mapped to env)
- [x] Staging smoke (All endpoints 200/401/410 exactly as expected)
- [x] Staging load testing (Documented in `PRODUCTION_READINESS.md`)
- [x] Configuration verified (All hardcoded `workers.dev` removed)
- [x] No production secrets exposed

### AFTER DOMAIN PURCHASE
- [ ] Domain added to Cloudflare
- [ ] Worker Custom Domain connected
- [ ] HTTPS working
- [ ] `VITE_EXTENSION_API_BASE_URL` updated in `.env.production`
- [ ] Frontend deployed (`npm run deploy`)
- [ ] Paste creation tested
- [ ] Paste reading tested
- [ ] Password tested
- [ ] View limits tested
- [ ] Expiration tested
- [ ] QR tested
- [ ] Extension rebuilt (`npm run build:extension`)
- [ ] Extension tested

### BEFORE PUBLIC LAUNCH
- [ ] WAF create rule (`POST /api/pastes` -> 10 req/min/IP)
- [ ] WAF unlock rule (`POST /unlock` -> 5 req/min/IP)
- [ ] Monitoring enabled (Cloudflare Worker metrics)
- [ ] Production smoke test (Safe synthetic pastes)
- [ ] Error monitoring checked
- [ ] Free-plan usage limits understood (10K daily users max safely)

### AFTER LAUNCH
- [ ] Start with small traffic
- [ ] Monitor Worker requests (limit: 100K/day)
- [ ] Monitor D1 reads (limit: 5M/day)
- [ ] Monitor D1 writes (limit: 100K/day)
- [ ] Monitor errors
- [ ] Monitor latency
- [ ] Increase traffic gradually
