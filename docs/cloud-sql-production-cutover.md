# Production Cloud SQL cutover

John authorized moving production to Cloud SQL and preparing a safe migration on
December 1, 2026. This is a single cutover for all users, not a
pilot. **Production identities are provisioned and the migration identity's SQL
connection is verified. The approved vector installation and SQL migration grants
are committed and verified. A full data-copy rehearsal passed and rolled back;
no application data or schema was retained and production traffic is unchanged.**

## Collation-preserving rollback rehearsal passed

On December 1, 2026, the successful rehearsal ran from 20:09:51.006 to
20:13:41.010 UTC (230.004 seconds), copying **32,176 rows** across all nine source
tables. It used the verified direct Neon endpoint and an IAM-authenticated
connection to the exact production Cloud SQL instance. Source reads used a
repeatable-read, read-only snapshot. All destination operations were inside one
transaction that rolled back; the rehearsal has no commit mode.

| Table               |   Rows | Mapping                                       |
| ------------------- | -----: | --------------------------------------------- |
| User                |     14 | Same table, all 13 columns                    |
| Passkey             |     16 | Same table, all 9 columns                     |
| app_metrics         |      1 | Same table, both columns                      |
| art_wizard_settings |      0 | Same 3 columns; new image_settings stays null |
| billboard_locations | 30,356 | Same table, all 18 columns including vectors  |
| nutshell_leads      |  1,641 | Same individual-lead table, all 12 columns    |
| openai_logs         |     91 | Same table, all 10 columns                    |
| rate_limit_buckets  |     57 | Same table, all 3 columns                     |
| reported_issues     |      0 | Same table, all 12 columns                    |

All 82 source columns matched target types, nullability and defaults; existing
constraints and index definitions matched. PostgreSQL 18 records NOT NULL
constraints separately; nullability was compared through column attributes
instead of comparing those new catalog entries to PostgreSQL 17. Additional
read-only source inspection found no custom public functions, user triggers,
RLS-enabled tables or non-system schemas requiring separate migration.

All 15 recorded migrations were executed against the empty destination **before**
copying data. Their actual hashes/timestamps were checked in the transaction's
Drizzle journal; no source history was invented. The destructive historical SQL
therefore operated only on empty bootstrap tables. All four new notification,
inbox, discovery and aggregate-snapshot tables remained empty. Production leads
were not remapped to the dev aggregate table.

Every copied table matched a SHA256 digest over every mapped field, transported
as PostgreSQL text to preserve numeric precision, JSON, vector values and timestamp
microseconds. Data moved in memory in 100-row batches; no customer-record dump
was written to the orb. Source and destination values were compared in explicit
`COLLATE "C"` primary-key text order. Initial runs correctly stopped and rolled
back on a checksum mismatch caused by different default sort order; a separate
comparison confirmed the user rows themselves were identical.

**Collation preserved:** the new destination is `billboard_prod`. It matches
Neon's encoding `UTF8`, builtin provider `b`, locale/LC_COLLATE/LC_CTYPE
`C.UTF-8`, and collation version `1`. The rehearsal refuses any mismatch before
DDL and also compared ordering, lower/upper conversion and alphabetic matching
for 22 synthetic Unicode inputs. These passed across PostgreSQL 17 and 18;
they are representative checks, not exhaustive Unicode equivalence proof.
The original `billboard` database with `en_US.UTF8` remains untouched and is not
the cutover destination. Its earlier 32,145-row rehearsal remains historical
evidence in `live-rehearsal-report.json`.

Sequence next allocations were preserved without calling `nextval`: locations
409,660; individual leads 30,845; OpenAI logs 72,605. Sequence state is not MVCC
snapshot-isolated; these are rehearsal observations. Re-read under the final
enforced writer freeze, never infer allocations from row counts.

Inside the rollback transaction, runtime DML rights on every public table and
sequence grants/default privileges were exercised/configured; catalog checks
verified all four table DML permissions, no public CREATE, no journal schema
USAGE, and no migration-role membership. A fresh connection afterward confirmed
zero application tables, no Drizzle schema, and unchanged public/default ACLs.
All live connections closed. Existing vector and administrator bootstrap grants
remain; the rehearsal left no committed application schema or copied data.

