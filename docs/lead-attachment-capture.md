# Lead tracing: transcripts, email exchanges, and outcomes

The primary record is the lead's **full call transcripts, full sales/client email exchange, Won/Lost status, and separate Complete pipeline stage**. Attachments are supporting evidence. Capture preserves the original wording and outcome history for future analysis; it does not coach, score, send outreach, or infer why a sale closed.

New platform transcript notes and email exchanges have automatic capture paths, disabled until configured. A separate operator-run importer accepts explicitly reviewed notes, emails, and attachments. Neither capture path writes to Nutshell, updates outcomes, parses PDFs, extracts signals, reconciles contracts, or sends messages.

Only leads created by Billboard Source AI are eligible. Migration `0022_platform_lead_scope.sql` adds `nutshell_leads.platform_created_at`, written when the platform records the ID returned by `newLead`. Capture and reads require that creation record in addition to the operator allowlist. CRM imports, webhook payloads, source tags and a transcript marker cannot enroll a lead. The migration does not backfill existing CRM rows or delete old evidence. A failed local creation-record write leaves the lead ineligible until its provenance is recovered through a separately reviewed operation.

## Storage and identity

Migration `0018_lead_attachment_capture.sql` adds four tables:

- `lead_records`: internal UUID, nullable unique Nutshell API lead ID, provider and account identity. Join `nutshell_lead_id` logically to existing `lead_tracking_state` / `lead_tracking_history`; neither store depends on the other's capture succeeding. Complete remains a pipeline stage and Won a status.
- `lead_capture_runs`: requested email scope, immutable reviewer/decision/reason/time inputs, progress manifest, retrieved detail count and start/end/state. A completed run covers only those requested emails, not all communications on a lead.
- `lead_documents`: per-lead SHA-256, byte length, media type and AES-256-GCM encrypted originals. The UUID is the private storage reference. A random nonce and authenticated lead/hash binding protect each envelope. This local database storage replaces the proposed object-store reference for Phase 1; it does not use Vercel disk or public URLs.
- `lead_document_attachments`: append-only observed source versions, linking each parent email/file occurrence to its document and first capture run. Composite foreign keys prohibit cross-lead document/run references. Same bytes in two emails share a document but retain two occurrences; changed bytes or source metadata append a version.

Migration `0019_lead_note_capture.sql` adds `lead_note_versions`: the original `note`, `noteMarkup`, and `noteHtml` representations are retained together as encrypted content, including the **full transcript and surrounding note text**. No trimming, summarizing, dialogue splitting, HTML rendering or speaker inference occurs. Source note ID/revision, author/origin IDs, content/version hashes, source creation/modification/logged dates and first observation remain separate. A note author is not necessarily a speaker. The logged date is not asserted to be the time of the conversation. Retries deduplicate; edits append versions and leave the earlier transcript accessible.

Migration `0020_lead_email_capture.sql` adds `lead_email_versions`. Each version preserves the complete available `body` and `bodyHtml`, subject, and source From/To/CC/BCC arrays together in encrypted storage. Quoted reply history, signatures, whitespace and Unicode remain intact. Provider failure/automated-reply flags are preserved when supplied, not inferred. Both sales-to-client and client-to-sales messages use the same path; no sender-role guess filters either side. Source email ID/revision, content/version hashes and source created/modified/sent/deleted timestamps link the content to the lead and capture run. A sent timestamp is not proof of delivery or receipt. No message/thread headers are fabricated when Nutshell omits them.

### Email reply provenance and response timing

New encrypted email originals additionally retain nullable `isEmailAutomation` alongside `isAutomatedReply` and `failedToSend`. Null means not supplied, not false. They record `replyProvenance: { "state": "not_exposed", "source": "nutshell-rest-email" }`: the inspected REST and RPC responses for the controlled staging emails did not expose RFC Message-ID, In-Reply-To, References, or a thread ID, and the documented REST email contract supplies no verified reply-link field. A Nutshell email ID identifies a CRM record, not an RFC message or a reply relationship. No headers or links are inferred from subject, recipients, quoted text, or temporal adjacency.

Source sent timestamps remain separate from capture/observation time; delayed capture does not change the original message time. Future turnaround analysis must pair a specific sales message with a specific client reply and record whether that pairing is verified or heuristic, exclude automated replies as appropriate, and leave unavailable or ambiguous timing unknown. This change preserves evidence; it does not implement pairing or calculate response metrics. Provider sent time is not client receipt time.

These fields are additive inside existing encrypted content; no database migration or historical backfill is required. Earlier originals remain immutable and readable: absent legacy reply provenance remains absent, and missing automation flags read as null rather than inferred values. Newly captured content hashes include the added fields; existing hashes are not rewritten.

Email content is saved **before and independently of attachment listing/downloads**. A missing attachment cannot discard the message text. The capture manifest links each email version and attachment occurrence observed in that run; source email ID also joins their histories. Null body fields mean unavailable; `""` means a returned empty body. An excerpt is never substituted for a full body. HTML-only messages are preserved without converting/rendering their HTML. Missing full bodies mark the run partial, even when attachments succeed.

All evidence uses `lead_records.nutshell_lead_id` to join existing `lead_tracking_state.lead_id` and `lead_tracking_history.lead_id`. Those remain the source of observed Won/Lost and Complete history; source imports do not manufacture outcomes. An absent outcome row means not captured, not Lost or incomplete. This logical link supports later comparisons without multiplying outcome observations by the number of emails or notes.

Retries preserve original observation times. Failed/unsupported observations remain visible even after a later successful version; do not count attachment rows as unique documents or infer current availability from an older row. Each run records its own results. Source timestamps and revisions remain separate from capture time. Unknown action time stays null. The attachment metadata manifest is saved before fetching bytes; original-byte observation starts only when those bytes are retained. Authenticated download URLs, integration credentials, and internal Nutshell filesystem paths are not stored as provenance. Original message content stays encrypted and is not emitted in capture logs or metadata reads.

## Explicit scope and authorization

### Transcript identification and note delivery

Platform lead creation writes one qualification note with a standalone `--- CALL TRANSCRIPT ---` line followed by the transcript. Migration `0021_lead_note_delivery.sql` adds nullable `nutshell_leads.note_delivery` metadata: delivery state, returned/verified note ID, expected text SHA-256 and check time. It contains no transcript text. Existing leads remain unknown (null); syncs that do not supply delivery metadata preserve it.

The creation route persists an `attempting` record before sending the note, checks JSON-RPC errors, and reads the lead back to verify the exact text and note ID. `verified` means that read-back succeeded, not that the recording/transcription itself was complete. `rejected` means Nutshell explicitly rejected the request. Timeouts, read-back mismatches, missing notes and interrupted attempts are unknown, never silently successful. If local persistence is unavailable, delivery is not claimed as verified.

The signed-in creator can recover only the original text on that same lead through `POST /api/nutshell/recover-note`. The stored hash must match. Concurrent retries claim a rejected attempt atomically; a read-back first checks for an already-present copy. Unknown/interrupted writes are **read-only reconciliation**, because absence from a delayed listing does not justify another write. No recovery creates a new lead. Unresolved cases need operator investigation rather than a blind resend. The tracing-only release preserves the production form and does not expose a new recovery button. Backend recovery requires the original text, which cannot be reconstructed from its stored hash. Failed delivery remains a recorded gap. This phase adds no background note-delivery retry worker.

For local evidence capture, use the note ID retained during creation/delivery recovery. Historical marker-based transcript discovery has been removed. A missing note is a capture gap, not permission to search other leads or guess a replacement. Read-back still retrieves the newly created lead's notes to locate that specific note ID. Pass it through the reviewed capture scope below; original notes and their revisions remain intact. Subsequent email IDs must likewise be associated with that platform-created lead.

