# Production Cloud SQL cutover

## Incremental schema migrations after cutover

Use `pnpm db:migrate:production-schema` for subsequent schema releases, not
`db:migrate:production` (the historical data-copy tool) or `db:push`.
With no arguments the new command refuses before authentication or connection.
The incremental runner is implemented and tested locally; it has not been run
against production as part of this change. Its disposable regression suite runs in `pnpm test:db:production`.

### GitHub schema promotion by approval

Run `just pr` from a feature branch to push it and open or reuse a PR to `staging` as your GitHub user. After merge, staging CI rehearses the migrations, applies them to `billboard_dev`, and checks the Vercel staging deployment for the same commit. Run `just release-pr` to verify remote staging and open or reuse a PR to `main`. Review the deployed app before merging. Use a merge commit and keep the `staging` branch. No job merges a PR automatically.

Before the first staging merge:

1. In [Vercel Environments](https://vercel.com/billboardsource-ai/billboard-source-ai/settings/environments), set **staging → Branch Tracking** to exactly `staging`. Keep production on `main`. Never configure staging with `billboard_prod` or production credentials.
2. Require PRs and the four CI checks on both branches. Keep **Verify staged release** required on `main`: release PRs skip the duplicate quality, Playwright and migration rehearsal jobs. This check requires all four checks to have passed on the same staging push attempt for the identical Git tree. Security still runs on every PR because advisories can change. Keep `main` as the default branch.
3. Configure the [dev environment and Google identity](cloud-sql-dev-migrations.md#github-actions-dev-migrations-disabled-until-provisioned) for staging. Do not extend production access to staging. Rerun all staging jobs after fixing missing permissions, not just the failed job.

After merge to `main`, release the schema and code separately. Keep **Auto-assign Custom Production Domains** off in Vercel. The old app keeps serving users during migration, so migrations must work with that version.

Before the first merge, create a GitHub environment named `production-build`. Restrict it to the `main` branch only, with no required reviewers. Add `VERCEL_TOKEN` as an environment secret using a dedicated Vercel token with the minimum permissions to deploy, inspect and promote this project. Never expose the token to preview or staging workflows.

For manual recovery, use a trusted, updated checkout. Run `mise install` to install `just` and Node. Install GitHub CLI and Vercel CLI with `deploy --json` support. Run `gh auth login` as the repository owner and `vercel login` with access to the production project. No local database credentials are needed.

To avoid shared GitHub API rate limits, set `MIGRATION_READ_TOKEN` as a sensitive **Production** variable in Vercel. Use a fine-grained token for this repository only, with read-only Actions and Contents access. Without it the build uses public GitHub reads and blocks on any verification error.

Leave the GitHub repository variable `PROD_MIGRATIONS_ENABLED` unset or set it to `true`. Set it to `false` to pause new GitHub Actions schema checks, builds and promotions, including retries. Check queued and running releases separately. The switch does not cancel work already in progress or block manual releases outside GitHub Actions.

1. Wait for **Promote production schema** in GitHub. It compares the full production journal with the release's ordered migration hashes and timestamps. An exact match skips database approval and all writes. A matching prefix with missing migrations requires approval, even for a code-only PR. A missing, divergent or unreadable journal blocks the release.
2. **Build production** starts automatically after the schema workflow succeeds. Direct Vercel Git deployments stay off for `main` to avoid racing the schema check. GitHub verifies the triggering schema attempt, builds a clean clone of current `main` with `--skip-domain`, and records the ready deployment ID in the `Staged dpl_...` job. Vercel independently checks the schema before building.
3. The `Staged dpl_...` job automatically promotes the build ID from this run. It records the prior live ID, rechecks the deployment, main commit, CI and schema attempt, then switches traffic. GitHub checks the public login page's server-rendered HTML for that deployment ID and an email form, the signed-out dashboard redirect and the passkey API's 401 response. The HTML check does not exercise browser interactivity. Neither promotion nor these checks start a Vercel build.

If the promotion job fails, inspect the live domain first: a failed smoke check can leave the new version live. For a regression, gate traffic, record the callback interruption and preserve both database states. Use Vercel Instant Rollback only after confirming the prior deployment ID from the original promotion log uses Cloud SQL and supports the current schema. Never roll back to a Neon-only deployment. If compatibility is uncertain, stay in maintenance. **Do not retry a rolled-back release.**

For a transient failure, choose **Re-run failed jobs** in GitHub Actions. The job reuses the build output and skips switching traffic if that deployment is already live. **Re-run all jobs** starts another production build.

If the build fails, check Vercel for an existing deployment before retrying. Rerun the build workflow for the current schema attempt or use `just release` locally as a fallback. `just migrate-prod` watches GitHub, `just check-prod` verifies without waiting, and `just build-prod` stages a local build. For local builds, promote from the same machine and user account using the private receipt in `~/.local/state/billboard-source-ai/receipts/`. Never copy a receipt from another user or checkout.

The CLI rechecks the repository owner, deployment, schema and current main after confirmation. Both the CLI and Vercel require the schema workflow to name the latest successful main push CI run and attempt. Rerunning CI invalidates the previous schema evidence even if the commit is unchanged. Wait for the replacement schema workflow and stage a new build. Older workflows without the CI attempt in their title cannot authorize a release.

The local receipt assumes you control the machine and its home directory. Restrict production promotion access in Vercel to the release owner and the main-only `production-build` environment. Direct dashboard or API promotions bypass the release checks.

On the release PR and again on `main`, **Verify staged release** compares the complete Git tree with the staging tip. It requires successful dev identity, migration and Vercel jobs on the same staging push attempt, plus a successful staging deployment from Vercel. A Preview status or skipped migration cannot qualify. The production candidate must still be current `main` and pass this check, quality, browser, security and disposable migration checks on the same CI attempt. The workflow uses the CI run's `head_sha`, not the promotion workflow's `GITHUB_SHA`.

Production approval waits in its own workflow and concurrency group, leaving main CI and its existing dev serialization independent. After environment approval, admission is checked again from trusted workflow code before checking out the candidate. The runner validates exact-SHA approval and clean checkout before Google authentication, then repeats admission before database access. Advancing main while approval waits makes the old request ineligible; use the newer successful main run. GitHub concurrency is not a FIFO queue and may replace pending requests. A running migration is never canceled by a newer request and finishes under its transaction and advisory lock; the main-ref check is an admission check, not an atomic lock on branch updates.

#### One-time read-only setup before enabling this workflow

The journal check runs without environment approval. Give it a separate identity. Missing access blocks all new releases. Do not relax the migration account's trust policy.

1. Create `billboard-schema-reader@cs-poc-l0o7at4xalxqxcyxekiay2j.iam.gserviceaccount.com`. Grant only Cloud SQL Client and Cloud SQL Instance User scoped to `billboard-source-db-prod`. Register it there as a Cloud SQL IAM service account user.
2. Create a separate `github-billboard-reader` workload identity pool with provider `github-actions`. Use the issuer, audience, mappings and conditions below, replacing only the environment subject with `repo:john22n/billboard-source-ai:ref:refs/heads/main`. Grant `roles/iam.workloadIdentityUser` on the reader alone to `principalSet://iam.googleapis.com/projects/789243463553/locations/global/workloadIdentityPools/github-billboard-reader/attribute.repository_id/1016437788`.
3. In `billboard_prod`, have an authorized administrator grant the following privileges. Verify the reader cannot access application tables, write journal rows, create objects or assume the migration role.

```sql
GRANT CONNECT ON DATABASE billboard_prod TO "billboard-schema-reader@cs-poc-l0o7at4xalxqxcyxekiay2j.iam";
GRANT USAGE ON SCHEMA drizzle TO "billboard-schema-reader@cs-poc-l0o7at4xalxqxcyxekiay2j.iam";
GRANT SELECT (id, hash, created_at) ON drizzle.__drizzle_migrations TO "billboard-schema-reader@cs-poc-l0o7at4xalxqxcyxekiay2j.iam";
```

#### Approval and migration account setup

Before the first promotion, an administrator must:

1. In the **GitHub** environment `cloud-sql-production`, restrict deployments to `main`, keep **Required reviewers** enabled with `john22n`, uncheck **Prevent self-review**, and keep administrator bypass disabled. Save the protection rules. If required reviews are unavailable, keep CI production migration disabled and use the attended CLI below.
2. Configure a separate Google WIF pool `github-billboard-prod`, provider `github-actions`, GitHub Actions issuer and default audience. Map `google.subject=assertion.sub` and `attribute.repository_id=assertion.repository_id`. Require **all** of the following provider conditions:

   ```text
   assertion.repository_id == '1016437788' &&
   assertion.repository_owner_id == '15069297' &&
   assertion.sub == 'repo:john22n/billboard-source-ai:environment:cloud-sql-production' &&
   assertion.ref == 'refs/heads/main' && assertion.event_name == 'workflow_run' &&
   assertion.workflow_ref == 'john22n/billboard-source-ai/.github/workflows/promote-production-schema.yml@refs/heads/main'
   ```

3. Grant `roles/iam.workloadIdentityUser` on **only** the existing production migration service account `amp-billboard-db-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam.gserviceaccount.com` to `principalSet://iam.googleapis.com/projects/789243463553/locations/global/workloadIdentityPools/github-billboard-prod/attribute.repository_id/1016437788`. Verify the provider, binding and account's existing production-instance-only SQL permissions before enabling the repository switch. Do not grant project-wide SQL administration, reuse dev federation, or put migration credentials in Vercel.
4. Give that migration account a custom role containing only `cloudsql.backupRuns.list`. Restrict the binding to production [backup runs](https://cloud.google.com/sql/docs/postgres/iam-conditions#limit-access-to-backup-operations-for-test-instances). A project IAM administrator can run these commands once in Cloud Shell:

   ```bash
   project=cs-poc-l0o7at4xalxqxcyxekiay2j
   gcloud iam roles create billboardProdBackupLister --project="$project" \
     --title='List production Cloud SQL backups' --permissions=cloudsql.backupRuns.list --stage=GA
   gcloud projects add-iam-policy-binding "$project" \
     --member="serviceAccount:amp-billboard-db-prod@$project.iam.gserviceaccount.com" \
     --role="projects/$project/roles/billboardProdBackupLister" \
     --condition="title=production-backups,expression=resource.type == 'sqladmin.googleapis.com/BackupRun' && resource.name.startsWith('projects/$project/instances/billboard-source-db-prod/')"
   ```

Only `john22n` (GitHub account ID `15069297`) can approve, including their own releases. Review the candidate SHA, pending SQL and recovery plan. In **Review deployments**, select `cloud-sql-production` and click **Approve and deploy**. Comments are optional and never supply migration inputs.

Before opening the approved write connection, CI checks Cloud SQL for a successful backup of `billboard-source-db-prod` completed within the last 24 hours. The job logs its ID and completion time. If the lookup fails or no backup qualifies, fix access or wait for a successful backup before retrying. Backup status does not verify a restore. Keep a tested recovery plan.

To retry a failed preflight, choose **Re-run failed jobs** in **Promote production schema** and approve the new deployment. GitHub reports reviews by run, so the runner also checks that the current attempt's exact job waited for the production environment and is now running. A previous job's deployment cannot qualify. If main advanced or CI was superseded, use the latest successful main CI run instead. Inspect the live journal before retrying an ambiguous commit. Runs created before this workflow change still use their original rules.

### Attended alternative

After separate migration approval, an attended operator uses
`pnpm db:migrate:production-schema --apply --approval <file>` from a clean,
committed checkout. The JSON approval file must contain `releaseCommit` (exact
40-character HEAD SHA), `approvedBy`, `backupReference`, `restoreEvidence`, and
`rollbackPlan` (nonempty references). Keep it outside tracked source. These
references record human-reviewed evidence; the runner cannot prove a backup is
restorable or authenticate the approver. It requires the literal terminal
confirmation `APPLY billboard_prod` and rechecks the checkout before connecting.

The CLI uses the existing local Amp GCP federation configuration, pins the
production Cloud SQL instance, database and IAM migration identity, and ignores
database URLs, dotenv files and caller-supplied targets. It never connects to
Neon. The exported migration operation accepts a dedicated idle connection only;
the CLI supplies the transport and approval boundary.

The database must already have a journal matching the checkout through at least
`0014`. Missing, edited, incomplete or newer history fails closed. The runner
shares the cutover advisory lock, checks the runtime role and vector extension,
and applies only pending SQL. Schema changes, journal entries and runtime grants
commit together, after verifying effective table/sequence permissions. Lock waits
are bounded to five seconds and each statement to sixty seconds. Correct the
cause of a rejected migration before rerunning; transactional rollbacks can leave
harmless sequence gaps. A lost COMMIT response is reported as unknown: inspect
the live journal through a separately approved read-only check before retrying.
History matching does not prove the absence of manual schema drift. No automatic
down-migration or restore is provided; use the reviewed rollback plan.

## Recorded production release — December 2, 2026 UTC

**Production is on Cloud SQL for all users.** This release record supersedes the
historical preparation and rehearsal observations below; it is not a continuous
health check. John authorized and accepted an after-hours cutover without callback
buffering, including possible missed events and manual reconciliation.

| Item                 | Verified release state                                                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production URL       | https://billboard-source-ai.vercel.app                                                                                                                                                                                  |
| Merged release       | [PR #168](https://github.com/john22n/billboard-source-ai/pull/168), commit [`c9638bee955aee3411f8e1ce2229eee92d20d728`](https://github.com/john22n/billboard-source-ai/commit/c9638bee955aee3411f8e1ce2229eee92d20d728) |
| Main deployment      | `dpl_Ey5PLEFhHEGxaS4GaSNucVaW98h6`, READY                                                                                                                                                                               |
| Database             | `billboard_prod` on `billboard-source-db-prod`, `us-central1`                                                                                                                                                           |
| Runtime identity     | `vercel-billboard-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam`                                                                                                                                                              |
| Configuration        | `DATABASE_DRIVER=cloudsql`, `CUTOVER_MAINTENANCE=false`                                                                                                                                                                 |
| Maintenance interval | December 2, 02:49:38.343–02:56:39.220 UTC; December 1, 8:49–8:56 PM Central                                                                                                                                             |
| Retired source       | Neon `neondb` retained with `ALLOW_CONNECTIONS=false`                                                                                                                                                                   |

The guarded importer at reviewed commit `ca13566388eca20a64e634d3bc606194e0afcaa7`
returned **`committed-and-verified`**: 32,169 rows across nine tables, full mapped-row
SHA256 checksums and fresh-connection readback, with schema, migration journal,
runtime privileges, C.UTF-8 collation and sequence allocations verified. This
included 14 accounts, 16 passkeys, 30,356 locations and 1,641 leads. Source and
destination fences were verified before commit. The destination runtime login
was subsequently re-enabled; the source fence remains in place.

The source backup at
`gs://billboard-prod-migration-backups-789243463553/neon/20261202T022634084Z.dump`
(generation `1796178421239914`) was restored into a disposable database and all
nine tables' counts and full-row digests matched. The restore database was removed.
Destination backup `1796162400000` succeeded; PITR and deletion protection were
enabled. No customer dump was stored in the orb. Future recovery must recheck
backup availability and retention rather than assume these dated backups remain.

Actual Vercel production federation and SQL identity passed. Post-cutover checks
passed 28 authenticated API reads across all 14 accounts, signed-out rejection,
passkey-options generation and Playwright-rendered login. Password sign-in and
physical passkeys were not exercised. [Merged-main CI](https://github.com/john22n/billboard-source-ai/actions/runs/46798895990)
passed, including guarded dev migrations. At that release, the production-import
and PostgreSQL-runtime suites were run manually; CI now runs `test:db`,
`test:db:runtime` and `test:db:production` sequentially on disposable PostgreSQL
18/pgvector in the migration-test job. Those tests require no live credentials
and do not perform a shared production migration.

**Rollback boundary has been crossed:** Cloud SQL accepted application writes
after reopening, including discovery checkpoints. Do not reopen Neon or promote
the old Neon-only deployment as a rollback. Gate traffic and use a Cloud
SQL-compatible application rollback, or separately rehearse reverse reconciliation.
Do not rerun the completed importer against the populated destination.

The overlapping 02:39:38–03:00:45 UTC reconciliation read returned zero visible
new Nutshell leads and zero Twilio calls; active call/task checks were also empty.
This is bounded evidence, not proof of vendor completeness or assignment-history
coverage. [Notification activation and delivery evidence](nutshell-webhook-receiver.md#production-notification-activation--december-2-2026-utc)
records the subsequent real webhook and durable Clear test. Vendor guarantees and
native desktop behavior remain separate limitations accepted for this launch.

Detailed metadata and approvals are recorded in the
[release evidence](https://ampcode.com/artifacts/web-leads-release-readiness-8bc093a1-9f4d-4e95-97fa-8d7aa0ae9dec)
(Amp workspace access required). Scratch reports under
`.amp/in/orb-backup/production-iam/` are session-local evidence, not a prerequisite
for interpreting this runbook. The procedures below describe the completed
cutover and future recovery planning; they are not authorization to repeat it.

## Historical collation-preserving rollback rehearsal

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
the permanent import and post-commit checks are recorded above. These rehearsal
results predate that import and must not be mistaken for the current target state.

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
- `callbackInterruptionAccepted`: literal `true`, recording the approved risk of
  interrupted callbacks and potentially unrecoverable events without buffering.
- `callbackReconciliationPlan`: reference to the operator, planned after-hours
  window, and post-cutover Nutshell/Twilio review procedure below.
- `runtimeIdentityEvidence`: actual Vercel production IAM/SQL verification.

**References are operator attestations, not machine-verified proof.** Do not fill
them with placeholders or claim that their presence proves a backup, a vendor
guarantee, or recovery of interrupted callbacks. Store only metadata in this file, never
credentials or records. The completed release's evidence is recorded above;
any future operation requires its own reviewed, current evidence.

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

## Runtime configuration and identity boundaries

The release supports production through the existing Cloud SQL connector
and federation path. Neon remains the Vercel default when `DATABASE_DRIVER` is
unset. Explicit Cloud SQL selection requires both `VERCEL_ENV=production` and
`VERCEL_TARGET_ENV=production`, no custom-environment ID, and a SQL username
matching the impersonated service account. Direct postgres remains disallowed
for production. The recorded production deployment explicitly selects Cloud SQL;
the Neon code default is not the current production configuration.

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

Plan the window after 7 PM Central and use measured rehearsal duration rather
than promising an untested outage length. Confirm human users and active calls
are clear: the nightly job sets human TaskRouter workers offline, excludes the
voicemail worker, and does not revoke every app session. App logout uses a
ten-hour session lifetime. The maintenance gate and persistent database fences
remain required; no buffer or replay infrastructure is part of this release.

1. Take and verify recoverable backups of both source and any existing destination
   data. Record backup identifiers, restore procedure and measured rehearsal results.
2. Pause user mutations, cron/recovery jobs and every integration that writes the
   source, including Nutshell and Twilio paths and older Vercel deployments. Drain
   in-flight work. Inspect database sessions and use verified database permissions
   or equivalent enforcement so old clients cannot keep writing after the freeze.
   A new environment variable alone does not stop already-running deployments.
3. Record the maintenance start time, approving owner, reconciliation operator
   and accepted interruption risk. Return 503 to incoming callbacks during the
   window; do not acknowledge receipt or claim buffering. Calls and web events
   can still arrive after hours. Vendor retries and complete recovery are not
   guaranteed, and some missed events may be unrecoverable. This is the owner's
   accepted tradeoff, not a callback-preservation gate requiring new infrastructure.
4. Under the enforced freeze, take the final consistent source snapshot and copy
   with the reviewed runner. Verify full mapped counts/checksums, sequences, schema,
   permissions and journal through a fresh connection. Fail closed on mismatch.
5. Keep the public production alias in maintenance. Use an access-restricted
   release deployment with maintenance off for application smoke checks; the
   maintenance proxy itself has no operator bypass. Verify deployment protection
   before enabling the target runtime login. Confirm server-side database identity
   and IAM login, authentication for existing accounts/passkeys, access isolation,
   and reads. Authentication may write session state: record the first target write
   as the rollback boundary even before reopening. Do not create live leads or
   send user notifications merely to test connectivity.
6. Once smoke checks pass, open traffic for **all users**, resume jobs and record
   the maintenance end time. Review Nutshell and Twilio activity for the interrupted
   window using the procedure below. Keep the retired Neon writers fenced. Reload
   clients before enabling discovery so recovered backlog remains silent. Keep
   the launch cutoff fixed and preserve Clear state.

Record the first accepted production write to Cloud SQL. That is the rollback
boundary; it is more important than the deployment's READY timestamp.

## After-hours maintenance without a callback buffer

> **Retired after cutover:** The global root Next.js proxy (`proxy.ts`) used for the
> December 2 cutover has been removed so normal production traffic does not pay for an
> extra Node.js Fluid Compute invocation on every request and static asset. For any
> future planned maintenance window, apply an explicit temporary gate (such as Vercel
> Firewall rules or a temporary release branch) alongside the mandatory database fences.

Historically, `CUTOVER_MAINTENANCE=true` enabled the root Next.js proxy for all paths, including
pages, server actions, API mutations, callbacks, cron and static assets. All requests
received a non-cacheable 503 and Retry-After. An unset/empty value or `false` retained
normal behavior; an unrecognized nonempty value failed closed. There was no user
or arbitrary-header bypass. This gate did not stop older deployments, already
running handlers or existing streams; the database fences remain mandatory.
The server action request-body limit remains 35 MB to preserve existing upload
behavior; it is not durable callback storage. The former
Cloud Storage capture code and operator replay endpoint have been removed.
No bucket, new IAM grants, replay secret or run-ID configuration is required.

Keep the window short and staffed by the cutover operator. Schedule it after
7 PM Central, but verify the actual date/window and staff availability before
starting; this document does not create a schedule. Verify no active calls or
user work remain, including voicemail/AI calls, rather than treating workers'
offline status as proof that integrations stopped. Unexpected active work means
wait or obtain a specific decision before interrupting it. Incoming calls during
the approved window can fail; uninterrupted call handling is not promised.

### Manual reconciliation after reopening

Record start/end timestamps in UTC and Central time. The named operator reviews
Nutshell leads created or assigned during that interval, with overlap on both
sides, and Twilio call/task/recording activity and delivery errors for the same
interval. Check all visible pages and unresolved work, not only current owners.
Compare known eligible leads with pending, delivered and cleared app state;
missing cards may already have been cleared. Notify the correct representative
or supervisor through the approved internal channel for leads needing attention.
Do not guess original ownership, reset Clear, manufacture events or blindly
replay Twilio actions. Record discrepancies, follow-up owners and outcomes in
the restricted cutover log; repeat the review at the next staffed opening.

Best-effort discovery and vendor retries may recover some events, but neither
they nor manual review prove completeness. Retention, visibility and quota
guarantees remain unresolved. The owner explicitly accepts this residual risk
for the after-hours window. Watch for failures outside that window; accepted
maintenance downtime does not excuse ongoing failures after reopening.

Local maintenance checks: `pnpm exec vitest run proxy.test.ts`. The regression
checks include callback rejection and refusal of former replay credentials.

## Rollback changes after the first Cloud SQL write

Before accepting new destination writes, a failed validation can return to the
unchanged Neon source: gate traffic, restore the known Neon deployment/config,
confirm identity and remove the source write fence. Record the interruption
window and perform the same manual Nutshell/Twilio reconciliation after rollback.
There is no buffered-event replay into either deployment.
Retain failed destination evidence; do not drop databases.

After new production writes reach Cloud SQL, **do not simply switch back to Neon**.
That would lose new data and resurrect old acknowledgment/inbox state. Gate
traffic again, record the further callback interruption, preserve both database states, and prefer a compatible
application rollback that still uses Cloud SQL. The old Neon-only deployment is
not such a rollback. A database rollback requires a rehearsed reverse reconciliation
of inserts, updates, deletes, sequences and journal compatibility before reopening.
Until that procedure is verified, remain in maintenance rather than accept split
writes. PITR is disaster recovery, not an automatic cross-platform merge.

## Release evidence and stop conditions

Stop on mismatched identity, schema/journal drift, unexplained destination data,
checksum differences, failed production token exchange,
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
source/target inventory and checksums, backup/restore evidence, write-fence
evidence, callback-risk acceptance and reconciliation records, smoke-test results
and the rollback boundary. None is replaced by a
RUNNABLE instance or passing local tests.

## Connection recovery and renewal checks

Cloud SQL initialization and PostgreSQL connection acquisition retry at most
once after 200–299 ms, and only for allowlisted transient transport errors or
provider HTTP failures. The acquisition timeout remains 10 seconds per attempt.
Permission, identity, certificate-validation, configuration, pool-saturation
timeouts without a transient code, and unclassified failures are not retried.
Provider SDKs retain their own existing retry/timeout policies. A static
`database_connection_retry` event identifies only `initialize` or `acquire`;
it contains no error messages, SQL, parameters, credentials or account details.

Application SQL is never replayed by this safeguard, including rate-limit writes,
login, transaction bodies and COMMIT. A failure after dispatch still reaches the
caller because its outcome may be uncertain. PostgreSQL's pool discards failed
clients individually; Google's connector retains its existing refresh behavior.
No query error resets the shared pool or interrupts unrelated checked-out clients.
This hardening does not establish the cause of the December 3 login incident.

Administrators can GET `/api/admin/database-health` using their existing session.
It returns a non-cacheable `connected` result, an opaque `probeId`, `startedAt`
and `checkedAt` timestamps. The measurement reads only `SELECT 1`; existing admin
authorization separately reads the current account and role, without logging them.
A separate lazy pool uses the same production connector factory and runtime
identity; concurrent probes share one measurement. Every probe connection is
discarded afterward so the next sample requires a new TLS/IAM handshake, while
retaining the connector across samples. There is no public endpoint, cron,
fault-injection switch or credential output.

For a live renewal check, collect successful samples initially, at 30 minutes,
after 65 minutes, and after another 10 idle minutes. Require the **same probeId
and startedAt** across all samples. Changed identity, missing samples or a recycled
Vercel process mean **inconclusive**, not successful long-lived renewal. An HTTP
503 means the probe failed; a 401/403 means authorization was not established.
Session lookup itself requires a healthy database, so a 401 is not an independent
database-health verdict. This observes the dedicated probe connector, not every
application instance. Never disrupt production token services to inject faults.

Disposable checks: `pnpm test:db:runtime` exercises acquisition recovery alongside
a healthy client, exactly-once rate-limit consumption and no replay after a
database-side effect. `pnpm exec vitest run db/index.test.ts
app/api/admin/database-health/route.test.ts` covers provider expiry/failure
simulation, retry limits and probe authorization/privacy. Simulations are not
evidence of the live Vercel → Google → Cloud SQL renewal path.
