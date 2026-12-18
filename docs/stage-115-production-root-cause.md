# Stage 115 — Focused read-only production diagnosis

**17 December 2026, approximately 10:05 UTC. Finding: CONFIRMED head-of-line starvation; underlying failure of the older events UNKNOWN.** No deployment, rollback, write, Queue replay, manual trigger, new fixture, or configuration change occurred.

## Exact target and authority

- Read-only Wrangler metadata verified production D1 `pastedrop-db`, ID `e24b62a4-ff83-45a7-9082-63d15cd1f1a1`. All SQL below was `SELECT`; D1 responses reported `changes: 0`, `changed_db: false`, and `rows_written: 0`.
- `SELECT id, epoch, primary_db, status, updated_at FROM system_state WHERE id=1` returned `1, 1, D1, PRIMARY, 1791483489`. The deployed sweeper's D1-authority early return condition is **not** met. Stage 114 verified the `DB` and `HYPERDRIVE` bindings; no repeat remote binding check was needed.

## Oldest 20 unresolved rows

Query: `SELECT sequence_id, operation, status, retry_count, epoch, version, created_at, locked_at FROM sync_outbox WHERE status IN ('PENDING','PROCESSING') ORDER BY sequence_id ASC LIMIT 20`. Only allowed metadata was retrieved; no paste IDs or payloads.

| ID | Operation | Status | Retries | Epoch | Version | Created (Unix s) | Locked (Unix s) |
|---:|---|---|---:|---:|---:|---:|---:|
| 96 | CREATE | PROCESSING | 978 | 1 | 1 | 1794079428 | 1797501645 |
| 97 | CREATE | PROCESSING | 976 | 1 | 1 | 1794080686 | 1797501109 |
| 98 | CREATE | PROCESSING | 931 | 1 | 1 | 1794238714 | 1797501112 |
| 99 | CREATE | PROCESSING | 835 | 1 | 1 | 1794579856 | 1797501114 |
| 100 | CREATE | PROCESSING | 810 | 1 | 1 | 1794665366 | 1797501127 |
| 101 | CREATE | PROCESSING | 809 | 1 | 1 | 1794665417 | 1797501130 |
| 102 | UPDATE_CONTENT | PROCESSING | 807 | 1 | 2 | 1794665470 | 1797498045 |
| 103 | CREATE | PROCESSING | 807 | 1 | 1 | 1794665505 | 1797501133 |
| 104 | UPDATE_CONTENT | PROCESSING | 806 | 1 | 2 | 1794665529 | 1797498045 |
| 105 | CREATE | PROCESSING | 806 | 1 | 1 | 1794665579 | 1797501136 |
| 106 | UPDATE_CONTENT | PROCESSING | 804 | 1 | 2 | 1794665614 | 1797498045 |
| 107 | CREATE | PROCESSING | 803 | 1 | 1 | 1794665663 | 1797498045 |
| 108 | UPDATE_VIEWS | PROCESSING | 803 | 1 | 2 | 1794665676 | 1797498045 |
| 109 | UPDATE_CONTENT | PROCESSING | 802 | 1 | 3 | 1794665712 | 1797498045 |
| 110 | UPDATE_VIEWS | PROCESSING | 802 | 1 | 4 | 1794665736 | 1797498045 |
| 111 | CREATE | PROCESSING | 610 | 1 | 1 | 1795352961 | 1797498045 |
| 112 | CREATE | PROCESSING | 442 | 1 | 1 | 1795955711 | 1797498045 |
| 113 | CREATE | PROCESSING | 411 | 1 | 1 | 1796063061 | 1797498045 |
| 114 | CREATE | PROCESSING | 410 | 1 | 1 | 1796063148 | 1797498045 |
| 115 | DELETE | PROCESSING | 410 | 1 | 2 | 1796063156 | 1797498045 |

## Causal correlation and fixture recheck

- The `10:00:45 UTC` natural Cron invocation was recorded as Success in Stage 114. Row 96's latest lock timestamp is exactly `10:00:45 UTC`; by this read, it remained PROCESSING with retry count 978, well past the 30-second lease. It was therefore naturally reclaimed but did not reach a terminal status. Rows 97–105 had fresh lock times between `09:51:49` and `09:52:16 UTC`, overlapping the Stage 113 smoke's Queue-wakeup period. Those timestamps establish natural older-row claims, but do not identify which Queue message caused each claim.
- The deployed `acquireOutboxLeases` query selects the oldest eligible sequence first. `runOutboxSweeper` claims one event at a time and **breaks after a processing failure or unknown outcome**. The renewed, nonterminal row 96 is direct evidence of that earlier blocker at the 10:00 scheduled opportunity. Other old rows can similarly consume earlier Queue-driven attempts. Row 127 is additionally fenced behind same-fixture row 126.
- Exact-ID recheck: row 126 CREATE epoch 1/version 1 and row 127 UPDATE_VIEWS epoch 1/version 2 both remain PENDING, retry count 0, `locked_at=NULL`; fixture `ycsii3w1` remains in D1 at version 2 with four views remaining and expiry `1797501699`. Stage 114's restricted PostgreSQL exact-ID query found neither paste nor tombstone. PostgreSQL was not requeried in Stage 115.
- Thus the immediate root cause of 126–127 remaining unclaimed is **older repeatedly failing outbox work combined with the sweeper's stop-on-failure ordering**. Whether the old event fails at PostgreSQL connection, authority, event SQL, COMMIT, or D1 acknowledgment remains unknown. The Cron Success flag is compatible with a caught sweeper failure and does not prove replication.

## Action and impact

The first corrective step is a separately authorized, privacy-filtered diagnostic of **row 96's natural attempt** and its sanitized stage/SQLSTATE, without replay or status modification. Fix the demonstrated older-event failure before any controlled drain; preserve ambiguous transaction outcomes. A code change to bypass old events is not justified while their PostgreSQL outcomes are unknown. The production D1 paste path can return success while PostgreSQL synchronization lags; disaster-recovery parity and release acceptance remain blocked. The high retry counts predate the current deployment, and earlier Cron errors predate it; rollback alone would neither clear the backlog nor have evidence of fixing its cause. **No immediate rollback is evidence-supported**, though rollback remains a separate operational decision if user impact requires it.

The user instructed this stage to stop once sufficient evidence established the root cause. Consequently no live-tail subscription was started; historical per-event logs were unavailable as recorded in Stage 114. No settings were changed.
