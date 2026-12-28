# Complete stage and Won status tracking

This feature tracks Nutshell's **pipeline stage** independently from its **sales status**. It does not change Nutshell, advance leads, or introduce a new sales pipeline. Tracking is off by default.

`tracking_candidates` combines calls created by Billboard Source AI with newly verified web leads. A cached lead or a source label alone never enrolls a lead. If both records exist, the call takes precedence and the report counts the opportunity once. Migration 0029 does not import historical CRM records or backfill old notifications.

For a fixed historical window, follow the [single-rep backfill runbook](historical-lead-backfill.md). Do not trigger global reconciliation or replay webhooks to fill this gap.

With tracking and notification processing enabled, the notification worker verifies Contact Us Page (35) or Free Estimtes Form (115), the launch cutoff and the initial assignment. It records the matching sources, creation time, initial assignee, assignment event and webhook or discovery reference in `web_leads` and queues the first observation atomically. This happens before local recipient matching. Clearing or expiring the notice does not delete the trace. IDs outside the positive PostgreSQL integer range remain notification-only.

## Data contract

Domain terms are defined in [GLOSSARY.md](../GLOSSARY.md), with call-intake vocabulary in [CONTEXT.md](../CONTEXT.md). The following maps those concepts to the current storage model; it does not propose a migration or expand capture eligibility.

### Identity and relationship boundaries

| Concept                        | Current representation                                                                        | Relationship and authority                                                                                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform-created Lead          | `nutshell_leads.nutshellLeadId` with non-null `platformCreatedAt`                             | Local creation provenance gates tracing. The table's serial `id` is not the Nutshell API ID; a cached row without provenance is insufficient.                                                        |
| Tracked Lead                   | `lead_tracking_state.leadId`                                                                  | At most one current snapshot per Nutshell API lead ID, with zero or more history rows. This snapshot owns observed stage/status; the legacy dashboard cache does not.                                |
| Outcome Observation            | `lead_tracking_history`                                                                       | Each row belongs to one tracking state. A single refresh can append both a stage row and a status row; row count is not lead count.                                                                  |
| Lead Evidence Record           | `lead_records.id`                                                                             | A local UUID, distinct from the numeric Nutshell API ID. Nullable unique `nutshellLeadId` links evidence logically to outcomes without requiring outcome capture to have succeeded.                  |
| Capture Run and Source Version | `lead_capture_runs`, `lead_note_versions`, `lead_email_versions`, `lead_document_attachments` | One evidence record can have many runs and versions. Versions retain their first capture run; later runs refer to their results in manifests rather than replacing originals.                        |
| Lead Document                  | `lead_documents`                                                                              | Content is deduplicated within one evidence record, not across leads. Multiple attachment occurrences can reference the same document; unsuccessful occurrences have no document.                    |
| Lead Notification              | `lead_notifications`                                                                          | A separate web-lead notice, not a tracking state or evidence record. Its recipient is a local user; CRM assignee and assignment event are separate identities. Clearing it changes no sales outcome. |

Evidence currently supports one configured Nutshell account: `lead_records.accountId` identifies the CRM account/instance, not the advertiser. Its Nutshell ID uniqueness is global, not scoped by account. Do not infer multi-account support from the presence of `provider` and `accountId`; adding it would require revisiting identity across provenance, outcomes, evidence, and notifications.

Nutshell's numeric RPC lead ID, suffixed REST identity (such as `101-leads`), human-facing lead number, and local evidence UUID are different representations with different contracts. Use the owning integration's validated conversion; never join on a display number, advertiser name, or email address to infer lead identity.

### Scenarios that constrain the model

