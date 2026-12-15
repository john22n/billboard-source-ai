import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { Client } from 'pg'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'

const enabled = process.env.BILLBOARD_PRODUCTION_MIGRATION_TEST === '1'
const entry = './migrate-production-schema.mjs'
const owner = 'amp-billboard-db-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
const runtime = 'vercel-billboard-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
const migrations = readMigrationFiles({ migrationsFolder: 'drizzle' })
let directory: string
let started = false
let admin: Client
let client: Client

beforeAll(async () => {
  if (!enabled) return
  mkdirSync(resolve('.amp/in/orb-backup'), { recursive: true })
  directory = mkdtempSync(resolve('.amp/in/orb-backup/schema-rollout-'))
  execFileSync(
    'initdb',
    ['-D', directory, '-U', 'postgres', '-A', 'trust', '--no-locale'],
    { stdio: 'pipe' },
  )
  execFileSync(
    'pg_ctl',
    [
      '-D',
      directory,
      '-l',
      join(directory, 'server.log'),
      '-o',
      "-h 127.0.0.1 -p 54342 -k ''",
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  admin = new Client({
    host: '127.0.0.1',
    port: 54342,
    database: 'postgres',
    user: 'postgres',
  })
  await admin.connect()
  await admin.query(
    `CREATE ROLE "${owner}" LOGIN; CREATE ROLE "${runtime}" LOGIN`,
  )
  await admin.query('CREATE DATABASE billboard_prod')
  await admin.end()
  admin = new Client({
    host: '127.0.0.1',
    port: 54342,
    database: 'billboard_prod',
    user: 'postgres',
  })
  await admin.connect()
  await admin.query(
    `CREATE EXTENSION vector; GRANT CREATE ON DATABASE billboard_prod TO "${owner}"; GRANT USAGE,CREATE ON SCHEMA public TO "${owner}"`,
  )
  client = new Client({
    host: '127.0.0.1',
    port: 54342,
    database: 'billboard_prod',
    user: owner,
  })
  await client.connect()
}, 30000)

beforeEach(async () => {
  if (!enabled) return
  await admin.query(`DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE;
    CREATE SCHEMA public; CREATE EXTENSION vector;
    GRANT USAGE,CREATE ON SCHEMA public TO "${owner}";
    GRANT USAGE ON SCHEMA public TO "${runtime}"`)
  await client.query(
    'CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)',
  )
  for (const m of migrations.slice(0, 15)) {
    for (const sql of m.sql) await client.query(sql)
    await client.query(
      'INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ($1,$2)',
      [m.hash, m.folderMillis],
    )
  }
  await client.query(
    `INSERT INTO "User"(id,email) VALUES ('sentinel','sentinel@example.test'); INSERT INTO nutshell_leads(nutshell_lead_id,created_by_user_id,value) VALUES (479,'sentinel',1234.57)`,
  )
}, 30000)

afterAll(async () => {
  await Promise.allSettled([client?.end(), admin?.end()])
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
      stdio: 'pipe',
    })
})

test.skipIf(!enabled)(
  'only an exact live journal match skips approval',
  async () => {
    const { productionMigrationPending, migrateProductionSchema } =
      await import(entry)
    const user = 'billboard-schema-reader@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
    await admin.query(`CREATE ROLE "${user}" LOGIN;
    GRANT USAGE ON SCHEMA drizzle TO "${user}";
    GRANT SELECT (id,hash,created_at) ON drizzle.__drizzle_migrations TO "${user}"`)
    const reader = new Client({
      host: '127.0.0.1',
      port: 54342,
      database: 'billboard_prod',
      user,
    })
    await reader.connect()
    try {
      await expect(productionMigrationPending(client)).rejects.toThrow(
        /identity/,
      )
      expect(await productionMigrationPending(reader)).toBe(true)
      await migrateProductionSchema(client)
      expect(await productionMigrationPending(reader)).toBe(false)
      await client.query(
        `UPDATE drizzle.__drizzle_migrations SET hash='wrong' WHERE id=1`,
      )
      await expect(productionMigrationPending(reader)).rejects.toThrow(
        /history/,
      )
      await client.query(
        `REVOKE SELECT (hash) ON drizzle.__drizzle_migrations FROM "${user}"`,
      )
      await expect(productionMigrationPending(reader)).rejects.toThrow(
        /permission denied/,
      )
    } finally {
      await reader.end()
    }
  },
  30000,
)

