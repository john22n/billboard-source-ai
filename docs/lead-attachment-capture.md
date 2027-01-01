# Lead tracing: transcripts, email exchanges, and outcomes

The primary record is the lead's **full call transcripts, full sales/client email exchange, Won/Lost status, and separate Complete pipeline stage**. Attachments are supporting evidence. Capture preserves the original wording and outcome history for future analysis; it does not coach, score, send outreach, or infer why a sale closed.

New platform transcript notes and email exchanges have automatic capture paths, disabled until configured. A separate operator-run importer accepts explicitly reviewed notes, emails, and attachments. Neither capture path writes to Nutshell, updates outcomes, parses PDFs, reconciles contracts, or sends messages.

Email and attachment access requires both an allowed lead ID and a `tracking_candidates` record: a platform-created call or a [verified web lead](lead-outcome-tracking.md). A webhook payload, source tag or cached CRM row alone cannot enroll a lead. Notes and transcripts still require `nutshell_leads.platform_created_at`, written when the platform records the ID returned by `newLead`.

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

The signed-in creator can recover only the original text on that same lead through `POST /api/nutshell/recover-note`. The stored hash must match. Concurrent retries claim a rejected attempt atomically; a read-back first checks for an already-present copy. Unknown/interrupted writes are **read-only reconciliation**, because absence from a delayed listing does not justify another write. No recovery creates a new lead.

After lead creation the server makes up to two automatic recovery attempts using the original note. The rep can close the dashboard. If initial storage failed before any write, the server retries saving the intake and sending the note. It checks uncertain writes without resending them and retries explicit rejections only on the original lead. The server logs unresolved lead IDs without note text. Recovery runs within the request’s background lifetime, not a durable queue. The stored hash cannot reconstruct the original text.

If a note was explicitly rejected and the next listing fails before another write, the rejection remains eligible for the remaining automatic attempt. An uncertain write still permits read-back only.

After hangup, capture stops immediately and outstanding results have up to 20 seconds to arrive. Clicking Nutshell during this window queues one submission for the current draft. After transcription settles, submission waits up to another 20 seconds for final field extraction, including one automatic retry on failure, then uses the available fields. Clearing the draft cancels a queued submission. Known gaps appear above the transcript, outside the dialogue. A warning without speech does not enroll the note for transcript capture. A reconnect cannot restore audio that was never received.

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

An explicit `rejected` decision blocks automatic body and attachment reads for that lead and email as soon as the reviewed scope is saved, even if the import stops before processing that entry. Only a later human `confirmed` decision in a finalized Capture Run that records a Source Version can reverse it. Both `system:verified-lead-timeline` and the legacy `system:platform-lead-timeline` are reserved for automatic scans and rejected on manual imports. An ownership conflict suspends the original lead's analytical credit until the competing claim is explicitly rejected. Rejecting that claim does not transfer any stored content.

`contentKind` records the reviewer's classification: `contains_transcript`, `note`, `summary`, or the default `unknown`. The importer does not label an AI summary as spoken dialogue. All three original representations remain preserved regardless of classification.

`createAttachmentCapture` is a server/operator capability with a fixed allowed-lead set. Its `read`, `original`, `noteOriginal` and `emailOriginal` methods enforce that set and account/lead source ownership. `read` returns metadata only; the original-content methods return exact stored content to an authorized caller. The automatic worker derives its single allowed lead and note ID from durable platform delivery records, never HTTP parameters. Do not wire these helpers to request-supplied authorization or render untrusted note/email HTML. Application users have no new original-content retrieval route.

## Automatic platform transcript capture

Migration `0023_automatic_transcript_capture.sql` adds nullable `nutshell_leads.transcript_capture`: state (`pending`, `running`, `captured`), attempts, next-attempt/lease-expiry time, and latest capture-run ID. No plaintext goes in this field. Existing rows stay null: no historical discovery or backfill. Only the platform new-lead path saves pending intent, when the submitted transcript is nonempty, alongside provenance and before note delivery. Ordinary syncs and recovery do not create or reset that intent.