Supply a JSON file for one lead, at most 100 unique email IDs and at most 100 unique note IDs. Either list can be omitted; at least one source is required:

```json
{
  "leadId": 101,
  "emails": [
    {
      "emailId": "201-emails",
      "decision": "confirmed",
      "reviewer": "local-operator",
      "reason": "Reviewed this email's association with the lead",
      "reviewedAt": "2026-12-01T10:00:00Z"
    }
  ],
  "notes": [
    {
      "noteId": 401,
      "decision": "confirmed",
      "reviewer": "local-operator",
      "reason": "Reviewed the lead note containing this call transcript",
      "reviewedAt": "2026-12-01T10:00:00Z",
      "contentKind": "contains_transcript"
    }
  ]
}
```

Use `uncertain` or `rejected` for unconfirmed/unrelated associations. Those decisions remain in the capture log but their contents are not fetched or placed in the confirmed attachment history. A contact or subject match is insufficient confirmation. An email already captured for another lead produces `association_conflict`; the importer never silently moves/copies it. Correcting an existing confirmed association is a separate reviewed operation, not an automatic import behavior.

`contentKind` records the reviewer's classification: `contains_transcript`, `note`, `summary`, or the default `unknown`. The importer does not label an AI summary as spoken dialogue. All three original representations remain preserved regardless of classification.

`createAttachmentCapture` is a server/operator capability with a fixed allowed-lead set. Its `read`, `original`, `noteOriginal` and `emailOriginal` methods enforce that set and account/lead source ownership. `read` returns metadata only; the original-content methods return exact stored content to an authorized caller. The automatic worker derives its single allowed lead and note ID from durable platform delivery records, never HTTP parameters. Do not wire these helpers to request-supplied authorization or render untrusted note/email HTML. Application users have no new original-content retrieval route.

## Automatic platform transcript capture

Migration `0023_automatic_transcript_capture.sql` adds nullable `nutshell_leads.transcript_capture`: state (`pending`, `running`, `captured`), attempts, next-attempt/lease-expiry time, and latest capture-run ID. No plaintext goes in this field. Existing rows stay null: no historical discovery or backfill. Only the platform new-lead path saves pending intent, when the submitted transcript is nonempty, alongside provenance and before note delivery. Ordinary syncs and recovery do not create or reset that intent.

After verified delivery, Next.js `after()` attempts capture without delaying the lead response. Successful note recovery also triggers capture. The `CRON_SECRET`-protected `/api/cron/capture-transcripts` processes one due, verified platform note per invocation on a one-minute recovery schedule. It scans local intents, never Nutshell lead history or transcript markers. It does not fetch emails/files or unrelated notes. There is no day-of-week restriction.

The worker reads the saved note ID from Nutshell, validates account/lead identity, and retains full note text/markup/HTML in the existing encrypted, immutable evidence tables. Provenance records `system:platform-note-delivery`, verification time and expected plaintext hash; this is system verification, not human review. If source text differs from the delivery hash, the observed version is retained with unknown content kind and a `source_changed` gap, not reported as the verified transcript.

Compare-and-swap claims have a two-minute lease. Interrupted work becomes eligible after expiry; failures retry after 1, 2, 4, 8, 16, 32, then 60 minutes. The worker retries rather than waiting for another importer's advisory lock. Versions deduplicate; a stale worker cannot overwrite a newer claim. Capture failure does not change verified delivery or resend the note/lead.

Successful capture resets the consecutive-attempt counter and makes that same recorded note eligible for a revision check after 24 hours. Existing captured intents become eligible at their already-recorded next-attempt time; null intents are never enrolled. Initial capture/recovery takes priority over revision checks, including failed or expired revision claims, which preserve a `recheck` flag in the existing JSON checkpoint. Both share the one-note invocation limit and a 45-second HTTP budget, with existing 20-second per-request deadlines and byte limits. A sustained initial backlog can delay rechecks: this is an eligibility policy, not a latency guarantee. Database stalls still depend on lease recovery.

An unchanged recheck adds a check observation, not another Source Version. Later text or provenance changes append immutable versions; even a return to an earlier original reuses its identity and first retention time. Every attempt records a source attempt timestamp, and a successfully retained response records a check timestamp, including changed text. Access failures and missing note IDs preserve earlier originals and the last successful check; they are not deletion evidence. The original delivery hash/time remain in the scope. A changed text remains `source_changed`, unknown content kind, and a partial run needing investigation; it uses the same bounded failure backoff rather than silently becoming verified delivery.

New transcript manifest observations also hold metadata-only quality observations linked to the exact `noteVersionId`. Method `recognized-line-labels-v1` inspects only plain text after the standalone transcript delimiter. It counts case-insensitive line-start labels `Caller`, `Client`, `Customer`, `Rep`, `Sales Rep`, `Agent`, and `Speaker N`; it does not emit label text, infer identities, merge role aliases, reconstruct turns, or inspect HTML. No recognized labels yields `no_recognized_labels`; exactly one yields `single_label_observed` (only one labelled side is represented); more yields `multiple_labels_observed`, not a completeness verdict. A missing delimiter or unavailable plain text yields `not_assessed` with a null count. Names, timestamps before labels, and other formats may be unrecognized. Speaker identities and completeness always remain unknown, even with verified delivery or multiple labels. Existing versions/hashes are not rewritten or backfilled; legacy quality is absent until another observation. Quality describes the last assessed retained version and remains visible alongside a later access gap.

Rollout requirements:

- Apply the full migration chain through `0023` before deploying code using the new column.
- Use the application's PostgreSQL or Cloud SQL driver. Neon HTTP cannot supply the session locks this evidence store requires. The local CLI's disposable-database restriction remains unchanged.
- Configure server-only `NUTSHELL_CAPTURE_ACCOUNT_ID`, `LEAD_CAPTURE_ENCRYPTION_KEY` (base64 encoding of 32 bytes), `NUTSHELL_INTEGRATION_EMAIL`, `NUTSHELL_API_KEY`, and `CRON_SECRET`. Keep one stable encryption key for that database; key rotation/recovery and retention automation remain outside this phase.
- Set `NUTSHELL_TRANSCRIPT_CAPTURE_ENABLED=true` after permission/configuration checks. Default is off. New intents are saved while disabled; enabling drains those explicit platform submissions, never older null rows.
- Inspect `transcript_capture` and its linked capture-run manifest for gaps. Pending intent with unverified delivery needs note-delivery recovery first. Persistent source changes, missing access and oversized responses require investigation, not a success override. A failed initial local provenance/intent write cannot be safely enrolled automatically.

Local tests use synthetic responses and disposable PostgreSQL. The existing staging baseline was separately validated with one controlled platform-created lead; production migration, deployment, and schedule activation remain separate approval gates. Local edits do not activate this schedule.

## Automatic platform email exchange capture

Migration `0024_automatic_email_capture.sql` adds nullable `nutshell_leads.email_capture`: state (`idle`, `partial`, `running`), attempts, next-attempt/lease-expiry time, last sync time, observed email count, pagination completeness flag, latest error summary, and latest capture-run ID. No plaintext goes in this field. Existing non-platform rows stay null; only platform-created leads (`platform_created_at IS NOT NULL`) are eligible.

