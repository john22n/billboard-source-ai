# Historical lead backfill

Start with one privately designated Sales Rep. Shipping the command does not authorize a production run. Keep scope files, receipts, manifests, approvals and audit records in a restricted location outside the checkout. Do not put identities, dates, counts or customer data in a public issue or pull request.

## Before preview

1. Verify the target database and environment independently. Confirm the configured Nutshell instance, integration account access to the entire window, and the pilot's current CRM **user ID** in Nutshell. The integration login, local notification recipient, creator and initial assignee are not substitutes for current ownership.
2. Select already tracked controls in both channels. Record their evidence versions, baseline, checkpoint and notice state privately. Record outstanding live jobs and provider cooldowns. Check the [tracking and capture prerequisites](lead-outcome-tracking.md) before authorizing any writes.
3. Use a single UTC creation window with an inclusive start and exclusive end. Choose one manual batch or a daily schedule for the frozen list. Inventory older cached records separately by date and presence of a creator. Neither group qualifies for call enrollment without independent proof of a successful platform creation for the same account, lead and time.

## Preview one rep

Use the application's PostgreSQL or Cloud SQL connection, `NUTSHELL_INTEGRATION_EMAIL`, `NUTSHELL_API_KEY` and `NUTSHELL_CAPTURE_ACCOUNT_ID`. Set `HISTORICAL_LEADS_ENVIRONMENT` independently of the scope. Use private directories (0700) on durable storage and files readable only by the operator (0600). The command checks the scope, receipt, manifest and state directories before connecting. It rejects paths resolving inside the checkout. Retain the manifest and its `.audit` file together across restarts.

Set `HISTORICAL_LEADS_STATE_DIR` to the same writable, durable private directory (0700) for every preview and apply against the account, even when manifests live elsewhere. Keep its `.cooldown` files across restarts. Each contains only a retry deadline. Run one command per account at a time.

Prepare `$SCOPE` as a JSON object with `environment`, `accountId`, `operator`, `assigneeId` (`Users:` followed by the numeric CRM user ID), `start` and `end` (UTC timestamps ending in Z), and `limit` (1–25). Set `expectedSourceCount` to the independently verified distinct lead count for the same Nutshell creation filter **before** rep selection, including any end-boundary rows the source returns. This is required if Nutshell omits the total. Narrow windows above 10,000 records. For inventory only, set `inventory` to `withCreator` or `withoutCreator` and use the corresponding local inventory count instead.

For cached calls, add `--receipts "$RECEIPTS"` to both commands. Supply a JSON array of independently verified creation receipts with `event` equal to `BillboardSourceAI.createLead.success`, unique `eventId`, `accountId`, numeric `leadId` and UTC `createdAt`. Pin the reviewed file's SHA-256 in `HISTORICAL_LEADS_RECEIPTS_SHA256`. The digest identifies the file, it does not prove the source. Never manufacture a receipt from cache fields or a CRM label.

Choose a new `$MANIFEST` path for every preview. For manual enrollment, review the first `limit` verified candidates. For automatic enrollment, include `"daily": true` and `"limit": 25` in the scope before preview and review **all** `selectedLeadIds`, counts, reasons and controls. Daily inventory is forbidden. Neither mode adds candidates or substitutes leads after approval.

```sh
pnpm exec tsx scripts/backfill-historical-leads.ts --scope "$SCOPE" --manifest "$MANIFEST"
```

Only after explicit approval of that exact digest and target, set `$APPROVED_DIGEST` from the approval record. Never pipe preview output into approval. Inventory cannot be applied.

## Approve the frozen daily list once

Within 24 hours of preview, record the approval on the operator host. This writes only the private audit, enrolls nobody and does not install or start the timer. Include the same receipts argument as the preview when applicable.

```sh
pnpm exec tsx scripts/backfill-historical-leads.ts --scope "$SCOPE" --manifest "$MANIFEST" --schedule --approve "$APPROVED_DIGEST"
```

The timer runs `--daily` at 05:30 UTC, ahead of the 05:45 tracking and 05:55 email jobs. It requires a persistent Linux operator host with a running systemd user manager, a trusted clock, Node 26, installed dependencies and the same private state and database connection as preview. Vercel does not host this timer. Enabling it and running against production require separate authorization.

1. Check out the reviewed release at `~/billboard-source-ai` or adjust the service working directory. Under `~/.config/historical-leads` (0700), create `environment` (0600) in systemd EnvironmentFile format. Configure the database, Nutshell and historical environment settings above, an absolute `PATH` that includes Node, and absolute `SCOPE`, `MANIFEST` and optional `RECEIPTS` paths. Set `RECEIPTS=` for web only. Do not put the approval digest or credentials in the unit files.
2. Copy `scripts/systemd/historical-leads.service` and `scripts/systemd/historical-leads.timer` into `~/.config/systemd/user/`. Run `systemctl --user daemon-reload`. After activation approval, run `systemctl --user enable --now historical-leads.timer` and verify `systemctl --user list-timers historical-leads.timer`. The user manager must remain active after logout. To stop early, run `systemctl --user disable --now historical-leads.timer` and `systemctl --user stop historical-leads.service`.
3. Keep the private `.audit`, `.cooldown` and dated `.daily` files on durable storage. A reservation consumes the account's UTC day before processing starts, even on interruption. A missed date never creates a catch-up batch. Each run checks up to 25 unfinished leads in manifest order. Changed or missing candidates count toward the limit and remain held. Throttled work waits for the next eligible day. An identity conflict, incomplete history or unexpected write pauses automatic enrollment for investigation.
4. Review `$MANIFEST.progress` and `$MANIFEST.audit`. Enrollment stops when every candidate is enrolled or held, after 30 daily reservations, or 30 days after approval, whichever comes first. At most 750 leads can be enrolled. `$MANIFEST.stopped` holds the terminal report and prevents the timer from launching the command again. A failed preflight can record the pause in the audit before the next invocation writes the report. Check the service status after failures. Disable the timer when finished. Paused, expired or remaining work requires a new preview and approval. Never delete state to restart a run.