Local synthetic validation covered matching builtin locales, rejection of a
mismatched locale before DDL, a 100-row batch
boundary, nonempty JSON settings, null/vector data, microsecond timestamps,
both sequence is_called states, deliberate row corruption, and refusal of a
populated destination without loss of its data. The disposable server was stopped
and removed. `PATH=/usr/lib/postgresql/18/bin:$PATH pnpm test:db` also passed all
seven existing tests, including migration-chain/application-schema equivalence.

Working scripts and metadata-only evidence are under
`.amp/in/orb-backup/production-iam/`: `rehearse.mjs`, `run-live-rehearsal.mjs`,
`test-rehearsal.mjs`, and `collation-rehearsal-report.json`. These are one-off rehearsal
tools. The repository importer described below supersedes them for further work;
no permanent production import has run. Final work still includes
deployment of the opt-in runtime support and live production identity verification,
source-to-live-deployment confirmation, backup restore proof, writer freeze and
callback preservation, and a final snapshot copy with post-commit readback.

## Verified infrastructure and initial source inspection

- GCP project: `cs-poc-l0o7at4xalxqxcyxekiay2j` (number `789243463553`).
- Destination instance: `billboard-source-db-prod`, connection name
  `cs-poc-l0o7at4xalxqxcyxekiay2j:us-central1:billboard-source-db-prod`.
- Destination database: `billboard_prod`. After the SQL bootstrap committed,
  a fresh read-only IAM connection verified vector 0.8.5 in `public` and zero
  application tables. No application schema or data has been imported.
- Read-only `gcloud sql instances describe` confirmed PostgreSQL 18, RUNNABLE,
  IAM authentication enabled, encrypted-only connections, seven retained backups,
  and seven days of PITR logs. Availability is ZONAL, not regional HA.
- After the owner completed wizard v3, `gcloud sql users list` confirmed IAM
  database logins for `amp-billboard-db-prod` and `vercel-billboard-prod`, alongside
  built-in `postgres` and `billboard_app`. The Amp production WIF token exchange
  and connector connection to the exact instance both passed. SQL confirmed
  database `billboard_prod`, the production migration username and read-only mode.
  The migration login now has CONNECT/CREATE on `billboard_prod` and USAGE/CREATE on
  `public`. The runtime login has CONNECT/USAGE but no database/public CREATE,
  migration-role membership or elevated role attributes. Neither login has
  SUPERUSER, CREATEDB, CREATEROLE or BYPASSRLS.
  Inspection rolled back and the connection/connector were closed. Vercel runtime
  token exchange and SQL access have not been exercised.
- The last inspected production deployment was `dpl_E5iPqqX3vtsbn8RFMPUNBe5jEbzu`,
  commit `0d11ff68445bc889aae79acd4627d1df85e1457f`. Its runtime requires Neon.
  Re-resolve the production alias before any operation; deployment metadata is
  not proof of the database endpoint, schema, or contents.

The owner supplied `NEON_PRODUCTION_MIGRATION_URL` through Amp's masked secret
entry. Read-only inspection succeeded using a repeatable-read transaction with
`transaction_read_only=on`, followed by rollback and connection close. The supplied
endpoint is `ep-damp-firefly-aiki9sa0-pooler.c-4.us-east-1.aws.neon.tech`, database
`neondb`, PostgreSQL 17.12, vector 0.8.0. It is a pooled endpoint; verify the direct
endpoint before the migration. Independently matching this endpoint to the live
Vercel production configuration remains outstanding.

Initial counts on December 1, 2026 (not a frozen cutover snapshot):

| Table               |   Rows |
| ------------------- | -----: |
| User                |     14 |
| Passkey             |     16 |
| app_metrics         |      1 |
| art_wizard_settings |      0 |
| billboard_locations | 30,356 |
| nutshell_leads      |  1,641 |
| openai_logs         |     60 |
| rate_limit_buckets  |     57 |
| reported_issues     |      0 |