After verified delivery, Next.js `after()` attempts capture without delaying the lead response. Successful note recovery also triggers capture. There is no scheduled transcript sweep. For manual recovery, the `CRON_SECRET`-protected `/api/cron/capture-transcripts` processes one due, verified platform note per invocation. It scans local intents, never Nutshell lead history or transcript markers. It does not fetch emails/files or unrelated notes.

The worker reads the saved note ID from Nutshell, validates account/lead identity, and retains full note text/markup/HTML in the existing encrypted, immutable evidence tables. Provenance records `system:platform-note-delivery`, verification time and expected plaintext hash; this is system verification, not human review. If source text differs from the delivery hash, the observed version is retained with unknown content kind and a `source_changed` gap, not reported as the verified transcript.

Compare-and-swap claims have a two-minute lease. Interrupted work becomes eligible after expiry; failures become eligible for manual retry after 1, 2, 4, 8, 16, 32, then 60 minutes. Versions deduplicate; a stale worker cannot overwrite a newer claim. Capture failure does not change verified delivery or resend the note/lead. Later edits are not tracked automatically.

Rollout requirements:

- Apply the full migration chain through `0023` before deploying code using the new column.
- Use the application's PostgreSQL or Cloud SQL driver. Neon HTTP cannot supply the session locks this evidence store requires. The local CLI's disposable-database restriction remains unchanged.
- Configure server-only `NUTSHELL_CAPTURE_ACCOUNT_ID`, `LEAD_CAPTURE_ENCRYPTION_KEY` (base64 encoding of 32 bytes), `NUTSHELL_INTEGRATION_EMAIL`, `NUTSHELL_API_KEY`, and `CRON_SECRET`. Keep one stable encryption key for that database; key rotation/recovery and retention automation remain outside this phase.
- Set `NUTSHELL_TRANSCRIPT_CAPTURE_ENABLED=true` after permission/configuration checks. Default is off. New intents are saved while disabled; enabling drains those explicit platform submissions, never older null rows.
- Inspect `transcript_capture` and its linked capture-run manifest for gaps. Pending intent with unverified delivery needs note-delivery recovery first. Persistent source changes, missing access and oversized responses require investigation, not a success override. A failed initial local provenance/intent write cannot be safely enrolled automatically.

Local tests use synthetic responses and disposable PostgreSQL. The existing staging baseline was separately validated with one controlled platform-created lead; production migration, deployment, and schedule activation remain separate approval gates. Local edits do not activate this schedule.

## Automatic call and web email exchange capture

Apply migrations through `0032_email_manifest_observations.sql` before deployment. Web leads keep their own checkpoint and request token in `web_leads`. Calls use the corresponding fields in `nutshell_leads`. The nightly worker picks up newly enrolled leads even if a webhook arrived before verification. A lead in both channels uses its call checkpoint.

Supported direct-lead updates delivered to `/api/webhooks/nutshell` mark enrolled leads for capture when `NUTSHELL_EMAIL_CAPTURE_ENABLED=true`. A failed request write returns 503. Webhooks do not start email capture. Marked idle leads bypass the normal refresh cooldown, but running leases and partial-work/failure backoff remain protected. A newer request arriving during capture survives that worker's completion.

For each new automatic email version, the worker compares the sole From address against local user emails and looks for at least one non-user To address on a contact directly linked to the verified lead. It sets `customer_outreach` to true only for a match with a sent time, no deletion and explicit false values for failed send, automated reply and email automation. Each valid contact address counts independently. If a rep sends to an unmatched external address and the linked contact data is incomplete, the worker records null (unknown). Addresses remain inside encrypted evidence. Manual imports and old versions remain unclassified. There is no historical reclassification or continuous recheck of already captured messages.

