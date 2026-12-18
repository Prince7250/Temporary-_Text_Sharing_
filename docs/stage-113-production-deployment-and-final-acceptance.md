# Stage 113 — Production deployment and final acceptance

**17 December 2026. Final verdict: PRODUCTION DEPLOYED — RELEASE ACCEPTANCE FAILED. Stop; separate rollback authorization required before any rollback.**

## Deployment

- Authorized isolated candidate: `C:\Users\agraw\AppData\Local\Temp\stage112-production-candidate-7e23e18ecb0a4ed3a8a50bae7b589cc2`.
- Manifest SHA-256 `82E575B201681073B4A815D2648BEB90C49D5A6FD8EE0980844A64D9A5E60D40`; 265/265 entries matched immediately before deployment. Reviewed bundle SHA-256 `A85EA9036D5DC6C1F538B2BCB2DD44B404AE75FFD1F9A0A5EAEE0059AE15AED5`.
- Preflight: Cloudflare account `4da03c031521d6524f93913f9dc12f54`; Worker `temporary--text-sharing`; version `d24a7116-52e4-469e-ac7b-8fd09d6b771d` at 100%; rollback version retrievable. Required `APP_ENCRYPTION_KEY` present by name. One missing local pinned Wrangler dependency was restored into the isolated candidate's `node_modules` from the unchanged accepted candidate; the 265-file release manifest remained unchanged.
- Exact one-time command, in the isolated candidate: `node node_modules/wrangler/bin/wrangler.js deploy --config wrangler.toml --name temporary--text-sharing --keep-vars`. Start `2026-12-17T09:50:16.1809174Z`; end `09:50:40.9142860Z`; exit 0. Four reviewed static assets uploaded; no source/configuration edit or second deployment.
- New Worker version `04380ba9-8fc0-45bb-abb3-779d223d7597`; deployment `e44a7f69-9dd6-4250-934b-9ed70a815fcf` created `09:50:31.735839Z`, 100% traffic. Postcheck confirmed production D1 `e24b62a4-ff83-45a7-9082-63d15cd1f1a1`, Hyperdrive `ac894692bb3c41399e03410a91da7a17`, Queue `txtli-db-sync`, `ENVIRONMENT=production`, `PRIVATE_CHAT_ENABLED=false`, scheduled diagnostics false, secret name preserved, hourly `0 * * * *` trigger, and previous version retrievable. The Dashboard had verified `txtli.in` and `www.txtli.in` before deployment; the API request to `txtli.in` reached the deployed application after deployment. No staging resource was changed.

## Bounded production smoke

- Exactly one synthetic paste created at `09:51:38.5298038Z`: ID `ycsii3w1`, 10-minute expiry (`10:01:39Z`), five-view limit. API POST returned 201. One GET at `09:51:59.6947763Z` returned 200, the synthetic marker, and `viewsRemaining=4`. Two application requests total, within the 12-request limit. Content was synthetic and is not recorded here.
- Exact-ID read-only D1 queries: outbox `126` CREATE epoch 1/version 1 and `127` UPDATE_VIEWS epoch 1/version 2. D1 paste became version 2 with four views remaining. Exact-ID read-only PostgreSQL query returned no matching paste row.
- At `09:53:52Z`, over two minutes after creation, both outbox rows remained `PENDING`, `retry_count=0`, `locked_at=NULL`; PostgreSQL still had no matching paste row. **The required Queue synchronization and terminal acknowledgment test failed.** Cause is unestablished. No Queue message, manual sweep, retry, replay, acknowledgment, or cleanup was attempted.
- Per the stop-on-failure rule, expiry/cleanup and later smoke checks were **not run**. Preserve the synthetic fixture and rows 126–127 for read-only investigation; no direct deletion. The known authority state was PostgreSQL epoch 1, D1 primary, STANDBY, so the candidate's reconciliation guard skip is expected, but it does not explain the pending Queue wakeup.

## Decision

Do not declare production release accepted. Stop additional smoke testing. Read-only Queue/consumer diagnosis is the smallest next investigation. The predeployment version `d24a7116-52e4-469e-ac7b-8fd09d6b771d` remains retrievable; rollback has **not** been performed and requires separate explicit authorization. A rollback alone may not resolve the pending outbox entries. No migration or production configuration change occurred outside the authorized Worker deployment.