Supported direct-lead updates delivered to `/api/webhooks/nutshell` durably mark every eligible platform-created lead for email capture when `NUTSHELL_EMAIL_CAPTURE_ENABLED=true`, independently of outcome tracking and notifications. Migration `0025_email_capture_requests.sql` adds the nullable request token separately from lease/checkpoint JSON, so a webhook cannot invalidate an active worker's checkpoint. Only after persisting these requests does Next.js `after()` attempt capture for up to five leads; a failed request write returns 503. The response does not wait for provider reads. Marked idle leads bypass the normal refresh cooldown, but running leases and partial-work/failure backoff remain protected. A newer request arriving during capture survives that worker's completion. The `CRON_SECRET`-protected `/api/cron/capture-emails` runs every five minutes and processes up to 25 due platform-created leads, prioritizing pending requests and then oldest due work. This recovery scan handles fast-path overflow, missed webhooks, interrupted post-response work, pagination continuation, and email additions that do not emit a supported direct-lead event. There is no Sunday-only restriction. Webhook acceptance is not proof of immediate capture; creation-only lead notifications and initial transcript capture remain unchanged.

Vercel runs cron schedules only on production deployments, not the preview-type staging custom environment; validate staging with explicit authenticated endpoint calls or a separately approved staging scheduler. Each email trigger uses a 45-second budget across its batch. The deadline cancels in-flight identity, timeline, email, and attachment requests; no additional leads start after expiry. Individual upstream failures do not stop other due leads. Remaining work stays eligible for the next invocation; the two-minute lease recovers terminated workers. Monitor oldest pending work and completion before broad rollout; bounded throughput is not a capture-latency guarantee.

The worker verifies account/lead identity (`GET /rest/leads/{id}-leads`), reads up to 20 pages of `findTimeline` (`entityType: 'Leads'`, `limit: 100`, `stubResponses: false`), treats timeline email rows exclusively linked to `leadId` as `confirmed`, and records unlinked or multi-lead emails as `uncertain` in `lead_capture_runs.manifest` without copying them into confirmed `lead_email_versions`. Each slice selects at most 20 references through `createAttachmentCapture`, including at most five previously completed emails for revision rechecks. This reserves at least 15 slots for new/incomplete sources or association gaps when available; unused recheck slots can serve new sources. New/incomplete sources run before rechecks, so slow re-downloads cannot consume their reserved deadline first. Rechecks retain AES-256-GCM encrypted email bodies/headers and supported PDF attachments through the same capture path, including downloading supported bytes even when provider revision metadata has not changed.

When more than 20 uncaptured emails exist within the scanned timeline, the lead stays `partial` and becomes eligible again after 60 seconds. Missing bodies, attachment failures, and uncertain associations also remain partial; stored bodies alone do not suppress retries of incomplete captures. Reported capture counts come from retained-content evidence, not attempted reads. Without a pending webhook request, caught-up active or recently closed leads become eligible after 15 minutes; leads closed more than 30 days ago after 24 hours. Failures back off exponentially from 1 to 60 minutes. These are eligibility delays, not refresh guarantees. Pending requests survive failures and incomplete paginated sweeps; a successful complete sweep consumes only the request token it claimed. Enable with server-only `NUTSHELL_EMAIL_CAPTURE_ENABLED=true` (default off) after applying migrations through `0025`.

Scans checkpoint each parsed page's next-page cursor and pending email references in `email_capture.scan` before email reads, using compare-and-swap against the current lease. A failed/interrupted capture retains the latest checkpoint. The 20-page limit is per work slice, not per lead: subsequent slices continue beyond page 20. Discovery yields earlier after collecting 20 emails or spending 10 seconds reading pages (an already-started request may take its 20-second timeout). Pending references drain in batches of 20 before more pages are read. Uncertain or unavailable messages retain gap evidence without blocking later messages. Malformed association data becomes uncertain when the email ID is valid; malformed email IDs fail the page without advancing the cursor. Interrupted work rechecks completed evidence before retrying. A finished sweep resets to page 1 so later/backdated additions and pagination shifts can be found on a subsequent sweep; offset pagination is not a point-in-time completeness guarantee. Observed counts describe the sweep, not a deduplicated lifetime total. Cursor fields use migration `0024`'s JSONB column; durable webhook requests additionally require migration `0025`.

The checkpoint and email manifest entries share a `sweepId` UUID. Only a fully successful latest attempt from that same sweep suppresses a duplicate read after interruption. An incomplete latest attempt gets retry priority even after an earlier success. This comparison does not depend on application and database clocks agreeing. Remaining rechecks drain at most five per slice before discovery continues. Legacy checkpoints adopt a new ID on resume and may safely repeat a check; unchanged versions deduplicate. Source Version IDs and first observation times remain immutable, including when a source reverts to an earlier version. Sweep counters are not unique-source or lifetime counters; coverage deduplicates source identities independently.

New email/file manifest observations record source-level `attemptedAt` and `checkedAt` metadata separately from first retention and provider timestamps. Failed access (including HTTP 404) is not deletion. Explicit provider `deletedTime` is retained as provenance and reported as `deleted`, without deleting earlier originals. Missing file links or a source disappearing from the timeline are not deletion evidence. A multi-lead association prevents fresh content/attachment reads and marks the email and its historical attachment coverage ambiguous; historical originals remain available to authorized operators, not newly confirmed by that association.

Current rollout limitations: rechecks cover selected emails still visible on the lead timeline, not arbitrary disappeared sources or a complete mailbox. Refresh times (15 minutes active/recently closed, 24 hours after 30 days closed; 60 seconds for pending slices) are eligibility delays, not latency guarantees. A large backlog requires multiple slices; new arrivals beyond the current checkpoint wait for discovery to reach them. Slow provider responses reduce batch throughput, and database stalls are recovered by the lease rather than the HTTP cancellation signal. Existing shared 45-second budgets, two-minute leases, failure backoff and webhook recovery apply to rechecks too. Live Nutshell behavior and scheduler capacity must be validated before enabling this feature. Only email visible to the configured Nutshell account can be captured; this is not direct mailbox ingestion.

## Local execution

The CLI deliberately ignores `DATABASE_URL`, uses a Unix-domain PostgreSQL socket, and always connects to database `billboard_capture_local`. Prepare that **disposable local** database using the full migration journal through `0025`; do not skip migrations or use `db:push`. It must contain synthetic platform creation records for tests, or an explicitly authorized copy of genuine creation records from the application database for a real-data run. The importer does not manufacture provenance from the supplied scope. Earlier instructions to use only the standalone evidence migrations no longer apply.

Required environment:

- `LEAD_CAPTURE_LOCAL=1`
- `LEAD_CAPTURE_PG_SOCKET`: absolute directory containing the disposable PostgreSQL socket, never a shared proxy socket.
- `LEAD_CAPTURE_PG_USER`: local database user (defaults to `postgres`).
- `LEAD_CAPTURE_ENCRYPTION_KEY`: base64 encoding of 32 random bytes. Keep it outside the repository, logs, scope files and scratch backups. Keep the same key for the lifetime of that local database; losing it makes originals unreadable. Key rotation/production key management is not implemented.
- `NUTSHELL_CAPTURE_ACCOUNT_ID`: expected REST `meta.instanceId` for the configured single CRM account.
- `NUTSHELL_INTEGRATION_EMAIL` and `NUTSHELL_API_KEY`: server-only credentials with authorized read access.

Run `pnpm exec tsx scripts/capture-lead-attachments.ts --scope <reviewed-scope.json>` only after approval for any real-data capture. Output contains only run ID/state; partial or failed capture exits nonzero. This implementation was validated with synthetic responses, not a new production backfill.

