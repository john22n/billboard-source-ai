# billboard-source-ai

Billboard Source's sales application combines AI-assisted creative generation,
CRM lead submission, and telephony administration in a TypeScript, React, and
Next.js application backed by PostgreSQL.

The product has supported **more than $2M in sales since its late-January 2026
launch**, as reported by John Noriega in November 2026. His work began as a
consultant in January 2025 and continued full-time from July 2026. This is a
product-level sales outcome, not revenue attributed to any single AI feature.

Company website: https://www.billboardsource.com/index.html  
Application: https://billboard-source-ai.vercel.app (authorized access required;
not a public demo with disposable customer data).

## Engineering decisions and evidence

- **Keep creative output connected to the sales workflow.**
  [Lead submission](app/api/nutshell/create-lead/route.ts) and
  [attachment handling](lib/mockup/nutshell.ts) connect generated artwork to
  Nutshell. [Signed receipts](lib/mockup/receipts.ts) support retrying attachments
  against the existing lead rather than creating another lead after an upload
  failure.
- **Keep provider credentials server-side.**
  [Voicemail administration](app/api/admin/voicemail-ai/route.ts) requires an
  admin session, while [provider log retrieval](lib/voicemail-ai-logs.ts) keeps
  Twilio access on the server. Browser-facing functionality does not require
  handing provider credentials to employees' browsers.
- **Test workflows without production services.**
  [Playwright tests](tests/end-to-end/) exercise login and Creative Studio with
  disposable PostgreSQL and mocked AI/telephony responses. This checks user
  flows and request contracts, not live model quality. The
  [CI workflow](.github/workflows/ci-cd.yml) also runs linting, type checks, unit
  tests, dependency auditing, and SBOM generation.

The operational notes below describe configuration, failure modes, and rollout
requirements. Do not run database or provider setup commands against production
as part of a portfolio demonstration.

This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Cloud SQL dev migrations

See the [dev migration rollout](docs/cloud-sql-dev-migrations.md) for the
PostgreSQL 18/pgvector rehearsal, administrator prerequisites, and guarded
`db:migrate:dev` command. Run `pnpm test:db` with PostgreSQL 18 tools on `PATH`
to test the full chain locally. Cloud SQL writes require separate approval;
`db:push:dev` is not a dry run or an instance-safe rollout command.

## Proposal Generator

The fourth dashboard tab embeds `https://geopoepoe.com/gpp/v3/proposals`.
The Inventory Explorer tab embeds `https://geopoepoe.com/gpp/v3/inventory-explorer`,
preserving the market city/state and embedded filter controls. No additional
environment configuration is required. Both pages must permit framing by the GPP3
site's origin through their CSP and X-Frame-Options headers.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## Cloud SQL on Vercel

Cloud SQL is an explicit **staging or preview** opt-in. `DATABASE_DRIVER` accepts `neon`,
`postgres`, or `cloudsql`. When absent, Vercel keeps Neon HTTP and local execution
keeps PostgreSQL, both using `DATABASE_URL`. Old `CLOUD_SQL_*` variables alone no
longer switch databases. Unknown modes and incomplete opt-in settings fail closed.
Production rejects any explicit driver other than Neon, even if Cloud SQL settings
were accidentally inherited. **No production cutover is implemented or authorized.**

The connector accepts `VERCEL_TARGET_ENV=staging` or `preview`. Its verified OIDC
token must match the configured stable owner, project, and deployment environment.
Staging also requires its exact custom-environment ID; preview tokens must have no
custom-environment ID. Use separate service accounts and WIF pools for the two.
These code checks supplement, and do not replace, exact Google WIF restrictions.
Development deployments are not enabled by this path.

After separate approval and provisioning, configure these **server-only** values
in staging or the approved Preview branch scope. The Cloud SQL instance and database
keep their dev names; the GitHub migration environment remains `dev`:

