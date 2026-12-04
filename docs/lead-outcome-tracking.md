# Complete stage and Won status tracking

This feature tracks Nutshell's **pipeline stage** independently from its **sales status**. It does not change Nutshell, advance leads, or introduce a new sales pipeline. Tracking is off by default.

Scope is limited to new leads created by Billboard Source AI. The platform records the returned Nutshell ID with `nutshell_leads.platform_created_at` (migration `0022`). Imported CRM rows and source tags do not establish this provenance. Historical lead discovery is removed; existing rows are not backfilled, enrolled, or deleted. Missing local creation provenance fails closed. The existing general dashboard sync and web-lead notification features are separate and retain their previous scopes.

## Data contract

- `lead_tracking_state`: one current authoritative snapshot per Nutshell API lead ID, an optimistic-concurrency version, and last successful sync time. `snapshot` contains pipeline/stage IDs and names, `isComplete`, status, assigned user/team and unambiguous user email, value/currency, source IDs, CRM creation/close dates, and the opaque CRM revision. JSONB fields can be queried directly.
- `lead_tracking_history`: append-only observations with full previous/current snapshots. `kind` is `baseline`, `stage`, or `status`; a change affecting both stage and status produces two rows. Baseline imports are not conversions. Rep and value are frozen **at observation time**, not asserted to be historical event-time attribution.
- `lead_tracking_inbox`: durable, deduplicated webhook references and reconciliation jobs, including event/received timestamps, attempts, lease token, retry time, and processed time. Processing failures retain the job. Replays do not reset it.

Complete requires BOTH configured pipeline and stage IDs, never just a stage name or `completion: 100`. Won is RPC status `10`; Pending is `1`. The existing call-only dashboard cache retains its historical numeric representation (local `1=Won`); the sync now translates RPC statuses instead of copying them directly. Existing cached rows are not rewritten by the migration. A separately authorized sync is needed to repair previously imported values; its existing call-source/90-day scope remains unchanged. Outcome tracking includes all statuses, but only for locally recorded platform-created leads.

`occurred_at` stays NULL: this implementation observes authoritative snapshots, not a verified historical change feed. `observed_at` is when the change was detected; `trigger_event_at` is when the triggering webhook event occurred, which is **not necessarily when the observed transition occurred**. The snapshot preserves Nutshell's supplied `closedTime` separately. No migration/import invents historical completion or win dates.

Reopening or moving backward updates current state but preserves history. Repeated observations of an unchanged stage/status do not create transitions. Out-of-order webhook deliveries fetch current state rather than replaying embedded customer data. An overlapping fetch cannot overwrite a newer committed observation: state and history are saved atomically with a version comparison. Conflicting workers retry with a fresh fetch. CRM revisions are treated as opaque strings, not sortable integers.

## Endpoints and recovery

- Existing `POST /api/webhooks/nutshell`: when enabled, additionally persists direct lead references only when their IDs have platform-creation provenance. Events cannot enroll an unrelated lead. Uses the existing webhook authentication and bounded input validation. Existing notification behavior stays creation-only. No embedded URLs, owners, or customer snapshots are trusted.
- `GET /api/cron/process-lead-tracking`: requires `Authorization: Bearer <CRON_SECRET>`. Processes at most five due jobs, with 60-second leases and bounded exponential retry (30 seconds through 15 minutes). Each upstream request has a 20-second timeout; no new job starts after the 20-second batch budget, so an in-flight final request may extend the batch to about 40 seconds plus database overhead. It also queues up to five oldest tracked leads not successfully synced in an hour, including closed leads. This is a rotating recovery scan, not a guarantee that every lead refreshes hourly.
- `POST /api/nutshell/reconcile-leads`: admin session required; body `{ "page": 1 }`. Queues up to 100 locally recorded platform-created IDs, across all statuses. It does not call Nutshell `findLeads`. Returns `queued` and `nextPage`; continue until `nextPage` is null. This is queue acceptance, not successful hydration. The cron drains the queue. Pages use one-based local database pagination; concurrent changes may require another pass.
- `GET /api/nutshell/lead-tracking/{apiLeadId}`: admin session required; returns current state and ordered history. Does not accept Nutshell's human-facing lead number as an API ID. Responses are non-cacheable.