`communication_kind` distinguishes human rep sends, human customer sends in the reverse direction, matched outbound automation, other automation, auto-replies, unmatched messages and excluded sends. Unknown classifications stay null. Only matched human messages get `pricing_signals`: boolean indicators of pricing language, budget language and dollar amounts. The worker checks plain text first, otherwise it reads HTML text without rendering or fetching resources. It removes common quote blocks and reply headers heuristically. Missing or quote-only text stays unassessed. Original amounts and wording stay encrypted. These hints cannot establish an agreed price or overwrite a budget.

The `CRON_SECRET`-protected `/api/cron/capture-emails` runs daily at 05:55 UTC. It processes due webhook requests first, then ordinary due scans, then unscanned historical enrollments and their unfinished scan checkpoints. A webhook request on a historical lead still takes priority. Within each group the worker takes unscanned leads first, then the oldest due work. Each run handles up to 1,000 leads within a 270-second provider budget, with at most 45 seconds per lead. Unfinished work carries over to the next night.

Vercel runs cron schedules only on production deployments, not the preview-type staging custom environment; validate staging with explicit authenticated endpoint calls or a separately approved staging scheduler. The batch deadline cancels in-flight identity, timeline, email, and attachment requests; no additional leads start after expiry. Individual upstream failures do not stop other due leads. Remaining work stays eligible for the next invocation; the two-minute lease recovers terminated workers. Monitor oldest pending work and completion before broad rollout; bounded throughput is not a capture-latency guarantee.

The worker verifies account/lead identity (`GET /rest/leads/{id}-leads`), reads up to 20 pages of `findTimeline` (`entityType: 'Leads'`, `limit: 100`, `stubResponses: false`), treats timeline email rows exclusively linked to `leadId` as `confirmed`, and records unlinked or multi-lead emails as `uncertain` in `lead_capture_runs.manifest` without copying them into confirmed `lead_email_versions`. Already-captured `emailId`s are skipped; at most 20 uncaptured confirmed emails are fetched per run through `createAttachmentCapture`, which retains AES-256-GCM encrypted email bodies/headers and safe PDF attachments.

When more than 20 uncaptured emails exist within the scanned timeline, the lead stays `partial` and becomes eligible again after 60 seconds. Missing bodies, attachment failures, and uncertain associations also remain partial; stored bodies alone do not suppress retries of incomplete captures. Reported capture counts come from retained-content evidence, not attempted reads. Without a pending webhook request, caught-up active or recently closed leads become eligible after 15 minutes; leads closed more than 30 days ago after 24 hours. Failures back off exponentially from 1 to 60 minutes. These are eligibility delays, not refresh guarantees. Pending requests survive failures and incomplete paginated sweeps; a successful complete sweep consumes only the request token it claimed. Capture defaults to off.

Scans checkpoint the version, original request token (or null), next page and unique email references in `email_capture.scan` under the current lease. A webhook that arrives between slices stays queued for a new sweep from page one. On the next due run, an unversioned or incompatible checkpoint restarts at page one without losing its pending request. No checkpoint migration is needed. Discovery pauses after 20 pages or 10 seconds, allowing an in-flight request its 20-second timeout. The next slice resumes from that checkpoint. Malformed email IDs fail the page without advancing the cursor. The worker waits for the last page before fetching bodies. Any missing, malformed or conflicting association wins over a confirmed row for the same ID, even across slices.

A completed manifest entry suppresses another read only after its Capture Run ends. If the worker stops before finalization, the next sweep retries the email and links the existing encrypted Source Version when the version is unchanged. The finalized retry restores reporting visibility without rewriting the interrupted run.

The worker processes disputes first, in batches of up to 20 references. A dispute suspends contact and pricing attribution without deleting or transferring encrypted evidence. A later exclusive association triggers a fresh read; identical content does not create another version. Failed reads leave the dispute unresolved. A finished sweep restarts at page 1 to catch backdated additions and pagination shifts. Counts describe unique IDs in that sweep, not a lifetime total. Offset pagination does not guarantee a point-in-time snapshot. Cursor fields require migration `0024` and webhook requests require `0025`.