| Variable                                 | Value                                                                             |
| ---------------------------------------- | --------------------------------------------------------------------------------- |
| `DATABASE_DRIVER`                        | `cloudsql`                                                                        |
| `CLOUD_SQL_INSTANCE_CONNECTION_NAME`     | Exact dev `project:region:instance`                                               |
| `CLOUD_SQL_DATABASE`                     | `billboard_dev`                                                                   |
| `CLOUD_SQL_USER`                         | App SA email without `.gserviceaccount.com`, e.g. `billboard-app-dev@PROJECT.iam` |
| `CLOUD_SQL_VERCEL_OWNER_ID`              | Exact approved Vercel team ID                                                     |
| `CLOUD_SQL_VERCEL_PROJECT_ID`            | Exact approved Vercel project ID                                                  |
| `CLOUD_SQL_VERCEL_ENVIRONMENT_ID`        | Required for staging; omit for preview                                            |
| `GCP_PROJECT_NUMBER`                     | Numeric project number containing the dedicated WIF pool                          |
| `GCP_WORKLOAD_IDENTITY_POOL_ID`          | Dedicated app WIF pool, separate from Amp/migrations                              |
| `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` | Dedicated Vercel provider                                                         |
| `GCP_SERVICE_ACCOUNT_EMAIL`              | Least-privilege dev app service account                                           |

Use a separate app service account with `roles/cloudsql.client` and
`roles/cloudsql.instanceUser`, each restricted to the exact dev instance. Register
its PostgreSQL IAM login and grant membership in `billboard_app_dev`; verify existing
and future migration-owned table/sequence rights. Do not grant ownership, DDL, or
migration-role membership. Preserve the built-in app login and its password, but do
not supply `CLOUD_SQL_PASSWORD` to this connector. It uses IAM database authentication.

Enable the Cloud SQL Admin, Security Token Service, and IAM Credentials APIs.
Configure the provider's exact issuer and audience, and restrict its condition to
the approved `owner_id`, `project_id`, and environment. Staging requires the exact
`custom_environment_id` and `environment=staging`; preview requires
`environment=preview` and an absent or null `custom_environment_id`. The verified
team issuer is `https://oidc.vercel.com/billboardsource-ai`.
Only that principal may impersonate its app account. The app uses the
canonical `//iam.googleapis.com/projects/.../providers/...` STS audience and requests
a fresh Vercel token with the matching `https:` audience on each credential refresh.
It verifies the token before passing it to Google. No JWT or service-account key
is persisted. Keep deployment protection enabled.

Start with branch-scoped Preview variables. Before enabling the shared Preview
configuration, update every affected branch to include this runtime support;
older branches may reject the preview identity. Existing deployments need a
redeploy to pick up environment changes. Preview and staging deployments using
`billboard_dev` share data; this is not a database per branch.

Application callers await `getDb()` inside async requests/actions. A cached
initialization promise shares the pool across concurrent first callers; failed
initialization can be retried. Importing the module never connects during a build.
The Cloud SQL pool has a provisional cap of **two connections per function instance**,
a 10-second acquisition timeout, and a 5-second idle timeout. Vercel's
`attachDatabasePool` keeps request-scoped idle cleanup alive before suspension.
`closeDb()` explicitly drains the pool and closes its connector for operator/test
shutdown; it does not retire a handle still owned by a caller merely because time
has passed. Credential refresh uses the connector's lifecycle and a fresh token
supplier, not a cached JWT. Total connections still scale with function concurrency.
Verify the dev instance's connection budget and intended
concurrency before deployment; this provisional per-instance cap is not a global limit.
The installed connector refreshes certificates with background timers. Local token
rotation tests do not establish what happens across Vercel suspension. Real
warm-instance refresh/suspension must pass separately approved Vercel testing before
enabling the dev deployment; this is an explicit deployment prerequisite.

Use the Node.js runtime with Node.js 22 or newer. The in-process connector manages
TLS to the public IP without authorized networks; do not apply URL SSL rewriting
to connector sockets or disable certificate verification globally. There is no new
HTTP health endpoint. `pnpm db:check:dev` runs an operator-controlled read-only
`SELECT 1` through the awaited `getDb()` client and always closes it. It prints
only `{ "connected": true }` on success, refuses Neon/Production, and restricts
the local PostgreSQL path to loopback. Run it only with separately approved dev
app-identity configuration, then exercise existing protected login/database routes.

Local tests use disposable PostgreSQL with `DATABASE_DRIVER=postgres`. Local/orb dev
traffic can use a separately approved app-identity Auth Proxy bound to loopback and
an explicit dev `DATABASE_URL`, without Vercel tokens or migration credentials.
Drizzle CLI and standalone maintenance tools keep their existing `DATABASE_URL`
and migration identity; this change performs no schema migration. Preserve all
production Neon settings and credentials. IAM/WIF changes, environment creation,
database grants, data seeding, and deployment each require separate approval.

