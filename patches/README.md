# Cloud SQL connector readiness

The connector is pinned to 1.13.0 with matching CommonJS, ESM and declaration
patches. `getReadyOptions` waits for usable credentials before a new connection,
renews on demand inside the active caller's async context so background timers
never replay an expired request OIDC token, and throttles retries after a failed
on-demand renewal for `limitRateInterval` (30s) before letting a later request
recover. Its returned stream factory checks freshness again synchronously. The
application does not read connector-private state. The added API supports the
named-instance direct transport used here, not DNS failover or SQL_DATA.

The patch also removes failed initialization cache entries, handles rejection
when closing an initializing connector, and prevents scheduled/forced renewal
from leaking unhandled rejections. Renewal remains throttled. A caller timing
out does not cancel the renewal shared with other callers. TLS verification,
IAM identity restrictions and Google's credential fetchers are unchanged.

Each pool checkout has a ten-second total budget covering the admission queue,
readiness, connection establishment and the one permitted transient retry.
Timed-out waiters are removed; stalled new clients are disconnected; checked-out
transactions are not cancelled. No SQL is retried. Factory initialization keeps
its existing eager contract and now has a separate ten-second bound per attempt;
these are not a single end-to-end HTTP request timeout.

Run `pnpm exec vitest run db/index.test.ts` and the same command with
`BILLBOARD_DB_TEST=1` and PostgreSQL 18 tools on PATH. The isolated incident
prototype additionally exercised both connector builds, real refresh throttling,
mocked provider failures and simulated runtime suspension. Those simulations do
not prove live Vercel credential renewal or the cause of the historical incident.

Before upgrading the connector, compare these changes with upstream and test
both module builds and the application's pool APIs. Remove this patch only when
the replacement preserves these contracts. Never promote a staging deployment
to production: staging has a different database and workload identity. Production
requires a separately approved build with production configuration.