Fourteen stored accounts does not establish fourteen active users. Preserve all
accounts and passkeys; do not filter the copy to an assumed nine-person roster.
This source has individual `nutshell_leads`, not the dev aggregate shape, and no
`drizzle.__drizzle_migrations` relation. It has no notification/inbox tables yet.
Create those new tables empty after reconciling the target schema; do not import
dev notifications or apply the dev summary mapping. Source sequence allocation
is much higher than row counts (locations 409,659; leads 30,844; logs 72,573 at
inspection), so resetting sequences from counts would be incorrect. Re-read
sequence state, including `is_called`, under the final write freeze.

The orb's infrastructure identity has Cloud SQL administration permission but
not project IAM administration. `iam.serviceAccounts.list` was denied. Do not
reset a built-in password, broaden the existing dev identity, or grant the app
the infrastructure identity to work around missing access.

## Access must precede an executable migration

1. The source secret has been supplied and initial read-only inspection completed.
   Confirm its project/branch/database against the live deployment's configured
   source and verify the direct endpoint. Keep credentials and customer data out
   of Git, artifacts and logs. Do not automatically load `.env` as migration input.
2. Completed by the owner: separate production migration and app accounts
   `amp-billboard-db-prod` and `vercel-billboard-prod`, with IAM database users.
   The wizard checks instance-scoped Client/Instance User grants; retain its
   verification report. The migration identity's live connection is verified.
3. The completed wizard uses dedicated production pools, without
   expanding the dev account. The app account is bound to the Vercel issuer
   and audience, restricted to owner `team_FBugBR74EEZc5vg6n78fLVSo`, project
   `prj_Kf3gkhf6EnJKEkC4WnJZfe723dVk`, and `environment=production`. Collect the
   wizard's exported team slug/settings and verify runtime token exchange;
   preview/staging tokens must not impersonate production.
4. Completed with explicit approval: the prepared SQL installed vector 0.8.5
   and granted migration DDL access, without transferring database/schema ownership.
   The preceding authorized reset changed only production `postgres`; the new
   password is in the owner's Amp secret `BILLBOARD_PROD_POSTGRES_ADMIN_PASSWORD`.
   The migration runner must still establish runtime table/sequence DML grants
   and owner-specific default privileges, without granting journal access or DDL.

The authorization to migrate is recorded. Administrator bootstrap and a rollback
copy rehearsal are complete. The remaining cutover requirements are listed above.

## Reconcile every source object before copying data

Inspect both databases through dedicated connections with read-only transactions.
Record database/session identities, PostgreSQL and extension versions, schemas,
tables, columns, constraints, indexes, triggers, functions, sequences, owners,
effective grants, row counts, and migration-journal hashes/timestamps. Record
metadata and digests only; do not expose user records or connection strings.

Compare against `db/schema.ts` and the applied migration chain. Produce an explicit
source-to-destination table/column mapping that accounts for every source object.
The dev import mapped an aggregate `nutshell_leads` row to
`nutshell_lead_summary_snapshot`; production may differ. Never assume the same
mapping or fabricate individual leads. Preserve users, password/passkey data,
settings, locations/vectors, logs, rate limits, notifications, frozen recipient
identity, acknowledgments, inbox state and sequence allocations where present.

Do not run `scripts/migrate-dev.ts`, `drizzle-kit push`, or the full historical
chain against populated production. Migration `0008` deletes wizard settings;
`0009` drops an old quota table. Source journals may differ from the dev chain.
Do not forge migration hashes to conceal differences. Reconcile with reviewed
additive SQL or build the verified target schema while empty, then copy data.
If destination data exists, stop before import and reconcile it; never truncate
or drop it as an automatic retry strategy.

`scripts/migrate-production.mjs` now implements an explicit-apply runner pinned
to the inspected endpoints, database names and identities. It holds a
destination session advisory lock through fresh-connection verification and uses
an all-or-nothing destination transaction. Constraints remain enabled and tables
copy in dependency order from a repeatable-read, read-only source snapshot.
Rows stream in memory; only metadata/checksums are emitted. Transactional sequence
restarts preserve the next allocation without calling `nextval`.

