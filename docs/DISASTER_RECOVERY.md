# Disaster Recovery and Failover Procedures

## Graceful Failover Procedure (Planned)
Graceful failover is used when the primary D1 database is healthy, but operations must be migrated to the PostgreSQL standby (e.g., for planned maintenance or capacity reasons). This procedure ensures zero data loss.

1. **Verify Authority:** Confirm current authority state: D1 `PRIMARY` (epoch $N$), PG `STANDBY` (epoch $N$).
2. **Write Freeze (Fencing):** Change D1 status to `READONLY` via `/api/dr/state`. This immediately halts new authoritative writes.
3. **Outbox Boundary:** Identify the highest sequence ID generated before the freeze.
4. **Drain Outbox:** Wait for the Outbox Sweeper and Queue Consumer to process all remaining events in the backlog.
5. **Verify Drain:** Query D1 to confirm `0` unresolved events (PENDING, PROCESSING, FAILED, QUARANTINED).
6. **Parity Check:** Run `scripts/dr/verify-parity.ts` to confirm exact 1:1 paste and tombstone alignment between D1 and PostgreSQL.
7. **Advance Epoch & Promote:** Use `/api/dr/advance-epoch` to increment the epoch to $N+1$ and set PG to `PRIMARY`. This formally severs D1 as the source of truth.
8. **App Verification:** Validate application functionality against the new PG Primary before declaring success.

## Emergency Failover Procedure (Unplanned)
Emergency failover is used when the primary D1 database becomes permanently unavailable or degraded, risking data loss. 

1. **Accept Data Loss:** Acknowledge that in-flight WAKEUP events or uncleared Outbox sequences may be lost.
2. **Promote Standby:** Execute an emergency script directly against PostgreSQL to forcefully update its `system_state` to `PRIMARY` and increment its `epoch` to $N+1$. 
3. **Sever Primary:** If D1 comes back online, its `epoch` will be $N$, and any Outbox events it attempts to send will be discarded by PostgreSQL as stale (epoch $N$ < local $N+1$), preventing split-brain corruption.
4. **App Verification:** Test application connectivity.

## Rollback and Recovery
- **Deploying Code Rollbacks:** To rollback a bad Worker release, identify the previous version ID using `npx wrangler deployments list` and execute `npx wrangler rollback <version-id>`.
- **Database Schema Reversals:** Never automatically reverse migrations, as D1/PG schema desync can catastrophically break the replication layer. Fix bugs forward.
- **Lease Recovery:** Expired processing leases are automatically recovered by the scheduled cron outbox sweeper (every hour).
- **Quarantine Recovery:** Quarantined events must be manually inspected using `wrangler d1 execute` and, if safe, manually reverted to `PENDING`.
- **Primary vs Replication Failure:** If D1 fails, the API returns 500s on creation. If Replication fails, creation succeeds but the Outbox backlog grows.
- **Authorization:** Failovers and failbacks MUST be authorized by the Lead Engineer.