For synthetic data, keep local database/scope files in `.amp/in/orb-backup/`. Do not put real sensitive originals, keys or credentials in repository fixtures or scratch backups. Use a restricted disposable directory outside synced source storage for an authorized real-data run. Remove that database and its backups when the approved retention period ends. Deleting a `lead_records` row cascades to all its local originals, attachment metadata and capture runs; that is a destructive operator action, not an automated policy. No derived copies exist in this phase.

## Coverage and safe failure

Email details are fetched even with empty bodies. The email ID, account instance, attachment IDs and parent IDs must agree. Related file rows must exactly cover the email's `links.files`; missing or malformed attachment listing data produces a visible `attachment_listing_failed` gap while retaining the email, not an empty success. This importer makes explicit single-email detail reads, not timeline pagination; `pages_retrieved` counts validated email details. There is no opaque cursor to resume. Rerun the same bounded scope to recover; completed observations deduplicate.

For notes, a REST lead read validates account/lead identity, then one read-only `getLead` RPC supplies its notes. Only the reviewed note IDs are retained. Missing IDs, malformed/stub-only notes or inconsistent associations produce gaps, never invented transcripts. The lead-response ceiling is 5 MiB; an oversized response fails visibly rather than silently dropping notes. A completed run is not a claim that the RPC returned every historical note. `pages_retrieved` also counts the two validated lead reads when both succeed. No extra timeline crawl or transcript extraction is performed.

Only exact `https://app.nutshell.com/rest/emails/{emailId}/files/{fileId}` downloads are authenticated. Alternate origins, query strings, userinfo and redirects are rejected. Network/body reads have a 20-second deadline, REST lead metadata a 2 MiB ceiling, and full email responses and PDFs a streamed 10 MiB ceiling independent of Content-Length. Oversized responses fail visibly; the importer never slices a message to fit and calls it complete. MIME and PDF magic bytes must agree. Unsupported, unavailable, inaccessible, truncated and quarantined attachments retain metadata, not unsafe response bodies.

`captured` means original bytes were retained, **not** that a PDF is safe, readable, unencrypted or signed. Inspection is `not_parsed`: no rendering, OCR, decompression, signature checking or embedded-content execution occurs. Detecting encrypted/unreadable pages and sandboxing parsers belongs to the later extraction phase. Do not feed originals into an unsandboxed parser or inline browser preview.

Runs persist progress incrementally. A caught storage failure attempts to mark the run failed; a process crash or unavailable database can leave `running` plus pending manifest entries. Treat those as interrupted/unknown, not completed. Retrying creates a new run without rewriting the previous evidence. Local captures serialize with a PostgreSQL advisory lock, including cross-lead association checks.

## Admin metadata coverage report

`GET /api/nutshell/lead-tracking/{nutshellLeadId}/coverage` is admin-only and returns `Cache-Control: no-store` on success and handled errors. It does not require an Outcome Observation to exist. A lead without local `platform_created_at` provenance returns 404; an account mismatch or unreadable evidence fails closed with 503. Reads never enroll leads, contact Nutshell, schedule work, or change originals. The existing tracking-history endpoint and dashboard are unchanged.

The report uses the original evidence tables, delivery/retry checkpoints, and authoritative outcome snapshot. It includes the recorded creation timestamp, expected delivered note identity and verification state, note/email/attachment counts, source-level latest check state, outstanding retry/investigation flags, and the email scan's next page, pending count, pagination state and most recently recorded sweep completion. Pending uncertain references remain ambiguous, not confirmed evidence. Delivered-note verification is not proof of transcript completeness.

Counts have distinct denominators: `uniqueSources` counts note IDs, email IDs, or email/file occurrence pairs; `versions` counts immutable version rows (including missing/unsupported metadata versions); `attempts` counts persisted manifest appearances, including association decisions, not network requests. `retained` counts sources with any retained original. Latest missing/inaccessible/unsupported/ambiguous/unknown states can overlap that historical retained count. Worker counters are separately labeled and reset after successful processing. Sweep `observedEmailCount` is not a lifetime unique-source count.

Email body availability is `missing`, `empty`, or `nonempty` for the latest retained observation, including a re-observation of an earlier version. Sources never retained have no body classification. Because legacy rows do not store an empty-body flag, the existing authorized original reader decrypts the selected version server-side and reduces it to availability; the response contains no content, subjects, addresses, filenames, hashes, reviewer explanations, or ciphertext. The endpoint therefore requires the existing account ID and encryption key, but not provider credentials or enabled capture flags.

Freshness uses the existing worker eligibility policy: 15 minutes for active/recently closed email evidence, 24 hours when closed over 30 days ago, 24 hours for notes with recorded transcript intents, and one hour for outcomes. Retry backoff does not make an old observation fresh. These are assessment thresholds, not a latency promise. Notes without a recorded capture intent have `not_scheduled` freshness. No Outcome Observation means `unknown` with null status and Complete; an old observation is `stale`. Won and Complete remain independent.

Only the note identified by the transcript delivery gets the transcript schedule. When every inspected email explicitly lists zero files and there are no historical attachment sources, attachment checks reflect the email listing times and freshness. The report does not count a file download. Uninspected or failed listings cannot establish an empty result.

The report uses new source-level attempt/success timestamps when available, falling back to manifest run timestamps for legacy observations and notes. A successful email check means a validated source response was retained, not that its body or attachments are complete; a failed later read preserves the last successful timestamp. Explicit deletion is a separate count that can overlap historical retention and requires investigation. Source attempts count persisted selections, not network requests. New email and transcript worker claims persist `lastAttemptedAt` in their existing JSON checkpoints before provider reads, preserving it through failures, continuation and completion under the existing lease fencing. Coverage exposes it as `checks.lastWorkerAttemptedAt`; `checks.lastAttemptedAt` is the latest source or worker attempt. A worker claim does not assert that every source was fetched. Attachment attempts remain source-only. Legacy absent worker timestamps and outcome attempt times remain unknown; nothing is reconstructed from counters or lease expiry. Failures before a durable claim cannot be reported as persisted attempts.

Every known source exposes its own `freshness`. Category freshness prioritizes any stale source, then any unknown check; a fresh source cannot hide an older one. With no known email sources, freshness uses the latest successful worker slice, allowing checked-empty to remain distinct from never checked. Freshness is not completeness: `checks.lastSuccessfulAt` is the latest successful source check (or, for email, worker slice), **not a full-scope success time**. Inspect discovery/checkpoints and gaps independently. Earlier email sweep finish times are unavailable once the current checkpoint replaces them. A finished sweep may still contain gaps and means only traversed provider-visible lead-timeline scope, never complete mailbox coverage. Notes and attachments have bounded selection scopes, not mailbox sweeps. Reads are observational across existing stores, not a transactionally frozen cross-worker snapshot. The additive checkpoint/manifest JSON fields need no migration or historical rewrite. No historical backfill, rollout, or PDF processing is introduced.

## Phase 1 coverage contract and downstream analysis gate (#193)

Coverage carries `contractVersion: "lead-evidence-coverage-v1"`. The version covers the metadata semantics above: recorded eligibility, expected sources, scoped discovery/checkpoints, source/version/attempt denominators, per-source availability and freshness, retry/investigation flags, independent outcomes and limitations. Breaking semantic changes require a new version; consumers must not infer compatibility from a successful HTTP response or an earlier completed Capture Run.

The reusable server capability for #194/#197 is:

```ts
const gate = await capture.analysisGate(leadId, 'lead-evidence-coverage-v1')
```

It calls the same authorized `coverage` read, enforcing the fixed allowed-lead set, recorded platform creation and retained account ownership. Missing provenance throws rather than enrolling the lead. Account mismatch, decryption failure and database failure fail closed. The result contains:

- `coverage`: the complete metadata coverage record, including limitations, independent of extraction or scoring.
- `contractAccepted`: exact match with the caller's required version; an unknown version is false.
- `individualInspectionAvailable: true`: authorized metadata inspection remains possible even with gaps. This is not permission to extract, score or compare.
- `available`: false by default. #194 permits true only with an accepted contract and a valid account-bound recorded approval in operator deployment configuration (below).
- `outstandingGates`: `production_coverage_capacity_assessment`, `retention_duration_approval`, `permitted_readers_approval`, `deletion_handling_approval`, and `encryption_key_recovery_rotation_approval`; empty only when that recorded approval validates.
- `comparisonRequirement: "disclose_or_exclude_gaps_for_stated_question"`: a downstream comparative caller must record its question, selection/exclusion rules and coverage differences, not silently drop or interpret gaps as absent follow-up.

HTTP callers must require an admin session **before** constructing this capability, return non-cacheable responses, supply the required version from server code rather than request data, and refuse analysis unless both `contractAccepted` and `available` are true. Authentication is a route responsibility; this service method is not an HTTP authentication substitute. The existing admin coverage endpoint remains inspection-only. #194 adds the derived analysis API below, not a model call or UI.

Existing capture/tracking flags and encryption configuration do not establish analysis approval. `LEAD_EVIDENCE_ANALYSIS_APPROVAL` is server-only JSON maintained by authorized deployment operators, not an HTTP setting or boolean. It requires exactly `accountId`, `approvedBy`, `approvedAt` (ISO timestamp, not in the future), and five HTTPS evidence-reference URLs: `capacity`, `retentionPolicy`, `permittedReaders`, `deletionHandling`, `keyRecoveryRotation`. URLs must be valid HTTPS without embedded credentials. Missing, malformed, extra-field or wrong-account configuration closes the gate. These references must identify approved records for the target deployment, including an explicit retention duration/purpose covering derived content and backups; the implementation deliberately does not invent a duration. The code validates reference structure and account binding, not the truth or approval authority of external documents. Operators are responsible for checking the records and restricting configuration access. No URL is fetched. No approval is present or asserted here. Tests use clearly synthetic example.test references only. Removing the configuration closes both analysis reads and writes without removing originals or revisions.

## Human-reviewed analysis API (#194)

`GET` and `POST /api/nutshell/lead-tracking/{nutshellLeadId}/analysis` require a current admin session and return `Cache-Control: no-store` on all handled responses. Both use server-selected `lead-evidence-coverage-v1`, recorded platform eligibility and account ownership. No provider request is made. Invalid IDs/bodies/references return 400, unauthorized users 403, ineligible leads 404, stale/cross-lead revision targets 409, oversized bodies 413, non-JSON writes 415, and closed approval or storage/key/session failures 503. Cross-origin writes are rejected; JSON bodies are bounded to 400,000 bytes even without Content-Length.

POST accepts a strict object:

- `category`: `starting_condition` or `salesperson_action`. The latter requires `dimension: "action"`; starting conditions require one of `purpose`, `market`, `requested_locations`, `budget`, `intended_start`, `decision_participants`, `readiness`.
- `statement`: nonempty text, at most 10,000 characters.
- `knowledge`: `supported` or `unknown`. Supported requires `reviewStatus: "reviewed"` and at least one valid reference. Unreviewed assumptions can only be unknown.
- `reviewStatus`: `reviewed` or `unreviewed`. `claimantRole`: `customer`, `salesperson`, `provider_system`, or `analyst_inference`. This is human attribution, not a speaker-identity classifier.
- `evidenceBasis`: `retained_text` (default) or `document_content`. Document-content statements must remain unknown; PDF bytes are never accepted as textual evidence.
- `location` and `offer`: explicit nullable, lead-local human scope labels, at most 1,000 characters each. They do not establish verified inventory identity or acceptance. Later tickets must not interpret one scope as every location/offer on the lead.
- `definitionVersion`: nonempty human extraction/review definition identifier, at most 200 characters.
- `references`: up to 30 strict objects `{kind, versionId, field, start, end, passage}`. Kind is `note` or `email`; versionId is an exact retained UUID. Note fields are `note`, `noteMarkup`, `noteHtml`; email fields are `subject`, `body`, `bodyHtml`. Offsets use JavaScript UTF-16 code units with inclusive start/exclusive end. Passage must exactly equal that slice, nonempty and at most 10,000 characters. HTML references use raw retained HTML, not rendered text. No normalization, substring-only lookup or semantic verification occurs.
- For revision only, supply both `factId` and `expectedRevisionId`. Omit both to create. Revisions are serialized per lead; concurrent stale writes receive 409. No last-writer overwrite or HTTP delete exists.

Reference validation uses the existing immutable original readers (including integrity verification), the captured confirmed scope, present coverage association state and cross-lead source identity checks. A source belonging to another lead, ambiguous/rejected association, wrong field/version, missing body or mismatched passage is rejected even for an unknown statement. Unknown statements may have no references. Missing/stale/inaccessible evidence does not imply absence; a previously retained and confirmed original may still be cited with the coverage limitations visible.

An uncertain or conflicting association recorded against another lead in the same account marks the original source and its attachments ambiguous, even when capture refused the second copy. Refreshing the original does not settle ownership. A reviewer must explicitly reject the competing association on the other lead. This preserves the original and the dispute history without exposing another lead's details.

POST returns `{fact, coverage}`. Server-added fact fields are `leadId`, `factId`, `revisionId`, `revision` (1-based), `supersedesRevisionId`, `recordedBy`, `reviewerId`/`reviewedAt` (null for unreviewed), `extractedAt`, `provenance: {kind:"human", model:null, definitionVersion}`, and the approval record used. Reviewer and recorder IDs come exclusively from the authorized session. Each reference adds `sourceId`, `captureRunId`, `versionHash`, `sourceRevision`, `sourceTime`, `sourceModifiedAt`, `firstObservedAt` and `attribution: "text_identity_verified_not_semantically_verified"`. Source time uses retained note occurrence/logged/created time or email sent/created time, in that order, and remains null when absent. It is not the extraction timestamp or independent verification of an event.

GET returns `{contractVersion:"lead-evidence-analysis-v1", coverage, facts, history, limitations}`. `facts` contains the latest revision of each fact plus `currentlySupported`; this requires supported knowledge and references that still pass validation. A newly ambiguous association makes it false with `supportLimitation`, without rewriting historical reviews. `history` contains every immutable interpretation, ordered by revision then creation time/ID, and is audit history, **not a list of currently confirmed facts**. Contradictory statements/revisions are preserved, not automatically resolved. Matching passages does not prove a statement follows from them; the human reviewer must inspect semantics, scope and attribution. Explicit unknown statements are the safe representation of insufficient evidence.

The reusable server boundary is `createEvidenceAnalysis({pool, accountId, encryptionKey, leadId, reviewerId}).read()/write(input)`. #195 extends that boundary for constraints below; #196 adds milestones/classification below without storing new originals or bypassing reference checks. #197 must consume current facts with coverage and the stated comparison limitations. Comparisons are not implemented by these slices.

Migration `0027_lead_analysis_revisions` adds an additive derived revision table and its Drizzle snapshot/journal. Only opaque IDs, revision counters and creation timestamps are plaintext. Statements, passages, scope labels, attribution, review identity, provenance and approval references are AES-256-GCM encrypted with the existing capture key, with account/lead/revision-bound authenticated data. Originals are not copied or rewritten. Local deletion of a Lead Evidence Record cascades to derived revisions; this is a storage constraint, not approval for deletion automation. Key recovery/rotation and retention execution still require the operational decisions below. Reads observe coverage and revisions, not a transactionally frozen provider/capture snapshot; consumers must honor returned limitations and re-read before decisions. Production volume/capacity must be assessed before enabling this per-lead full-history report.

