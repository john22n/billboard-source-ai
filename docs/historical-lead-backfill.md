# Historical lead backfill

Preview the team's missing web leads and reviewed app calls created **September 1 through December 28, 2026, inclusive (UTC)**. The end is fixed at December 29, 00:00 UTC, even if you run the command later. Only leads present in the approved preview can enroll. Existing web and call enrollments stay untouched. No historical notifications are sent.

## Preview without making changes

Verify the target database, current Nutshell assignee and integration access first. Use the application’s PostgreSQL connection, `NUTSHELL_INTEGRATION_EMAIL`, `NUTSHELL_API_KEY`, `NUTSHELL_CAPTURE_ACCOUNT_ID` and `HISTORICAL_LEADS_ENVIRONMENT`. Keep files outside the checkout in a private directory (0700), with file permissions 0600. Use the same scope directory for the account so previews respect any `.cooldown` deadline.

Set `$SCOPE` to the path of a private JSON file with `environment`, `accountId`, `operator` and exactly one owner selection:

- For the team, supply `assigneeIds`, an explicit list of distinct active Nutshell users, for example `["Users:21", "Users:22"]`. Use the full reviewed roster. One approval covers everyone on the list. Cron holds a lead if its owner changes, even between listed reps.
- For one rep, supply `assigneeId`, for example `"Users:21"`. This retains the original limits.

For the reviewed team run, include the six disputed web IDs in `excludedLeadIds` (three conflicting creation times and three ambiguous assignments). Compare the private scope with the original investigation before approving. The application does not store a separate copy of the reviewed IDs in source. Exploratory previews can omit exclusions. Team approval and cron require exactly six distinct IDs, each matching a `reviewed_exclusion` web result and absent from the selected list. These exclusions skip assignment history. Other incomplete histories still stop the preview.

Set `$MANIFEST` to a new private file path. Nutshell reports the filtered window in `meta.count` and the whole account in `meta.total`. If `meta.count` is absent, supply `expectedSourceCount` in the scope from an independent count of the same creation filter before rep selection. The command refuses incomplete results and windows above 10,000 records.

```sh
pnpm leads:historical --scope "$SCOPE" --manifest "$MANIFEST"
```

Review `selectedLeadIds`, reasons and existing controls privately. The default selects only verified web leads. `channels.call.alreadyEnrolled` counts existing calls. `channels.call.held` flags possible gaps, not proof that a call is missing. If there are no verified gaps, skip the next step.

**Legacy app calls:** after reviewing the held calls, add only reviewed numeric IDs to `legacyCallIds` and preview again. The team scope accepts up to 2,250 IDs. The cached timestamp and database insertion must follow CRM creation by at most ten seconds, in that order, before December 5, 2026 UTC. Single-rep scopes retain the 25-ID, three-second and December 4 exclusive limits. The only source must be Call (GPP2), ID 111. The app creator and cached assignee must match the current Nutshell owner's single email. A notice, tracking history or queued job blocks recovery. Cron rechecks the evidence and uses the original CRM time without overwriting the local timestamp. Deploy the updated cron before approving a team preview.

**Calls with independent receipts:** repeat the preview with a new manifest and `--receipts "$RECEIPTS"`. Pin the reviewed file’s SHA-256 in `HISTORICAL_LEADS_RECEIPTS_SHA256`. Each item in its JSON array needs `event` equal to `BillboardSourceAI.createLead.success`, unique `eventId`, `accountId`, numeric `leadId` and UTC `createdAt`. Only independent proof matching a cached lead and its original creation time qualifies. Verified receipts take precedence for duplicate IDs. A conflicting receipt blocks legacy recovery without preventing independent web verification. The list puts web leads first.

## Approve once

Deploy migration `0033_historical_lead_runs` and the protected Vercel Cron route first. Verify `CRON_SECRET`, the production Cloud SQL connection, the Nutshell settings and `HISTORICAL_LEADS_ENVIRONMENT=production` in Vercel. Stop any old systemd timer and reconcile previous runs before switching. Deployment does not approve enrollment.

Within 24 hours of preview, after explicit approval for that exact target and digest, run this once. Include the same `--receipts` argument if used. Never pipe preview output into approval.

```sh
pnpm leads:historical --scope "$SCOPE" --manifest "$MANIFEST" --approve "$APPROVED_DIGEST"
```

Approval stores the frozen list in Cloud SQL and returns a `runId`. Vercel Cron checks for approved work at **05:30 UTC daily**, before tracking at 05:45 and email capture at 05:55. No host or files are needed after approval. Each UTC day allows one batch per account: up to 75 unfinished leads across the team or 25 for a single rep. A lead held during revalidation uses a slot. Missed days do not create catch-up batches. Enrollment ends when the list is exhausted, after 30 reservations, or 30 days after approval, whichever comes first. The maximum is 2,250 team leads or 750 single-rep leads. Check provider capacity and worker backlog before approval. Throttling or timeouts can leave unfinished work at expiry.

## Check progress

```sh
pnpm leads:historical --report "$RUN_ID"
```

This reads the saved run and retained evidence without calling Nutshell or starting work. Check `schedule`, `reservedDays`, `newlyEnrolled`, `unfinished`, `held` and `lastFailure`. Keep the output private. To stop early, have an authorized operator set `status` to `paused` for the exact scheduled `run_id` in `historical_lead_runs`. Existing jobs stay queued. Investigate paused runs before a fresh preview and approval. Never reset or delete progress to retry.