`pnpm test:db:runtime` runs the cached initialization/identity tests and a disposable
local PostgreSQL + pgvector integration test as an inherited non-owner app role.
It requires `initdb` and `pg_ctl` on PATH plus the server's pgvector extension.
The test stubs Google networking only; it exercises real Drizzle queries, rate
limits, commit/rollback, foreign keys, vector queries, DDL denial, and default
privileges on future objects. It never connects to the shared dev or production DB.

## CI/CD

The GitHub Actions workflow in `.github/workflows/ci-cd.yml`:

- lints, type-checks, and tests every pull request targeting `main`;
- runs the login and Creative Studio Playwright tests in a separate job, using Chromium and disposable local PostgreSQL;
- retains Playwright reports, failure screenshots, and retry traces for seven days;
- audits dependencies for critical vulnerabilities; and
- publishes an SPDX SBOM.

Vercel's native Git integration owns deployments: pull requests receive preview deployments and pushes to `main` produce production deployments. GitHub Actions does not require Vercel credentials and does not build or deploy the application.

## Admin voicemail AI logs

The **Voicemail AI** admin tab reads Saturday and Sunday calls from the last
21 days of Twilio call history, using Central Time weekend boundaries.
Calls are included only when Twilio Call Events show a request to
`voicemail-agent.john22n-iii.com`; weekend timing alone is not proof of an AI call.
The server queries only weekend ranges and follows all Twilio pages before
returning the verified calls, newest first. No manual batching is needed.
Expand a call for Twilio notifications, recordings, and existing recording
transcripts. All three API endpoints require an admin session, and audio is
proxied with server-side Twilio credentials rather than exposing credentials
to the browser. No database migration or Twilio configuration change is needed.

Call Events may not appear until 15 minutes after a call ends. Missing provider
resources and bounded result limits appear as notices, not as proof that no
errors occurred. This feature does not enable recording/transcription, restore
deleted media, or retrieve AI transcripts stored only in Nutshell. The older
Twilio recording-transcription API is deprecated but can still return existing
transcripts. No new transcripts are generated or billed by this tab.

## Admin issue reporting

Signed-in employees can open **Report an Issue** from the dashboard sidebar. A report collects a bounded diagnostic window from Twilio and the current Vercel deployment, scopes provider records to the reporting employee's phone number, Twilio client identity, worker SID, and related Call SIDs, and redacts credentials while retaining operational email addresses and phone numbers. OpenAI returns only a reason for the issue, never a fix. When an employee asks for information about a Twilio call they had, the result includes only contact details and call records tied to that employee's account. The finding remains available when the employee navigates away and returns during the same browser session; logging out or moving the Twilio worker to Offline clears it. Every accepted report is posted as a new message in the configured Slack channel with the account-scoped diagnostic logs and an explicit Amp mention. Administrators can review and resolve retained reports from the Admin Panel.

Each employee account can save one issue every 16 hours. The database keeps at most the newest 100 reported issues and deletes any report older than 30 days. Cleanup runs after each saved report, during issue-list and resolution requests, and from the daily maintenance cron.

Configure these server-only environment variables:

```bash
OPENAI_API_KEY=
VERCEL_API_TOKEN=
VERCEL_TEAM_ID=
SLACK_USER_TOKEN=
SLACK_AMP_CHANNEL_ID=
SLACK_AMP_USER_ID=
```

`VERCEL_PROJECT_ID` and `VERCEL_DEPLOYMENT_ID` come from Vercel system environment variables; enable **Project Settings → Environment Variables → Enable access to System Environment Variables**. `VERCEL_TEAM_ID` is **not** a system variable: copy the team ID from **Team Settings → General** and add it manually next to `VERCEL_API_TOKEN`, which needs Runtime Logs access for that team. If the deployment ID is unavailable, logs are collected for the whole project instead of the current deployment. When any of these are missing, the report's diagnostic bundle names the missing variable in `vercel.warnings` and the admin panel lists Vercel as an unavailable source.