Rehearse using synthetic data locally and then an isolated, access-restricted
production-destination rehearsal with approved data handling. Do not point an
ordinary preview deployment at production data. Compare complete mapped rows
using deterministic, type-preserving checksums and counts, including nulls,
timestamps, JSON, vectors and duplicates. Independently verify constraints,
sequence bounds, app permissions and migration history. Repeat readback through
a fresh connection after commit. A count-only comparison is insufficient.

## Importer defaults to rollback; apply requires attended approval

Run `pnpm test:db:production` with PostgreSQL 18/pgvector tools on PATH for the
disposable suite. It tests rollback, wrong locale/identity, schema drift, concurrent
imports, inherited PUBLIC access, live sessions despite a connection fence,
guarded commit, populated-target refusal, lost commit responses and post-commit
corruption. CLI tests replace only external transports and exercise the actual
entry point. No production credentials or connections are used in those tests.

On December 1, 2026 at 21:04 UTC, the repository CLI completed a live rehearsal
with outcome `rolled-back`: 32,176 rows across nine tables, full-row checksums,
schema/journal/privilege checks and preserved sequence allocations. The fresh
connection found no application tables or journal afterward. Metadata is in
`.amp/in/orb-backup/production-iam/tracked-import-rehearsal.json`. This validates
the rehearsal path on the real endpoints, not production apply or the live fences.

`pnpm db:migrate:production --rehearse` is the default behavior, including with
no arguments. It reads `NEON_PRODUCTION_MIGRATION_URL`, accepts only the pinned
Neon host/database/owner, uses the direct endpoint with verified TLS, and selects
the dedicated production migration identity and exact Cloud SQL instance through
the connector. It does not load dotenv or use the app's `DATABASE_URL`.
Rehearsal copies inside a transaction, rolls back and checks the empty target
through another connection. It still accesses live data, so run only within the
approved migration/rehearsal scope. Capture stdout as a restricted metadata report.

Permanent import syntax is `pnpm db:migrate:production --apply --approval <file>`.
It requires a clean Git checkout, the exact reviewed HEAD in `releaseCommit`, an
attended terminal and an approval JSON file with these nonempty evidence references:

- `releaseCommit`: full 40-character reviewed commit SHA.
- `approvedBy`: accountable approving operator.
- `sourceConfigurationEvidence`: match the pinned source against the live app.
- `sourceBackup`, `destinationBackup`: recoverable backup identifiers.
- `restoreEvidence`: actual restore verification, not just backup status.
- `callbackPreservationEvidence`: tested buffering/replay or verified sender pause.
- `runtimeIdentityEvidence`: actual Vercel production IAM/SQL verification.

**References are operator attestations, not machine-verified proof.** Do not fill
them with placeholders or claim that their presence proves a backup, a vendor
guarantee, or callback preservation. Store only metadata in this file, never
credentials or records. These evidence requirements remain incomplete.

After opening its two connections, apply mode prints their backend PIDs and
waits for the operator to type `APPLY`. Before doing so, a separate administrator
must have established the reviewed maintenance/callback plan and these fences:

- On Neon, from an administrative connection to a different database, set
  `ALTER DATABASE neondb ALLOW_CONNECTIONS false`. Drain every other session in
  `neondb`, retaining the printed source importer PID; resolve prepared transactions
  explicitly. Do not blindly terminate sessions or discard prepared work.
- On Cloud SQL, disable login for
  `vercel-billboard-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam` with `ALTER ROLE ... NOLOGIN`.
  Drain other `billboard_prod` sessions, retaining the printed migration PID.
  No other non-superuser login may be a member of the runtime role.
- Keep both fences in place after import. Do not change controls concurrently.
  Administrators/superusers remain trusted. Verify this procedure and a separate
  administrator recovery connection on the actual providers before scheduling
  the live freeze; local PostgreSQL tests do not establish provider compatibility.

The importer checks these database controls before copying and immediately before
COMMIT; it neither installs nor removes them. It also rejects unexpected table
grantees, runtime DDL/journal access and missing runtime DML/sequence/schema access.
The administrator bootstrap owns schema grants; the importer grants privileges
only on its own new tables/sequences and their defaults.