Current rollout limitations: completed emails are not automatically refreshed for later edits. Refresh times are eligibility delays, not latency guarantees; slow provider responses reduce batch throughput, and database stalls are recovered by the lease rather than the HTTP cancellation signal. Live Nutshell behavior and scheduler capacity must be validated before enabling this feature. Only email visible to the configured Nutshell account can be captured; this is not direct mailbox ingestion.

## Local execution

The CLI deliberately ignores `DATABASE_URL`, uses a Unix-domain PostgreSQL socket, and always connects to database `billboard_capture_local`. Prepare that **disposable local** database using the full migration journal through `0032`; do not skip migrations or use `db:push`. Use synthetic enrollment records for tests or an explicitly authorized copy of genuine enrollment records for a real-data run. The importer does not manufacture provenance from the supplied scope.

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

Each ID in `links.files` must have exactly one metadata row with the email as its parent. Unlisted files belonging to other parents are never downloaded or retained. The manifest records only their `ignoredFileCount`. Missing rows, duplicate matches, conflicting parents, malformed listings and unlisted files claiming this email produce `attachment_listing_failed` while retaining the email. The importer reads individual emails; `pages_retrieved` counts validated details. Rerun the same bounded scope to recover; completed observations deduplicate.

For notes, a REST lead read validates account/lead identity, then one read-only `getLead` RPC supplies its notes. Only the reviewed note IDs are retained. Missing IDs, malformed/stub-only notes or inconsistent associations produce gaps, never invented transcripts. The lead-response ceiling is 5 MiB; an oversized response fails visibly rather than silently dropping notes. A completed run is not a claim that the RPC returned every historical note. `pages_retrieved` also counts the two validated lead reads when both succeed. No extra timeline crawl or transcript extraction is performed.

Only exact `https://app.nutshell.com/rest/emails/{emailId}/files/{fileId}` downloads are authenticated. Alternate origins, query strings, userinfo and redirects are rejected. Network/body reads have a 20-second deadline, REST lead metadata a 2 MiB ceiling, and full email responses and PDFs a streamed 10 MiB ceiling independent of Content-Length. Oversized responses fail visibly; the importer never slices a message to fit and calls it complete. MIME and PDF magic bytes must agree. Unsupported, unavailable, inaccessible, truncated and quarantined attachments retain metadata, not unsafe response bodies.

`captured` means original bytes were retained, **not** that a PDF is safe, readable, unencrypted or signed. Inspection is `not_parsed`: no rendering, OCR, decompression, signature checking or embedded-content execution occurs. Detecting encrypted/unreadable pages and sandboxing parsers belongs to the later extraction phase. Do not feed originals into an unsandboxed parser or inline browser preview.

Runs persist progress incrementally. A caught storage failure attempts to mark the run failed; a process crash or unavailable database can leave `running` plus pending manifest entries. Treat those as interrupted/unknown, not completed. Retrying creates a new run without rewriting the previous evidence. Local captures serialize with a PostgreSQL advisory lock, including cross-lead association checks.

## Regression verification

- `pnpm test:db:attachments`: disposable PostgreSQL; empty-body PDFs, deduplication, revisions, partial failures/retries, source metadata before download, lead/account boundaries, unsafe URLs/redirects, size/type checks, concurrent imports, exact transcript-note preservation and full inbound/outbound email content with immutable edits. Synthetic fixtures only.
- `pnpm exec vitest run scripts/capture-lead-attachments.test.ts`: CLI refuses implicit/shared connection configuration.
- `pnpm test:db`: full migration chain, schema comparison, preservation and rerun safety.
- `pnpm test:db:tracking`: existing independent Complete/Won tracking remains unchanged.

No production migrations, live imports, scheduling, deployments, UI, coaching or extraction are activated by these local scheduling/provenance edits.