For Slack, add the `chat:write` **User Token Scope** to an internal Slack app, reinstall it as the Slack user linked to Amp, and use its user OAuth token for `SLACK_USER_TOKEN`. Add `@Amp` to the Slack channel that should receive issue reports, then use that channel's `C...` or `G...` ID for `SLACK_AMP_CHANNEL_ID`. This integration rejects direct-message `D...` IDs because Amp documents channel and thread mentions as its supported trigger. `SLACK_AMP_USER_ID` is the installed Amp app's `U...` member ID. Keep the token server-only and never commit or print it. Slack attributes each automated report to the user who authorized the token.

## Weekly lead outcomes for future win prediction

A confirmed sale requires Nutshell's **Won status (`10`) and the stage named
`Complete`**, matched exactly. Pending (`1`) is not Won. `nutshell_leads.value`
stores Nutshell's lead value, with its currency, even before the lead qualifies.
`sale_confirmed_at` records when a sync first observes both conditions; it is
not the actual close date (`closed_at`). Reopening or leaving Complete clears
confirmation, while value corrections update the current amount. The admin's
USD revenue total excludes other currencies and unknown amounts; zero is retained.

`GET /api/cron/sync-lead-sales` refreshes all locally tracked leads, including
old and closed leads, every Monday at 05:00 UTC: Sunday at 10 PM Mountain
Standard Time or 11 PM Mountain Daylight Time. It requires `CRON_SECRET` bearer
authentication and `NUTSHELL_API_KEY`, using the existing Sky integration identity.
Vercel runs this cron only on Production, not Preview. It fetches ten details at
a time, preserves records on upstream failures, and returns 503 plus counts if
any lead fails or the twelve-minute work budget expires. Check Vercel logs and
rerun the authenticated endpoint after resolving failures; there is no automatic
retry guarantee. The function requires a plan supporting its 800-second limit.

New app-created leads retain their submitted call transcript and original app
user ID. CRM sync does not overwrite that transcript or original user when the
current assignee changes. Transcripts are not included in the admin summary
response. This stores one submitted transcript per lead, not every follow-up
call. Historical transcripts are not backfilled from Nutshell, and the weekly
job does not discover leads missing from the local database. The existing admin
import still discovers Call (GPP2) leads modified in the last 90 days.

Apply additive migration `0015_lead_sales_outcomes.sql` through the approved
database rollout before deploying. Existing leads have no stage/confirmation
until refreshed; do not infer these from their old status alone. Shared migration
and deployment require separate approval. Validate with `pnpm test:db:runtime`
(disposable PostgreSQL) and `pnpm test:db` (full migration rehearsal).

This collects outcome labels for later evaluation; it does not predict wins yet.
Open/pending and Won-but-incomplete leads are unresolved, not negative training
examples. Use transcripts captured before the outcome, and evaluate predictions
on later, held-out leads to avoid learning from information added after a sale.

## In-app call assessments

Assessments ship **off by default** behind the server-only `CALL_ASSESSMENTS_ENABLED` feature flag. Only the literal value `true` enables them, for all signed-in users in that deployment (there is no per-user allowlist). The authenticated dashboard passes this setting to the transcriber. When off, normal live transcription continues, but the browser does not upload assessment snapshots, assessment GET/POST endpoints return 404 after authentication without accessing the assessment table, and the recovery worker does not claim queued work or call OpenAI. Saved rows remain intact and pending work resumes on re-enable. An already-running model request can still finish; this flag is not cancellation of in-flight work.

After an in-app transcribed call disconnects, the app isolates that call's speaker-labeled turns, waits up to five seconds for outstanding transcription events, and uploads an immutable snapshot. The authenticated endpoint verifies the Twilio client leg belongs to the signed-in employee. `call_assessments` stores one row per Call SID with the user, call dates, transcript/quality flag, rubric version, model, processing state, assessment time, and structured scores and coaching. This does not require submitting a Nutshell lead.

The `initial-call-v4` rubric saves five 0–2 dimension scores or null (N/A), exact transcript evidence, limitations, strengths, up to two recommendations, proposed wording, and a practice exercise. There is no combined total, ranking, outcome input, or win prediction. Incomplete/one-sided captures and calls outside the initial-inquiry rubric become `not_assessable`, not zero. The model identifies behavior anchors and source turn IDs; the application maps anchors to scores, enforces N/A discovery for narrow board inquiries, and attaches full original text. Numeric judgments and strengths require agent evidence. Recommendations use fixed coaching templates rather than model-authored sales terms, and are omitted for dimensions rated strong or N/A. Model interpretation can still be wrong; these checks do not establish transcript accuracy or calibration. Human review and held-out calls remain required before employee-performance rollout.