### Linked constraint interpretations (#195)

The same GET/POST route, approval gate, encrypted revision table and `lead-evidence-analysis-v1` envelope now accept three additional category/dimension pairs. No migration, original store, provider call or activation is introduced:

- `customer_obstacle` / `obstacle`: a customer-attributed need or obstacle, using the existing exact retained-text references.
- `customer_response` / `response`: customer attribution plus a required `response` classification of `accepts`, `rejects`, `obstacle_remains`, or `unknown`. `accepts` requires supported knowledge and explicit human review. The session-bound reviewer, review timestamp and definition version are accountable provenance for this semantic judgment; exact passage matching does **not** prove acceptance, speaker identity or scope.
- `constraint` / `resolution`: an analyst-attributed interpretation with `references: []` and a required strict `constraint` object. It links existing facts instead of duplicating their passages:

```json
{
  "state": "customer_confirmed",
  "obstacle": { "factId": "<obstacle UUID>", "revisionId": "<review UUID>" },
  "action": {
    "factId": "<salesperson action UUID>",
    "revisionId": "<review UUID>"
  },
  "response": {
    "factId": "<customer response UUID>",
    "revisionId": "<review UUID>"
  }
}
```

All three link keys are required but nullable. `response` classification is only permitted on customer-response facts; `constraint` is only permitted on constraint facts. Existing starting-condition and salesperson-action payloads remain valid.

Every supplied link must resolve to the latest reviewed, supported, retained-text fact on this lead, of the corresponding category and claimant role (customer for obstacle/response, salesperson for action). Its `location` **and** `offer` must exactly equal the constraint's labels, including nulls. Null is unspecified scope, not a wildcard. Labels are human-assigned lead-local identities, not inventory verification. A response about two locations needs separately scoped interpretations; acceptance of A cannot satisfy a B constraint. Wrong lead, role, scope, superseded revision or invalid source support returns 400.

Resolution requirements are conservative:

| State                   | Required linked evidence                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `customer_confirmed`    | Obstacle, salesperson action, and reviewed customer response classified `accepts`.                                                                      |
| `action_documented`     | Obstacle and salesperson action, with no response link or a supported reviewed noncommittal response classified `unknown`; acceptance is not evidenced. |
| `explicitly_unresolved` | Obstacle and customer response classified `rejects` or `obstacle_remains`; action is optional.                                                          |
| `unknown`               | Insufficient evidence; all links may be null. Any supplied link must still validate.                                                                    |

An `unknown` response classification can describe supported customer words such as “I'll consider it”; it is distinct from unsupported knowledge. Any linked response still requires current supported, human-reviewed evidence in the same lead/location/offer scope. `accepts`, `rejects`, and `obstacle_remains` cannot support `action_documented`; they retain the distinct confirmation and unresolved semantics above.

Unknown state requires `knowledge: "unknown"`; every other state requires supported knowledge and a reviewed constraint interpretation. A missing obstacle or missing response cannot establish confirmation. Won/Complete observations, seller proposals and later signature notices are not customer-response links and cannot satisfy confirmation. Uncertain dialogue stays unknown rather than being reconstructed. The linked structure does not assert a verified email reply relationship or infer timing; exchange and milestone work remains #196.

Constraint validation additionally requires each linked Source Version to be the last successfully observed version of that source in the existing capture manifests, with present retained association and no stale freshness flag. This uses observations rather than first-retention order, so a source reverting to an earlier immutable version can be reviewed again. Revised, ambiguous, deleted, inaccessible, missing or stale sources cannot establish a current resolution. A retained note without scheduled freshness may still support a review; that is not a freshness guarantee. Ordinary #194 facts may continue citing historical originals, but constraints apply the stricter current-support check.

GET adds `currentResolution` to constraint facts. If any link or source no longer validates, it returns `currentResolution: "unknown"`, `currentlySupported: false` and `supportLimitation`; the stored `constraint.state` and all historical reviews remain unchanged. Consumers must use **currentResolution**, not the historical state, for current conclusions. Revise a constraint with the same `factId` and `expectedRevisionId` to record a changed interpretation or new links. Revising a linked fact invalidates old links until the constraint is reviewed again, even if its passage is unchanged. The report retains coverage, transcript-quality observations and the explicit missing-dialogue/unavailable-reply limitation. Null links report unavailable components, not proof that no conversation happened.

Contradictory human interpretations are retained, not reconciled by a semantic classifier. Reviewers must consider contrary evidence and revise the same fact/constraint identity for a changed interpretation; unrelated fact identities are not automatically merged by matching labels. The API enforces evidence identity, scope and attribution contracts, not the truth of a human's semantic classification. Reads are observational, not a frozen capture snapshot; re-read before decisions. Synthetic tests establish these boundaries, not live coverage or policy approval.

### Exchanges, replies, milestones and timing (#196)

The same admin route, approval gate, revision mechanism and encrypted store accept three additional category/dimension pairs (both fields have the same value): `exchange`, `reply_relationship`, `milestone`. Their respective strict objects are allowed only on that category. Supported interpretations require reviewed retained **body/note text**, never just subjects, flags, chronology or document bytes. Exact passage matching verifies text identity only. Human reviewers must check semantics, contradictions, attribution, scope and whether text is new or quoted. These are not automated classifiers or payment/signature validators.

- `exchange: {classification, basis}`: classification is `personal`, `automated`, `newsletter`, `quoted_history` or `unknown`; basis is `human_content`, `provider_flags` or `unavailable`. Known classifications require supported knowledge and `human_content`. Flags can inform review but cannot establish a known classification. Mixed messages should have separately cited passage-level interpretations, not inflated whole-message counts.
- `reply: {status, basis, from, to}`: status is `verified`, `heuristic` or `unavailable`. Verified requires `explicit_reply_text`; heuristic requires `chronology`. Both link latest supported/reviewed exchange facts with `{factId, revisionId}`. Both labels (`location`, `offer`, including null) must match exactly and both exchanges must belong to this lead and distinct source identities. Reply references must cite the replying (`from`) exchange's Source Versions. Verified additionally requires both exchanges classified personal. A reviewer must inspect the explicit response linkage, not infer it from chronological adjacency. Unavailable requires unknown knowledge, `basis: "unavailable"` and both links null. No response-time calculation is performed.
- `milestone: {kind, status, basis, independentReferenceIndex?}`: kind is `signature`, `payment`, `creative_approval`, `production`, `installation` or `launch`. Status is `reported`, `independently_verified` or `unknown`. Reported requires `event_report`, or `signature_notice` for signature only. Independent verification requires `independent_text_record`, analyst attribution, and a positive `independentReferenceIndex` identifying a corroborating reference from a source distinct from `references[0]`. The reviewer must establish independence and actual confirmation; two versions of one source cannot qualify. Signatures cannot be independently verified by this text-only contract. A notification reports signature, not inspection of an executed contract. `payment_method_choice`, `metadata`, `document_content` and `unavailable` bases can only yield unknown. Unsupported milestone status requires unknown knowledge; it is not evidence of non-occurrence.

Optional `eventTime: {at, referenceIndex}` (or null/omitted) records an **explicitly evidenced event time**, not a source timestamp. `at` is an ISO datetime with timezone; the nonnegative index selects a retained non-subject passage supporting that precise time. It requires supported, human-reviewed retained-text evidence. Reviewers must leave it null when the passage only says “paid”, “yesterday” without a defensible anchor, or otherwise lacks precision. The server does not semantically parse dates. Never copy note logged/created time, email sent time, capture time or review time into this field merely because those timestamps exist. A late-created note may report an earlier event, but its source time alone cannot establish that event's time.