Outcomes are `rolled-back`, `committed-and-verified`, `commit-unknown`, or
`committed-unverified`. For the latter two, retain the emitted expected manifest,
keep maintenance/fences active and investigate through fresh read-only connections.
Never rerun to discover whether COMMIT worked: a populated destination is refused,
not erased. Treat interruption without a conclusive outcome as uncertain too.
There is no automatic retry, source write, runtime activation or traffic switch.

## Runtime support is opt-in and not activated

The local release supports production through the existing Cloud SQL connector
and federation path. Neon remains the Vercel default when `DATABASE_DRIVER` is
unset. Explicit Cloud SQL selection requires both `VERCEL_ENV=production` and
`VERCEL_TARGET_ENV=production`, no custom-environment ID, and a SQL username
matching the impersonated service account. Direct postgres remains disallowed
for production. No deployed configuration has changed.

Configuration tests cover the default and conflicting environment/identity
settings. Database initialization/credential-refresh tests accept the configured
production owner/project and reject preview, staging, development, absent or
foreign claims, custom-environment tokens and verifier failures. These use mocked
external token/connector boundaries; they do not prove live Google IAM policy or
Vercel token exchange. Keep the dedicated production pool/account bindings and
verify the real runtime identity before cutover. Do not use dev credentials.

Prepare the reviewed release's production configuration as a consistent set:
`DATABASE_DRIVER=cloudsql`, the exact connection name above,
`CLOUD_SQL_DATABASE=billboard_prod`, the provisioned IAM `CLOUD_SQL_USER`, and matching
`GCP_SERVICE_ACCOUNT_EMAIL`, WIF pool/provider/project number and Vercel owner/project
IDs. Production uses no staging custom-environment ID. Keep the Neon rollback
configuration securely available. Changing `DATABASE_URL` alone is not a cutover.

Validate PostgreSQL runtime behavior, migrations, authentication, permissions,
Clear persistence and recovery in disposable tests, then test the production
federation path under controlled maintenance conditions before accepting traffic.
Use the normal branch/PR path; never commit or push directly to `main`.

## Freeze all writers, then perform one final copy

Schedule the maintenance interval after measuring rehearsal duration; do not
promise a duration before measurement. The importer now enforces preconditions
for persistent database fences. The application maintenance gate and independent
callback capture/replay code are prepared locally, but are not deployed or
provisioned. Verify the controls below before live cutover.

1. Take and verify recoverable backups of both source and any existing destination
   data. Record backup identifiers, restore procedure and measured rehearsal results.
2. Pause user mutations, cron/recovery jobs and every integration that writes the
   source, including Nutshell and Twilio paths and older Vercel deployments. Drain
   in-flight work. Inspect database sessions and use verified database permissions
   or equivalent enforcement so old clients cannot keep writing after the freeze.
   A new environment variable alone does not stop already-running deployments.
3. Preserve incoming callbacks in a tested durable buffer with replay/deduplication,
   or pause the sender using a verified retention/replay procedure. A 200 response
   without durable storage loses data; a 503 response alone does not prove vendor
   retry. If callbacks cannot be preserved, stop before the freeze and resolve that
   gap. Best-effort discovery does not prove coverage of all missed events.
4. Under the enforced freeze, take the final consistent source snapshot and copy
   with the reviewed runner. Verify full mapped counts/checksums, sequences, schema,
   permissions and journal through a fresh connection. Fail closed on mismatch.
5. Deploy the exact tested release with the production Cloud SQL configuration
   while traffic remains gated. Confirm server-side database identity and IAM login,
   authentication for existing accounts/passkeys, access isolation, and reads.
   Track any synthetic smoke-test writes explicitly; do not create live leads
   or send user notifications merely to test connectivity.
6. Once smoke checks pass, open traffic for **all users**, resume jobs and replay
   buffered callbacks with idempotency checks. Keep the retired Neon writers
   fenced. Reload clients before enabling discovery so recovered backlog remains
   silent. Keep the launch cutoff fixed and preserve Clear state.

Record the first accepted production write to Cloud SQL. That is the rollback
boundary; it is more important than the deployment's READY timestamp.