V4 judges feasibility for the agreed next step, including a plan to resolve open constraints. Inventory credit requires an explicit availability check for the requested area/timing and return of suitable options, not a named internal department. Purpose credit covers a need-linked location or format choice with customer confirmation. A useful handoff needs an acknowledged deliverable, bounded update window, and review/contact plan, not a calendar appointment; coaching preserves existing commitments. Contract duration and billing interval may use different units without contradiction. Previous v3 evaluations and references remain historical evidence, not v4 validation; no previous assessment is rewritten by changing the rubric version.

Assessments alone use the pinned `gpt-5.4-2026-03-05` model with medium reasoning and an 8,000-token completion budget. Other sales-analysis features keep their existing model. Usage estimates include reasoning output tokens at the published standard rates ($2.50 input / $15 output per million tokens); cached-input discounts are not modeled. The three historical calibration calls and synthetic controls are regression evidence, not a validated prediction or employee-ranking benchmark.

The upload is saved before background scoring starts. `GET /api/cron/process-call-assessments`, protected by `CRON_SECRET`, recovers pending/expired work every five minutes in Vercel Production, processing up to two calls per invocation. Each call has at most three generation attempts and a five-minute exclusive processing lease; terminal failures retain the transcript and a sanitized reason. Owner-authenticated `GET /api/call-assessments?callSid=...` returns the saved record. There is no coaching dashboard or employee notification in this version.

Code can deploy with the flag absent or `false` before the assessment table exists. Before enabling, apply additive migration `0016_call_assessments.sql` through the approved rollout, verify existing `OPENAI_API_KEY`, Twilio credentials and `CRON_SECRET`, then set `CALL_ASSESSMENTS_ENABLED=true` in the intended deployment environment and redeploy. Reload already-open dashboards to pick up the setting for subsequent calls. To disable, remove the variable or set it to `false` and redeploy; stale tabs may attempt an upload but the server rejects it. Scoring incurs OpenAI usage charges and logs token usage. No historical transcripts are backfilled. Full transcripts and coaching persist until explicitly deleted (deleting the app user cascades); restrict database access accordingly. Shared migration, deployment and enabling assessments require approval.

Limitations: cell-forwarded calls are excluded. Browser uploads retry three times, but closing/reloading the tab before upload, lost connectivity beyond those retries, or an expired session can prevent saving; the server cannot recover audio never uploaded. The browser reports a save failure through call status. Once uploaded, scoring no longer depends on the tab staying open. Call-to-Nutshell-lead linkage and outcome-based evaluation remain separate work; never infer linkage from the current CRM assignee or matching transcript fragments.

## Billboard market data

Vercel syncs billboard market pricing from the Market Intel API every Sunday at 11:00 PM Central. Configure these server-only environment variables in Vercel:

```bash
CRON_SECRET=
DIALOGS_API_KEY=
OPENAI_API_KEY=
```

The cron runs at both possible UTC equivalents and performs the sync only during the matching Central-time hour, so daylight saving time does not shift the local schedule.

## Weekend voicemail AI recordings and transcripts

Saturday/Sunday calls routed through this app from 6 AM inclusive to 10 PM exclusive in `America/Chicago` hear a recording/transcription notice, start a dual-channel Twilio recording, and redirect to the AI agent. The recording continues through the AI conversation. Calls sent directly to the agent's hostname bypass this routing and recording setup.

Before deploying, create a Twilio Conversation Intelligence (classic) Service in the same account as `TWILIO_ACCOUNT_SID`, with unique name `weekend-voicemail-ai`, language `en-US`, **AutoTranscribe disabled**, and **DataLogging disabled**. The callback resolves this unique name; no additional Vercel environment variable is needed. Do not enable account-wide automatic transcription, which would transcribe ordinary sales calls too.

