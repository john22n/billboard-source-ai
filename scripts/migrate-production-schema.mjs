import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { z } from 'zod'
import { verifyProductionPromotion } from './verify-production-promotion.mjs'

const owner = 'amp-billboard-db-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
const reader = 'billboard-schema-reader@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
const runtime = 'vercel-billboard-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
const instance =
  'cs-poc-l0o7at4xalxqxcyxekiay2j:us-central1:billboard-source-db-prod'
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url))

async function assertProductionIdentity(client, expected) {
  const {
    rows: [identity],
  } = await client.query(
    'SELECT current_database() AS database,current_user AS username,session_user AS login',
  )
  assert(
    identity.database === 'billboard_prod' &&
      identity.username === expected &&
      identity.login === expected,
    'Wrong production database or migration identity',
  )
}

async function readVerifiedHistory(client, migrations) {
  const {
    rows: [journal],
  } = await client.query(
    "SELECT to_regclass('drizzle.__drizzle_migrations') AS journal",
  )
  assert(
    journal.journal,
    'Missing migration history; incremental rollout requires baseline 0014',
  )
  const applied = (
    await client.query(
      'SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id',
    )
  ).rows
  assert(
    applied.length >= 15 &&
      applied.every(
        (entry, index) =>
          entry.hash === migrations[index]?.hash &&
          Number(entry.created_at) === migrations[index]?.folderMillis,
      ),
    'Migration history does not match this checkout or lacks baseline 0014',
  )
  return applied
}

export async function productionMigrationPending(client) {
  await assertProductionIdentity(client, reader)
  const migrations = readMigrationFiles({ migrationsFolder })
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    await client.query("SET LOCAL statement_timeout='30s'")
    const applied = await readVerifiedHistory(client, migrations)
    return applied.length < migrations.length
  } finally {
    await client.query('ROLLBACK')
  }
}

async function applyPendingMigrations(client, pending) {
  for (const migration of pending) {
    for (const sql of migration.sql) await client.query(sql)
    await client.query(
      'INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ($1,$2)',
      [migration.hash, migration.folderMillis],
    )
  }
}

/** Dedicated, idle connection only. The CLI pins the Cloud SQL transport. */
export async function migrateProductionSchema(client) {
  await assertProductionIdentity(client, owner)
  const migrations = readMigrationFiles({ migrationsFolder })
  let committing = false
  await client.query('BEGIN')
  try {
    await client.query(
      "SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s'; SET LOCAL search_path=public",
    )
    // Same namespace as the cutover importer; released on commit or rollback.
    const {
      rows: [lock],
    } = await client.query(
      'SELECT pg_try_advisory_xact_lock(181818,25432) AS acquired',
    )
    assert(lock.acquired, 'Another production migration is running')
    const applied = await readVerifiedHistory(client, migrations)
    const {
      rows: [role],
    } = await client.query(
      `SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls
      AND has_database_privilege(oid,current_database(),'CONNECT') AND has_schema_privilege(oid,'public','USAGE')
      AND NOT has_schema_privilege(oid,'public','CREATE') AND NOT has_schema_privilege(oid,'drizzle','USAGE')
      AND NOT pg_has_role(oid,$2,'MEMBER') AS safe FROM pg_roles WHERE rolname=$1`,
      [runtime, owner],
    )
    assert(
      role?.safe,
      'Runtime identity must have CONNECT/USAGE without DDL, journal access or migration membership',
    )
    const vector = await client.query(
      "SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector' AND n.nspname='public'",
    )
    assert(
      vector.rowCount === 1,
      'Required vector extension is missing from public',
    )
    await applyPendingMigrations(client, migrations.slice(applied.length))
    await client.query(`
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO "${runtime}";
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO "${runtime}";
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO "${runtime}";
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO "${runtime}";
    `)
    // GRANT can emit only a warning for objects owned by another role.
    // Verify effective access before committing any schema or journal changes.
    const missingGrants = await client.query(
      `
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p(priv)
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
      AND has_table_privilege($1,c.oid,p.priv) IS NOT TRUE
      UNION ALL
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN unnest(ARRAY['USAGE','SELECT']) p(priv)
      WHERE n.nspname='public' AND c.relkind='S'
      AND has_sequence_privilege($1,c.oid,p.priv) IS NOT TRUE`,
      [runtime],
    )
    assert(
      missingGrants.rowCount === 0,
      'Runtime privileges are incomplete; refusing to commit',
    )
    committing = true
    await client.query('COMMIT')
    return {
      applied: migrations.length - applied.length,
      total: migrations.length,
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    if (committing)
      throw new Error(
        'Commit outcome unknown; inspect the live journal before retrying',
        { cause: error },
      )
    throw error
  }
}

function validateApproval(raw) {
  const reference = z.string().trim().min(1)
  const parsed = z
    .object({
      releaseCommit: z.string().regex(/^[0-9a-f]{40}$/),
      approvedBy: reference,
      backupReference: reference,
      restoreEvidence: reference,
      rollbackPlan: reference,
    })
    .strict()
    .safeParse(raw)
  assert(
    parsed.success,
    'Invalid approval: reviewed commit, approver, backup, restore evidence and rollback plan are required',
  )
  return parsed.data
}

function readCliApproval() {
  const args = process.argv.slice(2)
  assert(
    args.length === 3 && args[0] === '--apply' && args[1] === '--approval',
    'No changes made. Requires --apply --approval <reviewed-approval.json>',
  )
  return validateApproval(JSON.parse(readFileSync(args[2], 'utf8')))
}

async function approveRollout(githubRelease) {
  const approval = githubRelease
    ? await verifyProductionPromotion({ requireApproval: true })
    : readCliApproval()
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  const assertCheckout = () => {
    assert.equal(
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd,
        encoding: 'utf8',
      }).trim(),
      approval.releaseCommit,
      'Checkout differs from reviewed commit',
    )
    assert.equal(
      execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
        cwd,
        encoding: 'utf8',
      }).trim(),
      '',
      'Approval requires a clean reviewed checkout',
    )
  }
  assertCheckout()
  if (githubRelease) return
  assert(process.stdin.isTTY, 'Approval requires an attended terminal')
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  try {
    const answer = await terminal.question(
      `Apply pending schema migrations to ${instance}/billboard_prod at ${approval.releaseCommit}? Type APPLY billboard_prod: `,
    )
    assert.equal(
      answer,
      'APPLY billboard_prod',
      'No changes made: confirmation declined',
    )
  } finally {
    terminal.close()
  }
  assertCheckout()
}