## Maintenance and independent callback preservation

`CUTOVER_MAINTENANCE=true` enables the root Next.js proxy for all paths, including
pages, server actions, API mutations, cron and static assets. Ordinary requests
receive a non-cacheable 503 and Retry-After. An unset/empty value or `false` retains
normal behavior; an unrecognized nonempty value fails closed. There is no user
or arbitrary-header bypass. This gate does not stop older deployments, already
running handlers or existing streams; the database fences remain mandatory.
The proxy buffer limit preserves the existing 35 MB action limit; callback bodies
are independently limited to 1 MiB.

Known callback paths authenticate without opening either SQL database:

- Nutshell uses the existing bearer token and validates the complete batch before
  capture. Only event/lead identifiers are stored, not embedded customer records.
- Twilio validates the signature against the original request URL and form body.
  Captures retain the form body and recognized operational query fields, but not
  authorization headers or protection-bypass query credentials. These objects
  contain sensitive caller/transcription information and require restricted access.
- A successful capture is a create-only Cloud Storage object followed by a
  checksum-validated readback. A duplicate is acknowledged only after verifying
  the existing object. Storage, identity or integrity failures are not acknowledged.
  No local disk, application table, in-memory queue or background promise is the
  durable source of truth. A failed response still does not prove sender retry.
- Asynchronous Twilio callbacks receive 204 after capture. TwiML/TaskRouter
  call-control requests are captured but return 503: storage cannot answer a
  real-time routing instruction. **Drain active calls and establish a separately
  tested, database-independent inbound fallback before activation.** This code
  does not provide a voicemail/call-routing fallback or guarantee uninterrupted calls.

### Provisioning and live evidence still required

Prepare the dedicated private bucket
`billboard-prod-cutover-callbacks-789243463553` in the same GCP project, with uniform
bucket-level access, enforced public-access prevention and versioning. Do not
enable automatic expiry while reconciliation is outstanding. Choose and approve
the sensitive-data retention period; delete only after reconciliation and the
approved retention period, with a separately authorized operator identity.

The code reuses the already-provisioned production service account
`vercel-billboard-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam.gserviceaccount.com`
with storage-scoped tokens, not SQL credentials. Add only bucket-scoped Object
Creator and Object Viewer permissions; do not add delete/overwrite, project
administration or general storage administration. Existing SQL grants and
production-only Vercel federation remain unchanged. SQL `NOLOGIN` does not
disable GCP token exchange; verify storage access while SQL is fenced.
The client independently verifies the existing owner/project and production
claims; preview/staging/custom environments are refused. Do not broaden dev
identities. No new service account, pool or key file is needed. The bucket and
storage grants have not been provisioned by this code change.

Use one unique `CUTOVER_RUN_ID` (1–80 ASCII letters/digits/hyphens, starting with a
letter/digit), retained across both maintenance deployments and any retries.
Objects live under `cutover/<run>/captures/<sha256>.json`; receipts are separate
`replayed` objects. Never change the run ID to conceal an outstanding backlog.
Verify actual Vercel token exchange, create/read/list, denied overwrite/delete,
denied preview access and synthetic callback capture under the deployed URL
before fencing SQL. A local simulated storage transport does not prove bucket
IAM, cloud durability, ingress availability or Vercel signature URL fidelity.

### Explicit replay and reconciliation

Keep maintenance enabled after the final import and target readback. After
explicitly authorizing destination writes, enable the target runtime login and
set `CUTOVER_REPLAY_ENABLED=true` with a new server-only `CUTOVER_REPLAY_SECRET`
of at least 32 characters. This is a restricted operator credential, not a user
session or the webhook secret. Retire it after reconciliation. Deploying these
settings does not authorize using the endpoint without the cutover approval.

With `Authorization: Bearer <operator-secret>`, GET `/api/admin/cutover/replay`
lists at most 100 capture IDs and an optional `nextPageToken`. Pass that token as
`pageToken` until exhausted. POST the same path with `id=<capture-id>` to replay
one selected object. Never put the operator secret in a query or logs.