## Approve one manual batch instead

```sh
pnpm exec tsx scripts/backfill-historical-leads.ts --scope "$SCOPE" --manifest "$MANIFEST" --apply --approve "$APPROVED_DIGEST"
```

Interrupt with Ctrl+C. Reuse the same files and approval to reconcile committed jobs and resume unfinished items within 24 hours of preview. After expiry, preview unfinished work again and obtain fresh approval. After completion the same invocation reports retained results without enrolling more leads.

## Enrollment safeguards

Preview and apply reject a database containing evidence for another Nutshell account, even on unrelated leads. An empty evidence table cannot establish the database identity, so verify the connection independently. Apply repeats the account check inside each enrollment transaction.

Apply checks the whole unfinished batch before enrollment, then checks each candidate again immediately before writing. A change to any CRM source ID holds a web candidate, including a disagreement between the RPC and REST responses about a nonqualifying source. The enrollment transaction rechecks local notice evidence after the CRM requests finish. Adding, changing or removing a cached creation time holds a call candidate. Each changed candidate stays held on replay even if another enrollment fails. If a fifth assignment history page still points to older history and the creation event is missing, the batch stops. A complete history without that event holds only the affected lead.

Preview and apply stop if the same initial assignment event identifies two different leads. Investigate the conflicting histories before retrying.

Inspect `results` for per-lead reasons and `failures` for failed attempts in the restricted `.audit` file. A failed candidate check records the lead ID and remains retryable. A reconciliation failure does not replace a prior enrollment or hold. A failure before candidate selection belongs to the run. Keep the same manifest and audit when resuming. The audit does not retain raw provider or database errors.

A 429 or 503 during a historical request pauses historical work until `retryAt`, honoring `Retry-After` with a one-minute minimum. Preview writes only private files, so a preview throttle pauses other operator commands but cannot signal remote workers. Approved apply and both workers share a deadline in the database's `rate_limit_buckets`. A live worker's 429 or 503 with an explicit retry deadline also pauses historical work. A live 429 without a deadline pauses it for one minute, as does a historical worker identity mismatch.

Both workers check this deadline and the discovery cooldown before claiming more historical work. The email worker also pauses historical work in the current batch if saving the deadline fails. Fresh webhook requests keep their live priority even for backfilled leads. Once the initial scan finishes, ordinary scheduled scans and their checkpoints follow the live retry policy. A throttled live download records a gap and allows capture of the remaining messages.

## Reconcile before expanding

The command queues work. Allow the existing workers to process it on their normal schedule. Live outcome jobs and webhook email requests take priority. Do not run a global cron to accelerate a pilot. A pending job is not a tracked lead, and a completed scan does not imply that every attachment was captured.

`scanned` counts leads with a completed scan even if a later refresh fails. The refresh failure counts toward `captureGaps` without putting the initial scan back into `pending`.

`discoveredMessages` counts distinct email IDs in capture manifests and pending scan checkpoints, including uncertain associations and failed listings. `messages` counts distinct emails with a retained version. A file linked to the wrong parent email pauses historical work and leaves the captured email body intact.

`sourceVersions` sums `emailVersions`, captured `attachmentVersions` and `noteVersions` retained for the cohort, including disputed originals. `capturedBodies` counts retained body versions. `verifiedBodies` counts only the currently attributed version of each undisputed message. `attachments` counts distinct captured lead, email and file ID combinations on undisputed messages. Two revisions of one PDF count as one attachment and two attachment versions. `unsupportedFiles` counts distinct unsupported occurrences separately. Conflicting claims elsewhere in the account can increase `disputed` and reduce verified counts without removing retained originals. `captureGaps` counts affected lead-message pairs once plus scan errors. An unfinished run counts as a gap even if its email item says completed. Earlier finalized evidence remains visible.

Compare the restricted results to the approved manifest and the controls. Check `scripts/lead-trace-completeness.sql` for incomplete scans and gaps, and `scripts/lead-insights.sql` for original creation times, baseline dates and conversions. These reports cover the whole window, so isolate the approved IDs privately before attributing changes to a run. A first observation already showing Won and Complete is a baseline. A late observation cannot establish an earlier transition. Missing evidence does not establish no contact or a loss.

Stop on an unexpected write, identity conflict, incomplete enumeration or throttling. Preserve committed work and valid evidence. Investigate any change to notifications, controls or unrelated leads against concurrent live activity. Correct mistaken enrollment only through a separate reviewed operation. Never delete history to undo a batch.

Before expanding, reconcile every approved lead to one result. Require a retained baseline and a completed scan for each new enrollment or document the specific exception. Review disputed associations, unsupported files and missing bodies separately. Require no unexplained failures, duplicates, notice changes or out-of-scope writes, and verify unchanged replay adds nothing. Obtain separate approval to expand, then a fresh preview and approval per rep and batch. Revisit held web leads only with verifiable first-assignment evidence and a newly approved scope.