GET adds these **current** fields for #197: `currentExchangeClassification`, `currentReplyStatus`, `currentMilestoneStatus` on their respective categories, and `timing` on every fact. All new interpretations (and any fact supplying eventTime) require current Source Version support using the same last-observed manifest, retained association and freshness checks as constraints. Invalid/revised links or sources downgrade current classification/status to `unknown` / `unavailable`, `currentlySupported` to false, and timing phase to unknown. Historical objects and revisions remain unchanged. Existing constraint payloads and `currentResolution` semantics are unchanged.

`timing` contains:

- `phase`: `pre_close`, `closing`, `post_close`, or `unknown`. Every event, including signature, requires both explicit event time and recorded close time; equality is closing. Unknown/unsupported facts and missing times remain unknown. A post-close signature is post-close, not chronologically closing.
- `analyticalRole`: `closing_evidence` for supported signatures regardless of phase, `unknown` when unsupported, and null for other supported facts. Signatures are never independent early predictors, even when their chronological phase is pre-close. Null does not assert predictor eligibility.
- `eventAt`: the reviewed explicit event timestamp, or null. This is preserved for audit even if current support is lost; use phase and currentlySupported, not this value alone.
- `recordedCloseAt`: a valid timezone-qualified `closedAt` from the authoritative `lead_tracking_state.snapshot` while status is won/lost/cancelled, otherwise null. Legacy `nutshell_leads.closed_at`, baseline observation time, observed Won/Complete, and sync time are **not** substitutes. Reopening invalidates current close comparison until another authoritative close is recorded. This is provider-reported close, not an independently reconstructed exact transition.
- `closeObservedAt`: snapshot sync time, separately retained as observation time; `eventTimeBasis` is `human_reviewed_explicit_passage` or `unknown`; `closeTimeBasis` is `authoritative_provider_snapshot` or `unknown`.

Source times remain on references, capture times remain `firstObservedAt`/capture-run provenance, and review/extraction times remain `reviewedAt`/`extractedAt`. POST returns the immutable interpretation, not a timing report; GET computes current timing against the current authoritative snapshot. #197 must consume GET's current fields with coverage, separate reported from independently verified milestones, exclude closing/post-close/unknown timing from early predictors, keep Won separate from Complete, and never aggregate history as confirmed events. Conflicting human interpretations are not automatically reconciled; revise the same fact identity and explicitly disclose unresolved contradictions. This does not prove live completeness, causality, payment reconciliation or document execution.

### Descriptive comparison report (#197)

`POST /api/nutshell/lead-tracking/comparison` is an admin-only **read**, with `Cache-Control: no-store` on handled successes/errors. It uses the same account configuration, approval and per-lead `createEvidenceAnalysis(...).read()` / Phase 1 coverage contract. No provider requests, model calls, writes, enrollment, UI, or new approval defaults are introduced. The selection is recorded in the returned report, not persisted to a second store. The server capability is `createEvidenceComparison({pool, accountId, encryptionKey, reviewerId}, selection)`; only authenticated admin adapters may call it.

Send a strict JSON object, for example with synthetic IDs:

```json
{
  "leadIds": [101, 102, 103],
  "question": "Which reviewed conditions and actions are documented by outcome?",
  "selectionRules": "Explicit convenience selection enriched for Won; not a population sample",
  "selectionKind": "outcome_enriched",
  "observationWindow": {
    "start": "2026-12-01T00:00:00Z",
    "end": "2027-01-01T00:00:00Z"
  },
  "gapPolicy": "disclose"
}
```

`leadIds` contains 1–100 positive 32-bit IDs; duplicates are normalized in first-selection order and disclosed by requested versus selected counts. `question` (1–2,000 trimmed characters), `selectionRules` (1–4,000), `selectionKind` (`cohort` or `outcome_enriched`), timezone-qualified start/end with start before end, and `gapPolicy` (`disclose` or `exclude`) are mandatory. The analyst must explain selection bias and why the gap policy suits the question. Calling something a cohort does not validate its sampling design. Neither selection kind produces conversion estimates, causal claims, or salesperson rankings.

**Window semantics are deliberately limited and explicit:** start is inclusive, end exclusive. This is a window on the **current retained view**, not a historical as-of reconstruction. Only the current outcome snapshot is used, and only when its last successful observation time lies inside the window. Outside/absent snapshots produce unknown outcome and unknown Complete; historical outcome rows are never substituted or counted. Evidence facts are windowed by currently supported human-reviewed `timing.eventAt`, never source/capture/review timestamps. Known outside-window events are omitted from analytical cells and disclosed in each lead's `evidenceWindow.outside`. Undated or unsupported event times remain in separate `window: "unknown"` cells. An undated current classification remains interpretable there, but is **not** within-window evidence. `timing.phase` independently separates pre-close, closing, post-close and unknown for all events, including signatures. Signatures retain their separate closing-evidence analytical role, never early-predictor eligibility. Baseline Won/Complete is not a close time.

Customer-confirmed and explicitly unresolved constraints use the reviewed event time of the linked customer response. An action-documented constraint uses the linked salesperson action's event time, even if a later noncommittal response exists. Missing, invalid or unsupported links and undated events leave timing unknown. The constraint does not assert a new date or duplicate the linked passage.

The `lead-evidence-comparison-v1` response contains:

- `dimensionRoles: {"milestone.signature": "closing_evidence"}` identifies the signature dimension's analytical role independently of its chronological cells. This is a dimension classification, not evidence of a supported signature on every lead. No signature cell is an independent early predictor, including `pre_close` cells.
- `selection`, `generatedAt`, and `counts: {requested, selected, included, excluded}`. Every unique selected ID is accounted for. Unknown/ineligible IDs have explicit `ineligible_or_unknown_lead` exclusions without enrolling them; account/key/database/approval failures abort the entire report rather than removing a lead silently.
- Five fixed `groups`: `won`, `lost`, `cancelled`, `unresolved` (Open/Pending), and `unknown`. Each includes unique lead count/IDs, independent `complete: {yes, no, unknown}` counts, per-category counts of leads with retained/missing/ambiguous sources or stale/unknown checks, and counts of leads with each disclosed gap. Historical retained originals do not establish current availability; retained and gap counts can overlap.
- `dimensions` in each group: the seven starting-condition dimensions separately from salesperson actions, obstacles, customer responses, current constraint resolution, current exchange classification, current reply status, and each of the six milestone kinds. Each cell is `{state, phase, window, leads}`. Starting conditions/actions/obstacles use `documented` versus `unknown`, not invented semantic scores. Other cells use only current supported classifications/statuses. Missing facts are unknown, not rejection, no action, no payment or unresolved constraints. Only actual supported `rejects` / `explicitly_unresolved` evidence earns those states. Superseded revisions never contribute.
- `leads`: current metadata coverage, classified outcome/Complete, outcome-window status, current-fact window diagnostic counts, and gap reasons for every eligible inspected lead, including gap-excluded leads. The diagnostic `evidenceWindow` counts **latest facts**, not leads or events; they are never a comparison denominator. Current coverage is explicitly **not** reconstructed/window-filtered historical coverage. Original statements, passages and review history are not returned; inspect the authorized per-lead analysis report for provenance.
- `exclusions` with IDs/reasons and explicit interpretive `limitations`.