The cron is declared once per minute in `vercel.json`, but **no scheduler or deployment is activated by local edits**. Vercel Preview does not run cron automatically. Scheduled recovery includes platform-created IDs with no tracking snapshot, so a missed creation webhook (including one arriving before local registration) does not require a historical CRM crawl. Old out-of-scope queued jobs are completed without fetching Nutshell; out-of-scope history is not returned by tracking reads.

## Activation gates

1. Obtain approval for the target database migration and deployment. Apply the complete journal through `0023_automatic_transcript_capture.sql` using the repository's migration runner, not `db:push`. Existing leads and notification rows remain untouched; no historical provenance is inferred.
2. Verify the actual Nutshell pipeline and Complete stage IDs and set `NUTSHELL_COMPLETE_PIPELINE_ID` and `NUTSHELL_COMPLETE_STAGE_ID` to their positive numeric RPC IDs. The mapping is included in each snapshot; changing it reclassifies current snapshots on refresh but does not manufacture a stage transition or rewrite history.
3. Configure the existing server-only `NUTSHELL_API_KEY`, `NUTSHELL_INTEGRATION_EMAIL`, `NUTSHELL_WEBHOOK_SECRET`, and `CRON_SECRET`. Confirm the integration identity can read every intended lead. Enable `NUTSHELL_LEAD_TRACKING_ENABLED=true` only after approval. This flag is independent of lead notifications.
4. Verify real stage and outcome webhook payloads against this receiver. The public vendor guide confirms these changes emit webhooks but does not specify every event's relationship shape. Only direct `leads` payload references are supported here; verify any other shape before implementing it. Scheduled reconciliation of known platform-created IDs is a fallback, not proof that all intermediate transitions are captured.
5. Run an authorized reconciliation of platform-created IDs, monitor pending count/attempts/oldest receipt, and verify real Complete, Won, reopening, and retry cases. Confirm the scheduled endpoint runs in the intended environment. A successful local fixture is not evidence of production webhook delivery or permissions.

## Reporting rules

- Complete but not Won: current `snapshot->>'isComplete' = 'true'` and `snapshot->>'status' <> 'won'`.
- Won without Complete: current status is `won` and `isComplete` is false.
- Count unique lead IDs, not raw history rows, for conversion counts. Exclude baselines from observed conversions; distinguish them from already-won/complete imported leads.
- Stage-entry and win durations derived from `observed_at` are **observed durations**, not exact CRM durations. Do not label them exact time-to-close.
- Group monetary totals by currency; do not sum different currencies. Value/owner changes without stage/status changes update the current snapshot but are not separate audit events.
- Short-lived Complete/Won transitions between fetches can be missed. Exact historical dates and exhaustive transition capture require a verified Nutshell history contract; they are not supplied by this implementation.

## Local verification

`pnpm test:db:tracking` runs real disposable PostgreSQL with synthetic Nutshell responses, covering independent Complete/Won, baseline dates, duplicate deliveries, reopening, owner/value preservation, stale concurrent fetches, protected endpoints, and reconciliation. `pnpm test:db` rehearses the full migration chain, compares it to the application schema, preserves existing data, and verifies rerun safety. CI runs both without live credentials. All test servers shut down after the suites.

Vendor references: [webhooks](https://developers.nutshell.com/docs/working-with-webhooks), [payload handling](https://developers.nutshell.com/docs/sample-webhook-payload), [RPC Lead contract](https://developers-rpc.nutshell.com/detail/class_lead.html), and [opaque revisions](https://developers-rpc.nutshell.com/).