test.skipIf(!enabled)(
  'upgrades verified leads from 0026 without inventing intake or resetting capture',
  async () => {
    for (const migration of migrations.slice(15, 27)) {
      for (const sql of migration.sql) await client.query(sql)
      await client.query(
        'INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ($1,$2)',
        [migration.hash, migration.folderMillis],
      )
    }
    const checkpoint = {
      state: 'captured',
      attempts: 2,
      nextAttemptAt: '2026-12-01T12:00:00Z',
    }
    await client.query(
      'UPDATE nutshell_leads SET platform_created_at=now(), transcript_capture=$1',
      [checkpoint],
    )
    const { migrateProductionSchema } = await import(entry)
    await migrateProductionSchema(client)
    const leads = await client.query(
      `SELECT intake, transcript_capture, (SELECT count(*)::int FROM lead_market_inquiries) AS inquiries FROM nutshell_leads WHERE platform_created_at IS NOT NULL`,
    )
    expect(leads.rows).toEqual([
      { intake: null, transcript_capture: checkpoint, inquiries: 0 },
    ])
  },
)

test.skipIf(!enabled)(
  'upgrades a populated 0014 database, preserves leads, grants runtime access and safely reruns',
  async () => {
    const { migrateProductionSchema } = await import(entry)
    await migrateProductionSchema(client)
    expect(
      (
        await client.query(
          'SELECT nutshell_lead_id,value,platform_created_at,transcript_capture,email_capture,email_capture_request_id FROM nutshell_leads',
        )
      ).rows,
    ).toEqual([
      {
        nutshell_lead_id: 479,
        value: '1234.57',
        platform_created_at: null,
        transcript_capture: null,
        email_capture: null,
        email_capture_request_id: null,
      },
    ])
    expect(
      (
        await client.query(
          'SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations',
        )
      ).rows,
    ).toEqual([{ count: migrations.length }])
    expect(
      (
        await client.query(
          "SELECT has_table_privilege($1,'lead_note_versions','INSERT') AS insert,has_table_privilege($1,'lead_note_versions','SELECT') AS select,has_schema_privilege($1,'drizzle','USAGE') AS journal,has_schema_privilege($1,'public','CREATE') AS ddl",
          [runtime],
        )
      ).rows,
    ).toEqual([{ insert: true, select: true, journal: false, ddl: false }])
    const before = (
      await client.query(
        'SELECT * FROM drizzle.__drizzle_migrations ORDER BY id',
      )
    ).rows
    await migrateProductionSchema(client)
    expect(
      (
        await client.query(
          'SELECT * FROM drizzle.__drizzle_migrations ORDER BY id',
        )
      ).rows,
    ).toEqual(before)
  },
)

test.skipIf(!enabled).each([
  ['hash', "UPDATE drizzle.__drizzle_migrations SET hash='changed' WHERE id=3"],
  [
    'timestamp',
    'UPDATE drizzle.__drizzle_migrations SET created_at=0 WHERE id=4',
  ],
  ['missing entry', 'DELETE FROM drizzle.__drizzle_migrations WHERE id=5'],
  [
    'future entry',
    "INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ('future',9999999999999)",
  ],
])('rejects %s without applying schema changes', async (_, sql) => {
  const { migrateProductionSchema } = await import(entry)
  await client.query(sql)
  const before = (
    await client.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')
  ).rows
  await expect(migrateProductionSchema(client)).rejects.toThrow('history')
  expect(
    (
      await client.query(
        'SELECT * FROM drizzle.__drizzle_migrations ORDER BY id',
      )
    ).rows,
  ).toEqual(before)
  expect(
    (
      await client.query(
        "SELECT to_regclass('public.lead_tracking_state') AS relation",
      )
    ).rows,
  ).toEqual([{ relation: null }])
})

test.skipIf(!enabled).each([
  ['postgres', owner, false],
  ['billboard_prod', 'postgres', false],
  ['billboard_prod', 'postgres', true],
])(
  'rejects wrong database/login: %s / %s / set-role %s',
  async (database, user, setRole) => {
    const { migrateProductionSchema } = await import(entry)
    const wrong = new Client({ host: '127.0.0.1', port: 54342, database, user })
    await wrong.connect()
    try {
      if (setRole) await wrong.query(`SET ROLE "${owner}"`)
      await expect(migrateProductionSchema(wrong)).rejects.toThrow('identity')
    } finally {
      await wrong.end()
    }
  },
)

test.skipIf(!enabled)('rejects an elevated runtime role', async () => {
  const { migrateProductionSchema } = await import(entry)
  await admin.query(`GRANT "${owner}" TO "${runtime}"`)
  try {
    await expect(migrateProductionSchema(client)).rejects.toThrow('Runtime')
  } finally {
    await admin.query(`REVOKE "${owner}" FROM "${runtime}"`)
  }
})