Every analytical cell counts a lead at most once even with duplicate facts, Source Versions, retries or history. A lead may appear in several cells because of different locations/offers, phases or contradictory human interpretations; do not sum them as mutually exclusive outcomes or extrapolate one accepted location to all locations. This report does not reconcile semantic contradictions or rank readiness/actions.

`disclose` retains eligible leads with gaps and makes those gaps visible beside each group. `exclude` is a conservative whole-lead **capture-coverage and outcome** policy: it excludes any lead with a reported retry/investigation/source/freshness/discovery/transcript-quality gap or unknown/stale/outside-window outcome. Missing analytical dimensions, unsupported interpretations and unknown event timing remain disclosed rather than being treated as proof of failed capture. Thus a lead with checked source coverage but no reviewed facts can remain included with unknown analytical cells. Known outside-window facts are omitted under both policies. Choose `disclose` when excluding coverage gaps does not fit the stated question; exclusion may legitimately leave an empty sample. This is not a complete-communications certification. Ordinary coverage limitations (including unrecognized speakers and scoped discovery) remain applicable even when no specific gap flag exists.

Unauthorized sessions return 403 before reading data. Cross-origin requests return 403, non-JSON 415, malformed/invalid selection 400, streamed bodies over 20,000 bytes 413, and closed approval/storage/account failures 503. Approval cannot be supplied through the body. Reads are bounded by selected IDs but sequential, non-transactional and potentially expensive because they reuse full per-lead evidence validation; production capacity is still unassessed. No historical as-of report, persistent report audit store, complete communication claim, semantic extraction or conversion estimate is promised.

The existing disposable capture suite exercises the public HTTP boundary with asymmetric groups (two Won, one Lost, one Cancelled, one unresolved, one unknown), independent Complete, duplicate IDs/facts/source observations/review history, unknown/ineligible selections, strict exclusions, pre/post/undated evidence, a baseline without close time, explicit rejection versus absent response, source-revision invalidation, and inclusive/exclusive windows. Synthetic approvals do not authorize production activation.

### Outstanding production release decisions

All five gate items above are **outstanding**, not approved by the synthetic test run. Before any production activation, record the target environment, code revision, assessment window, responsible reviewer, evidence links, decision and date for each item:

1. **Coverage and capacity assessment:** after separate authorization for live reads, measure the eligible platform-created denominator; never-checked, checked-empty, partial and stale leads; unknown/stale outcomes; inaccessible, ambiguous, missing-body and unsupported evidence; transcript-quality gaps; and visibility by account and source category. Verify provider-visible selection boundaries without claiming complete mailboxes. Record pending counts and oldest work, completion/recheck rates, bytes/storage growth, provider response latency, observed 429/503 and Retry-After behavior, permissions and documented provider limits. Measure backlog clearance under initial capture plus rechecks and the current worker budgets. Eligibility cadence is not a throughput or latency commitment. Agree measurable operating thresholds and a go/no-go decision based on the actual assessment, not arbitrary numbers in code.
2. **Retention duration:** obtain an explicit duration and purpose from the authorized owner, including originals, metadata, derived outputs and backups. No duration is selected here; retention automation is not implemented.
3. **Permitted readers:** approve who may inspect metadata and originals, perform analysis, administer keys and execute deletion; validate admin/account/lead boundaries in the intended environment. Current admin checks are technical controls, not a recorded access-policy approval.
4. **Deletion handling:** approve provider deletion versus local removal, requests/holds, derived references, backups and audit evidence. Failed access and absence from a timeline are not deletion. Explicit provider deletion metadata does not authorize removal of retained originals. Existing cascading local deletion is destructive, not an approved automated policy.
5. **Encryption-key recovery/rotation:** approve key custody, recovery access, backup/restore and rotation procedures. Rehearse recovery of existing encrypted originals and immutable references, including wrong/missing keys and rollback. Rotation/re-encryption machinery is not implemented by this gate; losing the current key can make originals unreadable.

Recovery assessment must cover expired leases, interrupted pagination, webhook overflow/missed triggers, retry backoff, source revisions and preserved originals, stale-worker fencing, and restored database/key readability. Record scheduler execution and provider-limit behavior in the intended environment. Record migration/deployment approval and a rollback/disable plan separately; disabling capture must preserve existing originals. Existing notification launch approvals do not approve evidence retention or analysis. No production assessment, migration, deployment, schedule activation, live capture or historical backfill is authorized by this document.

### Analysis with incomplete evidence

Individual inspection shows gaps and earlier originals together; ambiguous current associations are not confirmed analytical evidence. Comparative analysis must disclose or exclude affected leads/sources according to its stated question, explain unknown versus empty data and timing uncertainty, and report coverage by outcome group. Count unique leads, not versions/emails/history rows. Keep unresolved, Lost and Cancelled distinct, and Won separate from Complete; neither label proves payment or installation. Outcome-enriched samples cannot estimate conversion rates. Requiring complete communication history would be impossible and is not this gate's criterion. The later analysis implementation must also meet its own evidence-attribution and comparison acceptance criteria; approval of Phase 1 alone does not prove them.

### Synthetic Phase 1 acceptance evidence

The existing disposable PostgreSQL suites exercise these seams without live credentials:

| Acceptance scenario                                                                                                                 | Suite                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Never checked versus empty scope versus failed discovery; persisted pre-discovery attempts                                          | `lib/lead-email-capture.test.ts`, `lib/lead-attachment-capture.test.ts` |
| Empty versus missing body; immutable revisions; account/lead/provenance and admin-route restrictions                                | `lib/lead-attachment-capture.test.ts`                                   |
| Interrupted pagination/recovery, unique-source counts, bounded revision checks, inaccessible versus deleted, ambiguous associations | `lib/lead-email-capture.test.ts`                                        |
| Caller-only transcript quality, revisions, failed checks, initial-capture priority and lease fencing                                | `app/api/nutshell/create-lead/notes.test.ts`                            |
| Unknown/stale outcomes versus baseline Won/Complete and later observed changes/reopening                                            | Coverage tests plus `lib/lead-tracking.test.ts`                         |
| Version mismatch, outstanding release gates, inspection without enrollment, mixed fresh/stale sources                               | `lib/lead-attachment-capture.test.ts`                                   |

Run with `BILLBOARD_ATTACHMENT_TEST=1 BILLBOARD_TRACKING_TEST=1 pnpm exec vitest run lib/lead-attachment-capture.test.ts lib/lead-email-capture.test.ts app/api/nutshell/create-lead/notes.test.ts lib/lead-tracking.test.ts --exclude '**/.amp/**'`. The exclusion avoids duplicate discovery in local Fallow scratch checkouts; it does not exclude repository tests. These tests establish synthetic behavior, not production completeness, capacity, policy approval or visible OS notifications. Seller-offer/customer-acceptance, location-specific resolutions and payment-before/after-close assertions belong to later analysis tickets, not Phase 1 capture approval.

## Regression verification

- `pnpm test:db:attachments`: disposable PostgreSQL; empty-body PDFs, deduplication, revisions, partial failures/retries, source metadata before download, lead/account boundaries, unsafe URLs/redirects, size/type checks, concurrent imports, exact transcript-note preservation and full inbound/outbound email content with immutable edits. Synthetic fixtures only.
- `pnpm exec vitest run scripts/capture-lead-attachments.test.ts`: CLI refuses implicit/shared connection configuration.
- `pnpm test:db`: full migration chain, schema comparison, preservation and rerun safety.
- `pnpm test:db:tracking`: existing independent Complete/Won tracking remains unchanged.

No production migrations, live imports, scheduling, deployments, UI, coaching or extraction are activated by these local scheduling/provenance edits.
