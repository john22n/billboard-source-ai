# Twilio transcription staging rehearsal (#296)

## Status and authority

**BLOCKED: no approval exists. All live cases below are UNTESTED.** This is a
manual runbook, not evidence of a successful call or release acceptance. Prepared
on `ticket/296` from `integration/twilio-transcription` at `6641bc3` (#294).
Scope: the pre-approval portion of [#296](https://github.com/john22n/billboard-source-ai/issues/296)
under [#287](https://github.com/john22n/billboard-source-ai/issues/287).
Provider-only experiments mentioned in #287 do not satisfy this gate.

Do not run the live steps, call providers, use credentials, deploy, write remote
data or enable capture until the following approvals are recorded:

1. Staging owner approves paid synthetic calls, isolated Twilio destinations,
   test Nutshell writes/readback, spend limit, operators, window and cleanup.
2. Privacy owner approves notice, consent and opt-out **before capture** on every
   route, provider retention/deletion, access controls and sanitized evidence.
3. Staging operations owner separately approves deployment/configuration,
   preview worker invocation and each controlled failure/restart experiment.

Production pilot, widening, cutover acceptance and eventual live-only OpenAI
retirement require separate approvals under [#297](https://github.com/john22n/billboard-source-ai/issues/297).
This document grants none. Do not remove OpenAI; extraction, pricing, uploads
and historical costs remain in scope for regression checks, not retirement.

## Prerequisites (operator checks after approval)

- Name the staging operator, privacy owner, CRM verifier and rollback owner;
  record approval references and exact tested revision privately. Use only
  synthetic identities and approved destinations; disable unintended downstream
  actions, automatic recording and exports. No new audio archive.
- Follow [operations](twilio-transcription-operations.md), including verified
  provider-side deletion of synthetic transcripts, seven-day unlinked retention,
  separately approved linked retention and backups/exports review.
- Use isolated PostgreSQL with migrations `0034` through `0037` applied via the
  approved migration process. Preserve one stable server-only
  `LEAD_CAPTURE_ENCRYPTION_KEY` (base64, 32 bytes) for this database.
- Provision server-side `DATABASE_URL`, `JWT_SECRET`, `TWILIO_ACCOUNT_SID`,
  `TWILIO_AUTH_TOKEN`, `TWILIO_INTELLIGENCE_SERVICE_SID`, `NUTSHELL_API_KEY`,
  `CRON_SECRET` and existing Voice/TaskRouter/browser authentication configuration.
  Preserve `OPENAI_API_KEY` for extraction/pricing/uploads. Confirm test CRM scope,
  accepted rep-to-worker identity and route ownership; never print credentials.
- Set canonical HTTPS `NEXT_PUBLIC_APP_URL` to the approved callback origin.
  If preview protection is used, validate `VERCEL_BYPASS_TOKEN` handling without
  logging its query value. Real Twilio signed POSTs must reach
  `/api/call-transcription/events?sessionId=…` with the exact external URL/query;
  valid associated events return `204`, invalid association/signature `403`.
  Redact callback URLs, forms, headers and exceptions in all logs/traces.
- Only with configuration approval select `TWILIO_LIVE_TRANSCRIPTION_ENABLED=true`
  for isolated **new** calls. Missing session parameters can select the legacy
  OpenAI path; inspect actual traffic rather than assuming the flag proves no
  OpenAI live capture. Set the approved effective
  `TWILIO_TRANSCRIPTION_USD_MICROS_PER_MINUTE` for estimates.
- Retained note capture is distinct from transcription/delivery:
  `NUTSHELL_TRANSCRIPT_CAPTURE_ENABLED` and `NUTSHELL_CAPTURE_ACCOUNT_ID` require
  their own approved eligibility/configuration; do not enable them for this task.

## Script and execution

For **each supported route/answer combination**, run both endings below. Use
Company Routing Number and Sales Rep Number; browser and screened/accepted cell;
simultaneous dial and conference where supported. Record unsupported combinations
with a routing-owner explanation, not a pass. Include first attempt missed then
second accepted, rejection, no answer and terminal overflow as negative controls.
Check unchanged Call Attempt Totals and the two-attempt policy in
[ADR 0001](adr/0001-store-call-attempt-outcomes-in-db.md) and
[ADR 0002](adr/0002-terminal-overflow-number-after-two-call-attempts.md).

1. Complete approved notice/consent before the bridge captures. Observe the
   Accepted Call Attempt, winning leg and trusted session association privately.
   Verify no screening, hold prompts, losing legs, voicemail or overflow audio
   enters the transcript. Do not infer speakers from channel number.
2. Speak this synthetic conversation naturally, with pauses for live updates:

   | Speaker   | Expected words                                                |
   | --------- | ------------------------------------------------------------- |
   | Sales Rep | Hello, this is Billboard Source. How can I help today?        |
   | Caller    | I need a digital billboard in Phoenix for four weeks in June. |
   | Sales Rep | Is your total budget five thousand dollars?                   |
   | Caller    | Yes, five thousand dollars.                                   |
   | Sales Rep | I will check the Phoenix options and pricing.                 |
   | Caller    | Please use Phoenix, not Tucson.                               |
   | Sales Rep | Phoenix is confirmed. I will send a proposal tomorrow.        |
   | Caller    | Yes, that works.                                              |
   | Caller    | Yes, that works.                                              |

   For #301, use the listed opening on call A. On call B the Caller starts
   first: “I need a digital billboard.” Wait for the rep greeting, then finish
   “In Phoenix for four weeks in June.” On call A speak the Phoenix request
   continuously. On B have the rep interrupt with “Yes” during “in Phoenix,”
   before “for four weeks.” Check both openings against the scripted timing
   and available speech intervals, not callback arrival. Keep the interruption
   in place; group only adjacent, touching fragments of one utterance.

   During “I will send a proposal tomorrow,” overlap Caller saying “Please include
   digital options.” Keep both statements and both legitimate repeated replies.
   Before hangup, verify live location, timing and pricing; confirm Phoenix in
   Lead Intake and ensure later extraction does not undo it. No invented price
   is an expected result: compare the UI with the approved staging catalog.

3. **Ending A, rep last:** Caller: “Correction, my total budget is six thousand
   dollars. Caller closing phrase: amber orchard.” Sales Rep: “Six thousand
   dollars confirmed. I will send the proposal tomorrow. Rep closing phrase:
   violet harbor.” Hang up immediately after the rep phrase.
   **Ending B, caller last (fresh call):** Sales Rep: “I will send the proposal
   tomorrow. Rep closing phrase: violet harbor.” Caller: “Correction, my total
   budget is six thousand dollars. Caller closing phrase: amber orchard.” Hang
   up immediately after the caller phrase. Require both closing phrases in each
   call; exercise each ending on a separate call.
4. Submit one Reviewed Lead normally after hangup, even if finalization is
   pending. CRM verifier reads the canonical note back from that same returned
   Nutshell Lead. Compare **all** spoken turns, overlap, repeated replies, final
   correction and closing phrases exactly once with correct `Caller:` /
   `Sales Rep:` labels (allow punctuation/currency formatting only against the
   script). Compare the finalized dashboard dialogue with the saved note's
   dialogue exactly, normalizing only line endings. If order is uncertain,
   verify a separate disclosure outside both dialogues, not an audio-loss
   warning solely for uncertain timing. Check full
   surrounding details, separate Call Notes, no truncation, one lead/one note and
   current-version verification. Lead creation, provider output, HTTP success or
   a stop event alone is not success. No rep copy/check/retry/resend action.
5. Repeat with refresh during speech, dashboard close/logout after submission,
   two tabs, both lead/finalization completion orders, rapid double submission,
   and next call B while call A delivery is pending. Late A events must not enter
   B's intake, transcript or note; another rep must not read A's snapshot.
6. With a separately approved staging fault plan, delay finalization or interrupt
   a worker; recover after its lease without manually reposting. Separately
   exercise rejected CRM writes, lost responses and human-edited notes using an
   approved fault mechanism. No existing staging fault switch is established by
   this runbook. If safe injection is unavailable, mark UNTESTED and block the
   gate. Read back before any write retry; preserve unresolved/newer evidence
   and escalate conflicts instead of overwriting a human edit.

## Workers and measurements

[vercel.json](../vercel.json) schedules finalization and delivery every minute and
health every five minutes in production; previews need approved invocation or a
separate scheduler. After approval only, an operator can run the following once
from a trusted shell. `STAGING_ORIGIN` is the approved HTTPS app origin and
`STAGING_CRON_HEADER_FILE` is a protected, secret-store-provisioned file containing
the Authorization bearer header (never checked in, echoed or placed in a URL).
These requests can call providers, write CRM data and delete expired evidence.

```sh
for worker in finalize-transcriptions deliver-transcripts transcription-health; do
  curl --silent --show-error --fail --output /dev/null \
    --header "@$STAGING_CRON_HEADER_FILE" \
    --write-out "$worker HTTP %{http_code} request_seconds=%{time_total}\n" \
    "$STAGING_ORIGIN/api/cron/$worker" || break
done
```

Require `200` and `Cache-Control: no-store`; inspect aggregate response metadata
privately. `401` means authorization failed; health returns `503` for missing
secret/unavailability; finalization/delivery return `401` for missing secret and
`503` on work failure. Do not loop aggressively: invoke on the approved cadence
until due work drains, respecting backoff. Finalization claims eight sessions
with two-minute leases, six attempts and 1/2/4/8/16-minute retry delays. Delivery
claims eight, has six attempts, two-minute interrupted-attempt recovery and
exponential retry delays; interrupted lead creation uses longer exponential
waits. A late callback can reopen reconciliation; an older note verification is
not verification of a newer version. See the operations guide for escalation.

Use a shared UTC clock and record relative milliseconds for bridge/provider
start, first final, first dashboard final, hangup, completed version, submission
and same-lead readback. Report provider-start → first-final, hangup → finalized
and hangup/submission → verified separately. Request duration above is **not**
transcription latency. Investigate first-final >10 seconds, finalization >60
seconds, missing samples, any missing track/start/provider error or unresolved
delivery. Alert on failed/no successful health sweep for ten minutes. Thresholds
are investigation gates, not claims that retry exhaustion fits in 60 seconds.

Compare health's rolling 24-hour session counts against observed sessions: one
usage record each, never sum overlapping reports. Elapsed time is not invoiced
minutes; missing rate/timestamps means unknown cost. Reconcile actual invoices
separately. Check no new live OpenAI token/session/audio requests or double paid
capture, while extraction, pricing and uploaded-file transcription still work.

## Sanitized results matrix (pre-approval)

For each eventual run retain only case alias, revision, approval reference,
route/answer/ending, expected/observed verdict, turn/note/lead counts, timing
deltas, aggregate usage and gap/alert codes. Keep identifiers and dialogue in
authorized systems only: no phone numbers, call/session/lead/note IDs, raw logs,
callback URLs, credentials, customer text or unredacted screenshots here.

| Live case (expand each supported combination)                                       | Expected gate                                                              | Observed | Timings / usage |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------- | --------------- |
| Both routing numbers × winning browser/cell × simultaneous/conference × endings A/B | Correct mapping; all turns once; one verified same-lead note               | UNTESTED | Not measured    |
| Miss then accept; rejection; no answer; terminal overflow                           | Same routing/totals; only accepted speech captured; no unsolicited lead    | UNTESTED | Not measured    |
| Live extraction/pricing and confirmed Phoenix after budget correction               | Correct live fields and preserved confirmation                             | UNTESTED | Not measured    |
| Refresh, logout/close, two tabs; both completion orders; double submit              | Durable evidence/delivery, one lead/note, no rep recovery                  | UNTESTED | Not measured    |
| Next call during pending delivery; late callbacks; other rep                        | No cross-call/lead/rep leakage                                             | UNTESTED | Not measured    |
| Worker restart, rejected write, lost response, edited note, outage                  | Bounded recovery or honest incomplete/unresolved evidence; no blind repost | UNTESTED | Not measured    |
| Health, retention/provider deletion, usage, no dual capture/archive                 | Correct counts/cost attribution, approved privacy controls                 | UNTESTED | Not measured    |
| Rollback/drain; manual intake; upload/extraction/pricing regressions                | New calls only switch; original sessions drain; shared features intact     | UNTESTED | Not measured    |

## Evidence limits, stop and rollback

Existing deterministic tests cover [signed routing/association](../app/api/taskrouter/client-status/transcription.test.ts),
[finalization](../app/api/call-transcription/finalization.test.ts),
[snapshot isolation](../packages/call-transcription/tests/provider.test.ts),
[CRM recovery/readback](../app/api/nutshell/create-lead/notes.test.ts) and
[health/cleanup](../app/api/cron/transcription-health/route.test.ts).
Database tests are opt-in (`BILLBOARD_DB_TEST=1`; note tests use
`BILLBOARD_ATTACHMENT_TEST=1`) with disposable PostgreSQL and mocked provider/CRM
boundaries. They do not prove real signed callback delivery, route speaker
mapping, live accuracy/latency, dashboard-to-real-CRM acceptance, invoice accuracy
or safe provider retention. No full live staging harness or approved fault
injection setup has been demonstrated here. No new behavior/test seam is changed
by this documentation-only work; do not describe local fixtures as live success.

Stop on missing speech, unverified delivery, wrong attribution, cross-lead data,
privacy/routing regressions or parallel capture. The rollback owner disables
Twilio selection for **new** calls through the approved configuration/release
process; existing sessions retain their provider, keys and workers until drained.
Never restart the same call on OpenAI, silently fall back, resend notes manually
or erase unresolved evidence. Keep manual intake usable. Record rollback/drain
results as UNTESTED until observed. Missing approvals, unresolved gaps or any
untested supported path keep #296 and the production gate open; #297 is separate.