test.skipIf(!enabled)(
  'shares the cutover lock and releases it after failure',
  async () => {
    const { migrateProductionSchema } = await import(entry)
    await admin.query('SELECT pg_advisory_lock(181818,25432)')
    try {
      await expect(migrateProductionSchema(client)).rejects.toThrow(
        'Another production',
      )
    } finally {
      await admin.query('SELECT pg_advisory_unlock(181818,25432)')
    }
    await expect(migrateProductionSchema(client)).resolves.toMatchObject({
      applied: migrations.length - 15,
    })
  },
)

test.skipIf(!enabled)(
  'rolls back earlier migrations and journal writes on SQL failure, then safely retries',
  async () => {
    const { migrateProductionSchema } = await import(entry)
    await client.query('CREATE TABLE lead_documents (sentinel text)')
    await expect(migrateProductionSchema(client)).rejects.toThrow(
      'already exists',
    )
    expect(
      (
        await client.query(
          'SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations',
        )
      ).rows,
    ).toEqual([{ count: 15 }])
    expect(
      (
        await client.query(
          "SELECT to_regclass('public.lead_tracking_state') AS relation",
        )
      ).rows,
    ).toEqual([{ relation: null }])
    expect(
      (
        await client.query(
          'SELECT value FROM nutshell_leads WHERE nutshell_lead_id=479',
        )
      ).rows,
    ).toEqual([{ value: '1234.57' }])
    await client.query('DROP TABLE lead_documents')
    await expect(migrateProductionSchema(client)).resolves.toMatchObject({
      applied: migrations.length - 15,
    })
  },
)

test.skipIf(!enabled)(
  'refuses missing migration history without bootstrapping production',
  async () => {
    const { migrateProductionSchema } = await import(entry)
    await client.query('DROP SCHEMA drizzle CASCADE')
    await expect(migrateProductionSchema(client)).rejects.toThrow('history')
    expect(
      (await client.query("SELECT to_regnamespace('drizzle') AS journal")).rows,
    ).toEqual([{ journal: null }])
  },
)

test.skipIf(!enabled)(
  'rolls back when runtime grants cannot be completed',
  async () => {
    const { migrateProductionSchema } = await import(entry)
    await admin.query(
      `CREATE TABLE foreign_owned (id integer); GRANT SELECT ON foreign_owned TO "${owner}"`,
    )
    await expect(migrateProductionSchema(client)).rejects.toThrow(
      /privileges|permission/,
    )
    expect(
      (
        await client.query(
          'SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations',
        )
      ).rows,
    ).toEqual([{ count: 15 }])
    expect(
      (await client.query("SELECT to_regclass('lead_note_versions') AS notes"))
        .rows,
    ).toEqual([{ notes: null }])
  },
)

test.each([
  [],
  ['--apply'],
  ['--rehearse'],
  ['--apply', '--approval', '/nonexistent/approval.json'],
])(
  'CLI refuses incomplete approval before opening connections (%j)',
  (...args) => {
    const result = spawnSync(
      process.execPath,
      ['scripts/migrate-production-schema.mjs', ...args],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          DATABASE_URL: 'postgres://wrong:wrong@127.0.0.1:1/wrong',
          CLOUD_SQL_INSTANCE_CONNECTION_NAME: 'wrong',
          GOOGLE_APPLICATION_CREDENTIALS: '/nonexistent/credentials',
        },
      },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/No changes made|approval.json/)
    expect(result.stderr).not.toMatch(/ECONNREFUSED|credentials|Google/)
  },
)

test('CI refuses a preview ref even with production release inputs', () => {
  const result = spawnSync(
    process.execPath,
    ['scripts/migrate-production-schema.mjs', '--github-release'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REPOSITORY: 'john22n/billboard-source-ai',
        GITHUB_REF: 'refs/heads/preview',
        GOOGLE_APPLICATION_CREDENTIALS: '/nonexistent/credentials',
      },
    },
  )
  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain(
    'trusted enabled production promotion workflow',
  )
})

test('CLI requires complete approval evidence and the exact reviewed commit', () => {
  mkdirSync(resolve('.amp/in/orb-backup'), { recursive: true })
  const dir = mkdtempSync(resolve('.amp/in/orb-backup/schema-approval-'))
  const path = join(dir, 'approval.json')
  for (const approval of [
    {},
    {
      releaseCommit: '0'.repeat(40),
      approvedBy: 'local test',
      backupReference: 'fixture-backup',
      restoreEvidence: 'fixture-restore',
      rollbackPlan: 'fixture-plan',
    },
    {
      releaseCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      approvedBy: 'local test',
      backupReference: 'fixture-backup',
      restoreEvidence: 'fixture-restore',
      rollbackPlan: 'fixture-plan',
    },
  ]) {
    writeFileSync(path, JSON.stringify(approval))
    const result = spawnSync(
      process.execPath,
      ['scripts/migrate-production-schema.mjs', '--apply', '--approval', path],
      { encoding: 'utf8' },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/approval|reviewed commit/i)
  }
})
