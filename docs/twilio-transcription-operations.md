# Twilio transcription operations

## Before enabling capture

1. Require documented approval for caller and rep notice, consent and opt-out on **each** route before the bridge starts capture. Check screening, transfers and cell answers separately. If consent or speaker mapping is uncertain, leave capture disabled. Keep manual intake available.
2. Use a dedicated approved Twilio account and Conversation Intelligence service with no automatic recording, exports or downstream actions. Configure server-only `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_INTELLIGENCE_SERVICE_SID`, the canonical external app URL and `LEAD_CAPTURE_ENCRYPTION_KEY` (stable base64-encoded 32 bytes per database). Verify signed POSTs to `/api/call-transcription/events` against the exact public URL including the query. Redact URLs, headers, forms and exceptions from access logs and traces. Never paste call IDs, phone numbers, credentials or dialogue into incident reports.
3. Provider transcripts are independent copies. The database sweep **does not delete them**. Before rollout, record the approved provider retention and responsible operator, restrict Console/API access and demonstrate provider-side deletion on synthetic data. Require deletion of unlinked provider transcripts within seven days and a separately approved linked-evidence schedule. If the service cannot enforce this, arrange and verify a provider deletion job before enabling capture. Include backups and exports in the review.
4. Test on isolated, approved staging destinations. Require correct speaker mapping, both endings, one same-lead verified note and no parallel OpenAI live session. Disable Twilio for new calls on a failure; drain existing sessions with their original provider and keys. Do not restart transcription on another provider or resend notes manually.

## Scheduled operations

Vercel calls `GET /api/cron/transcription-health` every five minutes in production. Preview environments require a separately approved invocation or scheduler. Use `Authorization: Bearer <CRON_SECRET>` from the server-side secret store, never a query parameter. Restrict this credential to the scheduler; neither rep nor dashboard sessions authorize cleanup. Require `200` and `Cache-Control: no-store`. Alert on `503` or no successful sweep for ten minutes; check secret configuration, migration status and PostgreSQL connectivity, then rerun. Do not log failing SQL or request details.

`0034` sets unlinked expiry to creation plus seven days. At the cutoff, reads and event ingestion stop. The next successful sweep deletes due sessions and cascades to encrypted events even if there are no new calls. Linked evidence and pending work must have `expires_at = NULL` **in the same transaction** as binding or enqueueing, before expiry. Do not revive expired rows. When unlinked work ends, restore the original cutoff, not seven new days. Apply the separate retained-evidence policy to linked copies. Monitor with metadata only; do not grant analysts access to the tables, decryption key or cron secret. Snapshot authorization remains owner-scoped.

## Reading a report

Treat the report as a rolling 24-hour snapshot of sessions created during that period, **not** an increment. Replace previous samples; never add overlapping snapshots. `expired` is the count removed by this invocation, outside the reporting window. One session contributes at most one usage record regardless of callbacks, retries or restarts. `elapsedMs` measures provider start to stop, not billable minutes. Configure `TWILIO_TRANSCRIPTION_USD_MICROS_PER_MINUTE` to the approved effective rate in millionths of a US dollar. Estimates are prorated by elapsed time and rounded per session; they omit invoice rounding, taxes and other services. Missing rate or timestamps means unknown, not free. An actual session charge replaces its estimate. Neither this report nor cleanup updates historical OpenAI logs. Reconcile invoices separately; this is not a billing ledger.

Route `transcription-health` warnings to operations, deduplicated by alert code over the window:

- `start-failed` or `provider-error`: investigate any occurrence. Check configuration and callback health. Do not issue another start for the same session.
- `slow-first-final`: over 10 seconds from provider start to first final event. `slow-finalization`: over 60 seconds from hangup to a finalized version. Check provider lag and worker backlog separately. A missing sample is not zero latency.
- `missing-tracks`: reconciliation found an unavailable track in the current finalized version. Silence alone does not trigger this alert.
- `unresolved-delivery`: any unresolved note. Check the original lead and read back before any retry. A lost response, conflict or human edit is not permission to repost. Escalate immediately on exhausted recovery. Preserve evidence; no rep action.

## Shared reporting contract

`TwilioSessionObservation` in `packages/call-transcription/operations.ts` is one current snapshot per durable session, not an event delta. Supply the latest row last on replay. Keep the internal session key out of output. Join on trusted session identity only. Use milliseconds, cumulative recovery attempts (excluding the original attempt), `verified` only after same-lead readback, `unresolved` for outstanding failures, and `null` for unavailable measurements. Do not infer verification from lead creation or completion from a stop event.

The scheduled reader uses bound events, the current finalized version and the current reconciliation attempt counter. The finalizer runs every minute, claims up to eight sessions with two-minute leases and makes six attempts with delays of 1, 2, 4, 8 and 16 minutes before marking available evidence incomplete. A late callback can reopen reconciliation.

The delivery worker checks submitted sessions every minute. A verified note counts only for the current completed version. A newer version makes the older verification unresolved. The monitor performs **zero** provider or CRM retries. It has no invoice feed, so the live report provides estimates only. Before rollout verify lease recovery, alert on exhaustion and confirm linked and pending evidence survives cleanup.