async function productionAuth(githubRelease, user) {
  const { ExternalAccountClient } = await import('google-auth-library')
  const config = JSON.parse(
    readFileSync(
      githubRelease
        ? process.env.GOOGLE_APPLICATION_CREDENTIALS
        : join(homedir(), '.config/amp-gcp/external-account.json'),
      'utf8',
    ),
  )
  assert.equal(config.type, 'external_account')
  if (githubRelease) {
    const pool =
      user === reader ? 'github-billboard-reader' : 'github-billboard-prod'
    assert.equal(
      config.audience,
      `//iam.googleapis.com/projects/789243463553/locations/global/workloadIdentityPools/${pool}/providers/github-actions`,
    )
  } else {
    config.audience =
      '//iam.googleapis.com/projects/789243463553/locations/global/workloadIdentityPools/amp-billboard-prod/providers/amp-oidc'
  }
  config.service_account_impersonation_url = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${user}.gserviceaccount.com:generateAccessToken`
  config.scopes = [
    'https://www.googleapis.com/auth/sqlservice.admin',
    'https://www.googleapis.com/auth/sqlservice.login',
  ]
  return ExternalAccountClient.fromJSON(config)
}

export async function verifyProductionBackup(auth, now = Date.now()) {
  const [project, , name] = instance.split(':')
  const { data } = await auth
    .request({
      url: `https://sqladmin.googleapis.com/sql/v1beta4/projects/${project}/instances/${name}/backupRuns`,
      timeout: 15000,
    })
    .catch((cause) => {
      throw new Error(
        `Cannot verify production backups. Check cloudsql.backupRuns.list on ${name}.`,
        { cause },
      )
    })
  const backup = data.items?.find((run) => {
    const age = now - Date.parse(run.endTime)
    return (
      run.instance === name &&
      run.status === 'SUCCESSFUL' &&
      age >= 0 &&
      age <= 24 * 60 * 60 * 1000
    )
  })
  assert(backup, `No successful backup for ${name} in the last 24 hours`)
  return backup
}

async function main() {
  const args = process.argv.slice(2)
  if (isDeepStrictEqual(args, ['--check-journal'])) {
    const { releaseCommit } = await verifyProductionPromotion()
    assert.equal(
      execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      releaseCommit,
    )
    const pending = await withProductionClient(
      await productionAuth(true, reader),
      reader,
      productionMigrationPending,
    )
    appendFileSync(process.env.GITHUB_OUTPUT, `pending=${pending}\n`)
    return
  }
  const verifyOnly = isDeepStrictEqual(args, [
    '--github-release',
    '--verify-only',
  ])
  const githubRelease = [
    ['--github-release'],
    ['--github-release', '--verify-only'],
  ].some((mode) => isDeepStrictEqual(args, mode))
  await approveRollout(githubRelease)
  if (verifyOnly) return
  const auth = await productionAuth(githubRelease, owner)
  if (githubRelease) {
    const { id, endTime } = await verifyProductionBackup(auth)
    console.log(`Verified production backup ${id} completed at ${endTime}`)
  }
  const result = await withProductionClient(
    auth,
    owner,
    migrateProductionSchema,
  )
  console.log(JSON.stringify({ outcome: 'committed', ...result }))
}

async function withProductionClient(auth, user, operation) {
  const { Connector, AuthTypes, IpAddressTypes } =
    await import('@google-cloud/cloud-sql-connector')
  const { Client } = await import('pg')
  const connector = new Connector({ auth })
  let ready = false
  let client
  try {
    const transport = await connector.getOptions({
      instanceConnectionName: instance,
      ipType: IpAddressTypes.PUBLIC,
      authType: AuthTypes.IAM,
    })
    ready = true
    client = new Client({
      ...transport,
      database: 'billboard_prod',
      user,
      ssl: false,
      connectionTimeoutMillis: 15000,
      application_name: 'billboard-production-schema-migration',
    })
    await client.connect()
    return await operation(client)
  } finally {
    try {
      if (client) await client.end()
    } finally {
      if (ready) connector.close()
    }
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