## Enrollment safeguards

Preview and approval reject a database containing evidence for another Nutshell account, even on unrelated leads. An empty evidence table cannot establish the database identity, so verify the connection independently. Cron repeats the account check inside each enrollment transaction.

Cron checks the whole unfinished batch before enrollment, then checks each candidate again immediately before writing. A change to any CRM source ID holds a web candidate, including a disagreement between the RPC and REST responses about a nonqualifying source. The enrollment transaction rechecks local notice evidence after the CRM requests finish. Adding, changing or removing a cached creation time holds a call candidate. Each changed candidate stays held on replay even if another enrollment fails. If a fifth assignment history page still points to older history and the creation event is missing, the batch stops. A complete history without that event holds only the affected lead.

For a web lead with a deleted assignment, the backfill accepts only a single handoff. Nutshell must show that it deleted the original user's assignment and created a replacement in the same second. Team runs also accept a replacement in the following second. The replacement must point to that assignment and name the current scoped owner. The preview records both events and cron holds the lead if the handoff changes. Tracking preserves the original assignee and assignment event. Live notification rules stay unchanged.

Only team runs accept an empty embedded object on unrelated lead actions. Creation and assignment events still require linked IDs. If Nutshell supplies a higher event ID with a strictly older time on a validated history link, team runs request the observed page boundary instead. Single-rep runs reject that cursor. The origin, lead, filter, page limit, progress and duplicate checks still apply.

Duplicate checks cover **assignment events claimed by the current backfill**. Preview, approval and cron compare those event IDs with other leads in the run, stored notifications, web enrollments and earlier approved runs for the same account. They stop if another lead claims one of those IDs. This includes initial assignments, deletions and replacements, even in chains without deletions. Held leads with verified assignment evidence and leads outside today's batch still count.

Conflicts involving only unrelated stored events do not block the backfill. A call-only run with no web assignment claims skips these checks. A successful preview does not certify the rest of the account as duplicate-free.

Inspect `audit.results` and `audit.failures` in the restricted database record for per-lead reasons and failed attempts. A reconciliation failure does not replace a prior enrollment or hold. A failure before candidate selection belongs to the run. The audit does not retain raw provider or database errors.

A 429 or 503 during a historical request pauses historical work until `retryAt`, honoring `Retry-After` with a one-minute minimum. Preview writes only private files, so a preview throttle pauses other operator commands but cannot signal remote workers. Cron and both workers share a deadline in the database's `rate_limit_buckets`. A live worker's 429 or 503 with an explicit retry deadline also pauses historical work. A live 429 without a deadline pauses it for one minute, as does a historical worker identity mismatch.

Both workers check this deadline and the discovery cooldown before claiming more historical work. The email worker also pauses historical work in the current batch if saving the deadline fails. Fresh webhook requests keep their live priority even for backfilled leads. Once the initial scan finishes, ordinary scheduled scans and their checkpoints follow the live retry policy. A throttled live download records a gap and allows capture of the remaining messages.

## Reconcile before expanding

The cron queues work. Allow the existing workers to process it on their normal schedule. Live outcome jobs and webhook email requests take priority. Do not run a global cron to accelerate a pilot. A pending job is not a tracked lead, and a completed scan does not imply that every attachment was captured.

`scanned` counts leads with a completed scan even if a later refresh fails. The refresh failure counts toward `captureGaps` without putting the initial scan back into `pending`.

`discoveredMessages` counts distinct email IDs in capture manifests and pending scan checkpoints, including uncertain associations and failed listings. `messages` counts distinct emails with a retained version. A file linked to the wrong parent email pauses historical work and leaves the captured email body intact.

`sourceVersions` sums `emailVersions`, captured `attachmentVersions` and `noteVersions` retained for the cohort, including disputed originals. `capturedBodies` counts retained body versions. `verifiedBodies` counts only the currently attributed version of each undisputed message. `attachments` counts distinct captured lead, email and file ID combinations on undisputed messages. Two revisions of one PDF count as one attachment and two attachment versions. `unsupportedFiles` counts distinct unsupported occurrences separately. Conflicting claims elsewhere in the account can increase `disputed` and reduce verified counts without removing retained originals. `captureGaps` counts affected lead-message pairs once plus scan errors. An unfinished run counts as a gap even if its email item says completed. Earlier finalized evidence remains visible.

Compare the restricted results to the approved manifest and the controls. Check `scripts/lead-trace-completeness.sql` for incomplete scans and gaps, and `scripts/lead-insights.sql` for original creation times, baseline dates and conversions. These reports cover the whole window, so isolate the approved IDs privately before attributing changes to a run. A first observation already showing Won and Complete is a baseline. A late observation cannot establish an earlier transition. Missing evidence does not establish no contact or a loss.

Stop on an unexpected write, identity conflict, incomplete enumeration or throttling. Preserve committed work and valid evidence. Investigate any change to notifications, controls or unrelated leads against concurrent live activity. Correct mistaken enrollment only through a separate reviewed operation. Never delete history to undo a batch.

Use `byAssignee` to reconcile the team by preview owner. Require a retained baseline and a completed scan for each new enrollment or document the specific exception. Review disputed associations, unsupported files and missing bodies separately. Require no unexplained failures, duplicates, notice changes or out-of-scope writes, and verify unchanged replay adds nothing. Expanding the roster or revisiting held leads requires new evidence, a fresh preview and a new approval.