- A verified web lead enters outcome tracking even when the linked company record, display name or unique assignee email is missing. The notification stays pending until the worker can resolve both the display and recipient. Enrolled leads qualify for [email and attachment capture](lead-attachment-capture.md#automatic-call-and-web-email-exchange-capture) when enabled. Notes and call transcripts still require platform creation. A notification does not prove that a snapshot was fetched or a customer was contacted.
- A lead first observed as Won and Complete produces a baseline, not proof that it became Won or Complete at observation time. Later reopening preserves that baseline and appends observed changes.
- Two emails carrying identical PDF bytes on the same lead retain separate attachment occurrences but can share one document. Joining those occurrences to outcome history must not multiply conversion counts.
- A missing tracking snapshot means the outcome is unknown locally, not Open or Lost. A missing email body is a capture gap, not an empty message; an empty returned body remains distinct from unavailable content.
- A team assigned in Nutshell is not automatically a local Sales Rep. A lead creator, current CRM assignee, and notification recipient must not be substituted for one another when attributing work or outcomes.

### Snapshot and history fields

- `lead_tracking_state`: one current authoritative snapshot per Nutshell API lead ID, an optimistic-concurrency version, and last successful sync time. `snapshot` contains pipeline/stage IDs and names, `isComplete`, status, assigned user/team and unambiguous user email, value/currency, source IDs, CRM creation/close dates, and the opaque CRM revision. JSONB fields can be queried directly.
- `lead_tracking_history`: append-only observations with full previous/current snapshots. A first observation is a `baseline`, never a conversion. Changes to both stage and status produce `stage` and `status` rows. Otherwise, when neither changed, corrections to amount, currency, budget or rate estimate produce a `value` row. Changes only to outcome reason, campaign fields, source IDs or assignee ID produce a `details` row. Each row preserves the facts observed together, including edits that coincided with a stage change.
- `lead_tracking_inbox`: durable, deduplicated webhook references and reconciliation jobs, including event/received timestamps, attempts, lease token, retry time, and processed time. Processing failures retain the job. Replays do not reset it.

Complete requires BOTH configured pipeline and stage IDs, never just a stage name or `completion: 100`. Won is RPC status `10`; Pending is `1`. The existing dashboard and manual sync retain their legacy status interpretation. Use tracking snapshots for outcome analysis.

## Tracing-only release boundary

The release preserves the production dashboard, transcriber, authentication, and TaskRouter behavior. It excludes call-assessment endpoints/workers and the broad sales-sync cron. Only transcript capture, email capture, and outcome-tracking recovery jobs are added to the existing production schedule. Webhooks remain the prompt capture path.

Shared migrations 0015–0025 retain their existing identities and order for compatibility with staging. Assessment and legacy reporting schema stays dormant; its presence does not enable those features. Transcript text is captured from the delivered Nutshell note with provenance, not duplicated into the legacy dashboard cache. Evidence and capture state are excluded from the admin summary payload.

The new manual note-retry UI is excluded. Failed delivery remains a recorded capture gap; backend retry support is retained, but this release does not claim automatic recovery of every failed note delivery. Production migration, configuration, webhook verification, and deployment require separate approval.

`occurred_at` stays NULL: this implementation observes authoritative snapshots, not a verified historical change feed. `observed_at` is when the change was detected; `trigger_event_at` is when the triggering webhook event occurred, which is **not necessarily when the observed transition occurred**. The snapshot preserves Nutshell's supplied `closedTime` separately. No migration/import invents historical completion or win dates.

Reopening or moving backward updates current state but preserves history. Repeated observations of an unchanged stage/status do not create transitions. Out-of-order webhook deliveries fetch current state rather than replaying embedded customer data. An overlapping fetch cannot overwrite a newer committed observation: state and history are saved atomically with a version comparison. Conflicting workers retry with a fresh fetch. CRM revisions are treated as opaque strings, not sortable integers.

## Endpoints and recovery

- `POST /api/webhooks/nutshell` queues outcome checks and, when enabled, email capture for both tracked channels. Only creation notifications trigger immediate post-response processing. No embedded URLs, owners or customer snapshots are trusted.
- `GET /api/cron/process-lead-tracking` requires `Authorization: Bearer <CRON_SECRET>`. It adds up to 100 oldest candidates without pending work that have no snapshot or have not synced in an hour, including closed leads. It processes jobs due at the start of the run with 60-second leases and stops claiming work after 260 seconds. Failed or unfinished work waits for the next nightly run.
- `POST /api/nutshell/reconcile-leads`: admin session required; body `{ "page": 1 }`. Queues up to 100 local candidates across both channels and all statuses. It does not call Nutshell `findLeads`. Returns `queued` and `nextPage`; continue until `nextPage` is null. This is queue acceptance, not successful hydration. The cron drains the queue. Pages use one-based local database pagination; concurrent changes may require another pass.
- `GET /api/nutshell/lead-tracking/{apiLeadId}`: admin session required; returns current state and ordered history. Does not accept Nutshell's human-facing lead number as an API ID. Responses are non-cacheable.

Tracking runs daily at 05:45 UTC and email capture at 05:55 UTC. A nightly snapshot can miss status changes reversed during the day. Lead notifications retain their one-minute recovery schedule. Initial new-lead transcript capture remains immediate, with manual recovery only.

**No scheduler or deployment is activated by local edits.** Vercel Preview does not run cron automatically. Scheduled recovery includes platform-created IDs with no tracking snapshot, so a missed creation webhook (including one arriving before local registration) does not require a historical CRM crawl. Old out-of-scope queued jobs are completed without fetching Nutshell; out-of-scope history is not returned by tracking reads. The one-hour stale threshold above is eligibility, not an hourly refresh promise. Bounded throughput and provider latency can delay backlog clearance; monitor oldest pending work.

## Activation gates

1. Obtain approval for the target database migration and deployment. Apply the complete journal, including `0031_email_trace_evidence.sql` and `0032_email_manifest_observations.sql`, using the repository's guarded migration runner, not `db:push`. Verify that the application can read `tracking_candidates` and `email_manifest_observations` and insert into `web_leads`. Staging validation does not authorize production migration or deployment.
2. Verify the actual Nutshell pipeline and Complete stage IDs and set `NUTSHELL_COMPLETE_PIPELINE_ID` and `NUTSHELL_COMPLETE_STAGE_ID` to their positive numeric RPC IDs. The mapping is included in each snapshot; changing it reclassifies current snapshots on refresh but does not manufacture a stage transition or rewrite history.
3. Configure the existing server-only `NUTSHELL_API_KEY`, `NUTSHELL_INTEGRATION_EMAIL`, `NUTSHELL_WEBHOOK_SECRET`, and `CRON_SECRET`. Confirm the integration identity can read every intended lead. Enable `NUTSHELL_LEAD_TRACKING_ENABLED=true` only after approval. This flag is independent of lead notifications.
4. Verify real stage and outcome webhook payloads against this receiver. The public vendor guide confirms these changes emit webhooks but does not specify every event's relationship shape. Only direct `leads` payload references are supported here; verify any other shape before implementing it. Scheduled reconciliation of known platform-created IDs is a fallback, not proof that all intermediate transitions are captured.
5. Run an authorized reconciliation of platform-created IDs, monitor pending count/attempts/oldest receipt, and verify real Complete, Won, reopening, and retry cases. Confirm supported direct-lead webhooks reach the intended environment and nightly processing drains the queue. A successful local fixture is not evidence of production webhook delivery or permissions.

## Reporting rules

- Complete but not Won: current `snapshot->>'isComplete' = 'true'` and `snapshot->>'status' <> 'won'`.
- Won without Complete: current status is `won` and `isComplete` is false.
- Count unique lead IDs, not raw history rows, for conversion counts. Exclude baselines from observed conversions; distinguish them from already-won/complete imported leads.
- Stage-entry and win durations derived from `observed_at` are **observed durations**, not exact CRM durations. Do not label them exact time-to-close.
- Group monetary totals by currency; do not sum different currencies. Verify all history readers accept `value` and `details`. Roll back writers first; do not remove stored history.
- Short-lived Complete/Won transitions between fetches can be missed. Exact historical dates and exhaustive transition capture require a verified Nutshell history contract; they are not supplied by this implementation.
- Email timing is different: retained `sourceSentAt` values describe provider-supplied message times, not capture time. Source timestamps can support future turnaround analysis, but chronological adjacency is not proof of a reply. See [email reply provenance](lead-attachment-capture.md#email-reply-provenance-and-response-timing); verified reply pairing and response-time calculations are not implemented.

## Current trace completeness

After migration 0032, run [lead-trace-completeness.sql](../scripts/lead-trace-completeness.sql) through approved read-only PostgreSQL access. Supply an inclusive creation start and exclusive end. The report measures **current** evidence for those leads. Checkpoints change in place, so save the run time and totals to compare successive runs.

```sh
{
  echo 'BEGIN READ ONLY; PREPARE coverage AS'
  cat scripts/lead-trace-completeness.sql
  echo "EXECUTE coverage('2026-01-01T00:00Z','2026-02-01T00:00Z'); ROLLBACK;"
} | psql -X -v ON_ERROR_STOP=1
```

The first row covers all tracking candidates in the creation window, including those without a retained Outcome Observation. Each populated channel follows. Counts represent distinct Nutshell leads, including those with no evidence. Calls take precedence over duplicate web enrollments. Unverified webhook references and leads that never entered tracking are outside the denominator. This internal diagnostic returns no customer text or lead IDs but includes small cohorts so operators can investigate missing evidence. Do not distribute it externally.

- `email_unscanned`, `email_incomplete` and `email_complete` sum to `leads`. Complete requires a finished idle scan, no queued refresh, a matching count of distinct messages, and no unresolved capture gaps. `email_complete_pct` uses all leads in the row and is null for an empty cohort. `email_empty` counts only complete scans with zero messages. These metrics describe the last scan, not how recently it ran.
- Gap counts overlap. `email_queued` means a refresh was requested. `email_uncertain` flags uncertain, rejected or conflicting associations. `email_content_missing` counts missing bodies. `with_attachments` counts leads with listed files. `attachment_gap` includes failed listings and files the worker did not capture. Failed listings can leave the file count unknown. The latest attempt per message determines capture gaps, so a successful retry clears an earlier failure.
- `contact_observed` requires a verified, undeleted outreach email sent from lead creation through now. `first_contact_uncertain` flags observed leads with incomplete capture or unresolved message classification or timing. `contact_not_observed` requires complete, classifiable evidence. The rest are `contact_unknown`. Email evidence cannot rule out a phone call.
- `outcome_missing` means no CRM snapshot. `outcome_stale` means the last sync was over 24 hours ago. `assignee_email_issue` counts explicit issues only. `budget_missing` means neither CRM nor intake retained a budget, regardless of rate estimates. The data cannot distinguish an ambiguous submission from an absent one. `transcript_missing` counts calls without a retained transcript note; use call leads as its denominator.

- `unrelated_file_metadata` counts leads where a latest listing ignored extra rows. `automated_without_observed_human` counts matched outbound automation without observed human outreach, even if capture is incomplete. `pricing_unassessed` flags leads with human messages lacking usable text.

## Operator analysis

Use [lead-outcomes-anonymized.sql](../scripts/lead-outcomes-anonymized.sql) for current outcome counts by channel. Bind an inclusive creation start and exclusive end through approved read-only access. The projection excludes identifiers and CRM text and omits channels with fewer than five distinct leads in the requested window. It provides no combined total. An absent channel may be suppressed or empty. This minimum applies to the channel, not individual outcome counts. Do not share overlapping windows that could isolate a lead by subtraction. The lead-level insights query below contains identifiers and potentially sensitive text and must stay internal.

Web tracking requires verified source, creation time and assignment history. Conflicting recipient details, missing account links or an unsafe or mismatched browser URL hold the notification without blocking enrollment. Conflicting assignment events or payloads still block enrollment. Historical insights use capture runs that ended by the observation cutoff. Both reports follow the email version referenced by the latest qualifying observation, even when content reverts. An unresolved ownership conflict suspends attribution across the account even if the other lead is outside the report window.

Apply migrations through `0032_email_manifest_observations.sql` before deploying the new writers or running [lead-insights.sql](../scripts/lead-insights.sql). Both reports call `email_attribution_at` over the read-only `email_manifest_observations` view. Verify that the reporting role can execute the function and read the view. Historical insights supplies the observation cutoff; completeness includes all finalized observations. Attribution and ownership claims use the latest finalized observation by end time, then descending run ID. Completeness separately checks the latest attempt by start time, then descending run ID. Emails left unprocessed in a failed or unfinished run count as gaps without replacing earlier finalized evidence.

If the logs show `Lead intake capture failed`, reconcile the recorded `nutshellLeadId` against Nutshell and local storage. Do not create a second lead. `Lead note delivery failed` means the intake already persisted.

`first_automated_email_at` tracks matched outbound automation, excluding auto-replies. `first_customer_email_at` tracks the earliest matched inbound human email, even before the first rep email. Neither proves a reply. `rep_pricing_emails`, `customer_budget_emails` and `email_amount_mentions` count messages with pricing terms from reps, budget terms from customers and dollar amounts from either human party. Zero means no observed match. These signals never change the structured budget, forecast or revenue. Previously captured messages have no new classifications until a new version is captured.

Run the query only through approved, read-only PostgreSQL access. No HTTP endpoint or CRM calls are required. Bind the inclusive platform creation start, exclusive end, inclusive observation cutoff (explicit time zones, no later than now) and positive integer follow-up days. For example, from the repository root using an already authorized `psql` environment:

```sh
{
  echo 'BEGIN READ ONLY; PREPARE insights AS'
  cat scripts/lead-insights.sql
  echo "EXECUTE insights('2026-01-01T00:00Z','2026-02-01T00:00Z','2026-05-01T00:00Z',90); ROLLBACK;"
} | psql -X -v ON_ERROR_STOP=1
```

Keep results internal. Record the query revision, parameters and database snapshot for reproducibility. Each row represents one lead. `created_at` uses local creation for calls and CRM creation for web leads. A web lead enters the report only when `web_enrolled_at` is at or before the observation cutoff. Elapsed time still starts at creation. `web_source_ids` and `initial_assignee` record verified web attribution. `source_ids`, `campaign` and `outcome` come from observations at the cutoff. Web campaign fields do not count as priced inquiries or reviewed call intake.

Tracking requires a matching Nutshell lead ID. A missing assignee or unusable email does not block outcome updates. For an identified user, `assignee_email_issue` reports `missing`, `invalid` or `ambiguous` instead of guessing an address. A null issue is not evidence of a valid address for teams, unassigned leads or older snapshots.

- **Intake:** `creator_id` is the local creator, not the observed CRM `assignee_id`. Missing intake stays null. `market_count` counts intentional requests including repeats; `priced_count` counts available results including labeled fallbacks. Each inquiry retains its original target and pricing, not today's catalog. `marketLeadCount` counts distinct cohort leads requesting that city/state/area (trimmed, case insensitive); groups overlap. Never sum these counts or allocate the contract to each group. This cohort statistic is not a creation-time predictor.
- **Budget at creation:** Keep Ballpark as `rateEstimate`. A valid submitted budget has source `explicit`. Otherwise, clear caller statements such as “I can spend $2,500 per month” have source `conversation`. Only monetary expressions enter these fields. Conflicting amounts stay unknown, and a number without a currency marker has unknown currency. `budget_fit` compares the lower budget bound to a positive minimum only for one exact city and state match with a single four-week tier, explicit market scope, matching currency and period. It never uses broader matches, Ballpark or later edits.
- **Budget at cutoff:** Compare `original_budget` and `original_estimate` with `nutshell_budget` (ADV's Budget, falling back to Budget) and `nutshell_rate_estimate` (Rate Estimate). Missing or unparseable figures stay unknown. `budget_signal` falls back from CRM budget to original budget to Ballpark, so check `budget_signal_source` before interpreting it. `won_amount` requires both Won and Complete. Never compare monthly amounts directly with campaign totals or use later edits as creation-time predictors.
- **First email contact:** `first_email_contact_at` is the earliest [qualifying outbound send](lead-attachment-capture.md#automatic-call-and-web-email-exchange-capture) from creation through cutoff, using the latest version of each email observed by cutoff. `first_email_contact_seconds` measures the delay from creation. The query aggregates metadata before joining, without returning email addresses or message text. Null means no qualifying evidence yet. Nightly capture can lag, and the metric cannot establish delivery, a reply or an earlier phone call.
- **Outcomes:** the first stage/status observation entering Won and Complete together uses the mapping in the snapshots. `elapsed` measures time from creation to detection, not CRM close. First amount and currency stay fixed through corrections, reopening and requalification. Latest fields use the newest retained history or state at cutoff. `qualified` can be null. Each currently qualifying lead contributes its latest Nutshell total contract value once, never multiplied by duration. `current_won_total` repeats **per currency**, not per market; read once per distinct currency, never sum the column. Missing amounts or currencies are counted separately and omitted from totals, not treated as zero. Do not train on outcomes, CRM changes or follow-up data as predictors.
- **Target:** already-qualified baselines are excluded. An observed entry on or before the inclusive deadline (creation plus N × 24 hours) is positive even without a value. Without one, a negative requires a full window, baseline within an hour, retained observation at or after the deadline, no gap over 24 hours through that observation, no unexplained qualification in-window and no in-window inbox work still unresolved at cutoff. These are conservative analysis thresholds, not a service guarantee. `denominator` counts positives and negatives; `excluded` counts `unavailable`, `baseline_qualified`, `immature` and `coverage_gap`. Both counts repeat across the cohort. Group by `target` to inspect exclusions.
- **Coverage:** Each successful refresh retains the previous `synced_at` timestamp in `lead_tracking_state.prior_syncs`, even when no business facts changed. The array grows by one timestamp per refresh. `last_observed_at` includes these checks through cutoff. `snapshot_at` identifies the latest retained outcome snapshot at that cutoff, which can be older. Timestamps alone never supply outcome values. `stale` flags a last check older than 24 hours at cutoff.
- **Limits:** Checks overwritten before migration cannot be recovered. Earlier amount-only edits, mapping changes, owner-only changes and short-lived transitions may be unrecoverable. Do not infer missing observations from later snapshots or interpret a negative as a CRM loss. Confirm configuration, webhook delivery and reconciliation health separately before interpreting results.

## Local verification

### Domain constraints (migration 0026)

`0026_lead_domain_constraints.sql` adds database enforcement without rewriting data:

- Current and historical outcome snapshots require the expected keys and JSON types, supported sales statuses, positive stage/pipeline/source identities, and CRM user/team assignee identities. `isComplete` must agree with the pipeline and stage IDs stored in that same snapshot; Won remains independent. Historical snapshots are not reclassified against today's configuration.
- Each lead can have at most one baseline. Only baselines have SQL NULL `previous`; transitions require a valid previous snapshot. A refresh changing both dimensions can still append one stage row and one status row.
- Capture runs require nonnegative retrieval counts. Running runs have no end time; terminal runs have an end time at or after their start. This validates row consistency, not allowed transitions between successive updates.
- Non-null transcript/email retry checkpoints require their respective state, a nonnegative integer attempt count, and a parseable ISO-style next-attempt timestamp. SQL NULL remains valid for capture that was never requested. Optional worker metadata and nested scan contents remain application-validated.

The migration validates existing rows and builds a unique index; it can fail on legacy invalid snapshots, duplicate baselines, or inconsistent capture state. It performs no repair, backfill, or deletion. Before any separately approved shared rollout, inspect those conditions and agree on remediation rather than discarding evidence or fabricating timestamps. Run through the guarded migration runner so any failure rolls back the pending migration and its journal entry. Constraint validation/index creation also takes table locks; schedule the rollout appropriately for table size and traffic.

The migration suite tests malformed JSON (including missing keys and JSON null), valid nullable fields, independent Complete/Won combinations, baseline/transition rules, lifecycle boundaries, preservation of existing data, and transactional rollback on incompatible rows using disposable PostgreSQL 18. Append-only privileges, exclusive cross-lead source ownership, and provenance foreign keys are not added by this migration.

`pnpm test:db:tracking` runs real disposable PostgreSQL with synthetic Nutshell responses, covering independent Complete/Won, baseline dates, duplicate deliveries, reopening, owner/value preservation, stale concurrent fetches, protected endpoints, and reconciliation. `pnpm test:db` rehearses the full migration chain, compares it to the application schema, preserves existing data, and verifies rerun safety. CI runs both without live credentials. All test servers shut down after the suites.

Vendor references: [webhooks](https://developers.nutshell.com/docs/working-with-webhooks), [payload handling](https://developers.nutshell.com/docs/sample-webhook-payload), [RPC Lead contract](https://developers-rpc.nutshell.com/detail/class_lead.html), and [opaque revisions](https://developers-rpc.nutshell.com/).