Twilio posts completed recordings to the signature-validated `/api/twilio/voicemail-ai-recording` endpoint. It verifies recording ownership and requests an Intelligence transcript using the Recording SID, with the Call SID as its customer key. Callback retries do not create additional transcripts. Connection/read failures and 5xx responses have bounded Twilio retries; persistent failures appear in Vercel logs as `Voicemail AI transcription request failed`. After resolving the cause, replay the recording callback using Twilio's signed webhook mechanism or request the transcript for that Recording SID through the Intelligence API.

The admin Voicemail AI tab shows recording audio, legacy Twilio transcripts, and Intelligence transcript text/status for the existing rolling 21-day call window. Refresh after transcription completes; Call Events may take 15 minutes to appear. A 21-day display window is not a Twilio deletion policy. Recording/storage/transcription charges apply, and old unrecorded calls cannot be recovered. Verify the spoken notice meets the business's recording-consent requirements before release.

## Playwright browser tests

Install PostgreSQL locally and put `initdb` and `pg_ctl` on your `PATH` (for Homebrew PostgreSQL 17: `export PATH="$(brew --prefix postgresql@17)/bin:$PATH"`). Run as a regular user, not root. Ports 3000 and 54329 must be free.

```bash
pnpm exec playwright install chromium
pnpm test:e2e
# Creative Studio only:
pnpm exec playwright test creative-studio.spec.ts
```

Playwright starts an isolated Next.js server and a temporary PostgreSQL cluster containing only a test user. Both stop after the run, and the database files are removed. Shell and `.env` service credentials are cleared for the app; the suite does not use the dev or production database.

The Creative Studio test opens the actual dashboard with a signed test session and exercises all seven intake answers, editable approval, website palette propagation, generation, download, failed revision/retry, refresh persistence, and reset. AI and telephony HTTP responses are mocked, so it verifies the browser workflow and request contracts—not live model quality or website extraction. Existing API/unit tests cover those server-side contracts. The tiny JPEG fixtures are synthetic, not customer artwork.

## Creative Studio AI and attachments

Set the server-only `OPENAI_API_KEY` in the local environment and the relevant Vercel environments. Creative Studio calls OpenAI directly for chat and PDF search (`gpt-5.4-mini`) and image generation/editing (`gpt-image-2.5-sunburst`), using the same key as the other OpenAI features. API usage is billed to that OpenAI project.

Each new concept produces two separate JPEGs: a bulletin (48′ × 14′, 24:7 face) and a matching poster (22′9″ × 10′6″, 13:6 face). The poster uses the generated bulletin as its visual reference and rearranges the same copy, branding and imagery rather than cropping or stretching it. These are outdoor concept photographs; the ratios describe the billboard face, not the 1536 × 1024 file canvas or guaranteed print-ready dimensions. Revisions regenerate both formats, replacing the selected pair only after both succeed. This uses two sequential image calls per generation and can take several minutes; it also costs more than the previous single-image workflow. The chat route requests a 600-second limit, requiring Vercel Fluid Compute on Pro/Enterprise; Hobby's 300-second maximum is insufficient for that configuration.

Admins can edit the bulletin, revision and poster adaptation prompts in **Admin → Creative Studio**, separately from the intake system prompt. Each group saves and resets independently. Image prompts are read when the next chat turn starts. Apply the additive migration `0010_art_wizard_image_prompts.sql` through the approved database rollout **before deploying this code**; the nullable column preserves existing intake settings and uses the default image prompts until customized. The migration has only been exercised against disposable local test data.

There is no daily image quota. The existing chat and PDF request rate limits remain. Migration `0009_remove_mockup_quotas.sql` drops the unused quota table; apply it through the normal, approved database rollout after the quota-free code is deployed. Historical migrations remain unchanged.

Lead submission attaches both files to Nutshell. If an upload fails after Nutshell creates a lead, **Retry image attachment** retries the original submitted pair on that exact lead, skipping files already uploaded. The server verifies a signed receipt binding the lead, both images, advertiser, and login session, and the browser preserves the receipt and original pair across refreshes in the same tab, separately from later design revisions. The retry never creates another lead, offers an alternate lead, or replaces the currently selected design. Existing single-image sessions remain supported. Older saved mockups without the receipt or original image must be downloaded and attached manually; do not resubmit the Lead Form to retry an image. Browser storage remains temporary: heed any storage warning and download both images before leaving.