Replay checks the exact Cloud SQL instance/configuration and the actual SQL
database/user before inserting. Neon and arbitrary destinations are refused.
Nutshell references insert atomically with `ON CONFLICT DO NOTHING`; existing
processed rows, attempt counts, notifications and Clear state are untouched.
New rows use the existing silent recovery path (`origin=discovery`) and the
original vendor event ID. No hydration, external email or desktop alert is sent
by replay. A receipt is written only after SQL succeeds. If SQL succeeds but the
receipt response is lost, retrying the same capture is safe; neither captures
nor SQL rows are deleted. Retained capture IDs may be listed again after replay.

Twilio returns `manual-review-required` without replaying actions or marking the
capture complete. Review captured event timestamps/IDs against current Twilio
call, recording and task state; explicitly reconcile missed counters, worker
state or email work. Do not replay old routing instructions, worker-state updates
or side effects merely in timestamp order. Record each reviewed capture and
resolution in the restricted cutover log. Outstanding Twilio captures are an
open reconciliation requirement, not successful automated recovery.

During maintenance, watch callback 5xx/401/403 rates, capture timestamps/counts,
oldest unreconciled capture and replay failures. Any authenticated capture failure
or call-control request is a stop/investigate signal; preserve evidence and do
not assume the sender will retry. Confirm intake with an approved synthetic
callback after each deployment. Drain/retire old maintenance deployments, then
repeat a complete listing from the beginning: arrivals during paginated scans
may precede an earlier cursor. Reopen traffic only after reconciling the final
inventory or recording an explicitly approved remaining backlog and operator.
Callback monitoring/alert delivery is an operational requirement, not provisioned
by this code. The unresolved vendor guarantees remain unresolved.

Local checks: `BILLBOARD_CUTOVER_TEST=1 pnpm exec vitest run proxy.test.ts
lib/cutover/callbacks.test.ts` with PostgreSQL tools on PATH. The HTTP boundary
tests include blocked mutations/cron, scoped operator access and Neon refusal.
The capture/replay tests replace the external object-storage transport and use
real disposable PostgreSQL for interrupted/concurrent replay and preserved
processed/Clear state. They do not contact production or prove live cloud IAM.

## Rollback changes after the first Cloud SQL write

Before accepting new destination writes, a failed validation can return to the
unchanged Neon source: gate traffic, restore the known Neon deployment/config,
confirm identity and remove the source write fence. The prepared replay endpoint
intentionally refuses Neon; the inspected Neon source has no webhook inbox.
Retain the callback buffer for manual reconciliation or a later approved Cloud
SQL retry, rather than claiming automatic replay into the old deployment.
Retain failed destination evidence; do not drop databases.

After new production writes reach Cloud SQL, **do not simply switch back to Neon**.
That would lose new data and resurrect old acknowledgment/inbox state. Gate
traffic again, preserve callbacks and both database states, and prefer a compatible
application rollback that still uses Cloud SQL. The old Neon-only deployment is
not such a rollback. A database rollback requires a rehearsed reverse reconciliation
of inserts, updates, deletes, sequences and journal compatibility before reopening.
Until that procedure is verified, remain in maintenance rather than accept split
writes. PITR is disaster recovery, not an automatic cross-platform merge.

## Release evidence and stop conditions

Stop on mismatched identity, schema/journal drift, unexplained destination data,
checksum differences, unpreserved callbacks, failed production token exchange,
cross-user visibility, lost Clear state or application write errors. Keep the
database move distinct from the unresolved Chrome background/click-through and
Nutshell completeness/visibility/retention/quota guarantees.

During cutover, inspect connector/auth failures, database connection use, request
errors/latency and inbox backlog continuously. After reopening, verify all-user
sign-in and a controlled delivery/Clear/reload case, then compare queue age and
delivery errors against the pre-cutover baseline. Any data-integrity or recipient
isolation failure requires immediately gating traffic; repeated connector failures
require maintenance and diagnosis, not a blind switch to stale Neon.

Completion requires a recorded release SHA/deployment, verified database identity,
source/target inventory and checksums, backup/restore evidence, freeze/replay
evidence, smoke-test results and the rollback boundary. None is replaced by a
RUNNABLE instance or passing local tests.
