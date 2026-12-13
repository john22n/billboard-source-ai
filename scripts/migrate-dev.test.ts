import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from 'pg'
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterAll, beforeAll, expect, test } from 'vitest'
import * as schema from '../db/schema'
import { migrateDev as runMigrations } from './migrate-dev'

// Opt in because this suite starts disposable PostgreSQL 18 with pgvector.
const enabled = process.env.BILLBOARD_MIGRATION_TEST === '1'
const owner = 'amp-billboard-db@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
let directory: string
let admin: Client
let migrationClient: Client
let expectedSchema: unknown[]
let started = false

const catalog = `
  SELECT c.relname AS name,
    (SELECT jsonb_agg(jsonb_build_object('name', a.attname,
      'type', format_type(a.atttypid, a.atttypmod), 'notNull', a.attnotnull,
      'default', pg_get_expr(d.adbin, d.adrelid)) ORDER BY a.attname)
     FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
     WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
    (SELECT jsonb_agg(pg_get_constraintdef(oid) ORDER BY pg_get_constraintdef(oid))
     FROM pg_constraint WHERE conrelid=c.oid) AS constraints,
    (SELECT jsonb_agg(pg_get_indexdef(indexrelid) ORDER BY indexrelid::regclass::text)
     FROM pg_index WHERE indrelid=c.oid) AS indexes
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relkind='r' ORDER BY c.relname`

beforeAll(async () => {
  if (!enabled) return
  directory = mkdtempSync(join(tmpdir(), 'billboard-migrations-'))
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
      join(directory, 'postgres.log'),
      '-o',
      `-h '' -k ${directory}`,
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  admin = new Client({
    host: directory,
    user: 'postgres',
    database: 'postgres',
  })
  await admin.connect()
  const serverVersion = Number(
    (await admin.query('SHOW server_version_num')).rows[0].server_version_num,
  )
  expect(Math.floor(serverVersion / 10000)).toBe(18)
  await admin.query(
    `CREATE ROLE "${owner}" LOGIN; CREATE ROLE billboard_app_dev LOGIN`,
  )
  await admin.query('CREATE DATABASE billboard_dev')
  await admin.query('CREATE DATABASE expected_schema')
  const expected = new Client({
    host: directory,
    user: 'postgres',
    database: 'expected_schema',
  })
  await expected.connect()
  try {
    await expected.query("CREATE EXTENSION vector VERSION '0.8.5'")
    // Independent source of truth: current application schema, not migration SQL.
    for (const sql of await generateMigration(
      generateDrizzleJson({}),
      generateDrizzleJson(schema),
    )) {
      await expected.query(sql)
    }
    expectedSchema = (await expected.query(catalog)).rows
  } finally {
    await expected.end()
  }
  await admin.end()
  admin = new Client({
    host: directory,
    user: 'postgres',
    database: 'billboard_dev',
  })
  await admin.connect()
  await admin.query(
    `CREATE EXTENSION vector VERSION '0.8.5'; GRANT CONNECT, CREATE ON DATABASE billboard_dev TO "${owner}"; GRANT USAGE, CREATE ON SCHEMA public TO "${owner}"`,
  )
  expect(
    (
      await admin.query(
        "SELECT extversion FROM pg_extension WHERE extname='vector'",
      )
    ).rows,
  ).toEqual([{ extversion: '0.8.5' }])
  migrationClient = new Client({
    host: directory,
    user: owner,
    database: 'billboard_dev',
  })
  await migrationClient.connect()
}, 30000)

afterAll(async () => {
  const errors: unknown[] = []
  const connections = await Promise.allSettled([
    migrationClient?.end(),
    admin?.end(),
  ])
  for (const result of connections) {
    if (result.status === 'rejected') errors.push(result.reason)
  }
  try {
    if (started) {
      execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
        stdio: 'pipe',
      })
      started = false
    }
  } catch (error) {
    errors.push(error)
  }
  // Do not delete a possibly running server's data if pg_ctl failed to stop it.
  if (directory && !started) rmSync(directory, { recursive: true, force: true })
  if (errors.length)
    throw new AggregateError(errors, `PostgreSQL teardown failed: ${directory}`)
})

async function readRerunState() {
  return {
    schema: (await migrationClient.query(catalog)).rows,
    users: (await migrationClient.query('SELECT * FROM "User" ORDER BY id'))
      .rows,
    settings: (
      await migrationClient.query(
        'SELECT * FROM art_wizard_settings ORDER BY id',
      )
    ).rows,
    permissions: (
      await migrationClient.query(`SELECT c.relname,
      CASE WHEN c.relkind='S' THEN
        ARRAY[has_sequence_privilege('billboard_app_dev',c.oid,'USAGE'),has_sequence_privilege('billboard_app_dev',c.oid,'SELECT')]
      ELSE ARRAY[has_table_privilege('billboard_app_dev',c.oid,'SELECT'),has_table_privilege('billboard_app_dev',c.oid,'INSERT'),
        has_table_privilege('billboard_app_dev',c.oid,'UPDATE'),has_table_privilege('billboard_app_dev',c.oid,'DELETE')]
      END AS privileges, c.relowner::regrole::text AS owner
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','S') ORDER BY c.relname`)
    ).rows,
    defaults: (
      await migrationClient.query(
        'SELECT defaclrole::regrole::text,defaclnamespace::regnamespace::text,defaclobjtype,defaclacl::text FROM pg_default_acl ORDER BY defaclobjtype',
      )
    ).rows,
    schemaPermissions: (
      await migrationClient.query(
        "SELECT has_schema_privilege('billboard_app_dev','public','USAGE') AS usage,has_schema_privilege('billboard_app_dev','public','CREATE') AS create",
      )
    ).rows,
  }
}

test.skipIf(!enabled).each([
  { database: 'postgres', user: owner },
  { database: 'billboard_dev', user: 'postgres' },
])(
  'rejects target $database / $user before creating migration state',
  async ({ database, user }) => {
    const client = new Client({ host: directory, database, user })
    await client.connect()
    try {
      await expect(runMigrations(client)).rejects.toThrow(
        'Expected billboard_dev and its IAM migration identity',
      )
      expect(
        (await client.query("SELECT to_regnamespace('drizzle') AS journal"))
          .rows[0].journal,
      ).toBeNull()
    } finally {
      await client.end()
    }
  },
)

test.skipIf(!enabled)(
  'rejects a missing vector extension and untracked tables before writing',
  async () => {
    await admin.query('DROP EXTENSION vector')
    try {
      await expect(runMigrations(migrationClient)).rejects.toThrow(
        'Install vector in public',
      )
      expect(
        (
          await migrationClient.query(
            "SELECT to_regnamespace('drizzle') AS journal",
          )
        ).rows[0].journal,
      ).toBeNull()
    } finally {
      await admin.query("CREATE EXTENSION vector VERSION '0.8.5'")
    }
    await migrationClient.query('CREATE TABLE untracked (id integer)')
    try {
      await expect(runMigrations(migrationClient)).rejects.toThrow(
        'Untracked database objects',
      )
      expect(
        (
          await migrationClient.query(
            "SELECT to_regnamespace('drizzle') AS journal",
          )
        ).rows[0].journal,
      ).toBeNull()
    } finally {
      await migrationClient.query('DROP TABLE untracked')
    }
  },
)

test.skipIf(!enabled)(
  'the complete migration history produces the application schema and can be rerun',
  async () => {
    await runMigrations(migrationClient)
    expect((await migrationClient.query(catalog)).rows).toEqual(expectedSchema)
    await migrationClient.query(`INSERT INTO "User" (id,email,calls_accepted) VALUES ('rerun-test','rerun@example.invalid',13);
      INSERT INTO art_wizard_settings (id,system_prompt,image_prompts) VALUES (1,'Preserve this setting','{"poster":"Keep this prompt"}')`)
    const stateBeforeRerun = await readRerunState()
    const before = await migrationClient.query(
      'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id',
    )
    await runMigrations(migrationClient)
    expect(await readRerunState()).toEqual(stateBeforeRerun)
    expect(
      (
        await migrationClient.query(
          'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id',
        )
      ).rows,
    ).toEqual(before.rows)
    await migrationClient.query(
      `DELETE FROM "User" WHERE id='rerun-test'; DELETE FROM art_wizard_settings WHERE id=1`,
    )
  },
  30000,
)

test.skipIf(!enabled)(
  'app can use existing and future objects but cannot perform DDL or edit migration history',
  async () => {
    await runMigrations(migrationClient)
    const app = new Client({
      host: directory,
      user: 'billboard_app_dev',
      database: 'billboard_dev',
    })
    await app.connect()
    try {
      await app.query(
        `INSERT INTO "User" (id,email) VALUES ('permissions-test','test@example.invalid')`,
      )
      const inserted = await app.query(
        `INSERT INTO openai_logs (user_id,model,prompt_tokens,completion_tokens,total_tokens,cost) VALUES ('permissions-test','test',2,3,5,0) RETURNING id`,
      )
      expect(inserted.rows[0].id).toBe(1)
      await app.query(
        `UPDATE "User" SET calls_accepted=7 WHERE id='permissions-test'`,
      )
      expect(
        (
          await app.query(
            `SELECT calls_accepted FROM "User" WHERE id='permissions-test'`,
          )
        ).rows[0].calls_accepted,
      ).toBe(7)
      await expect(
        app.query('ALTER TABLE "User" ADD COLUMN forbidden integer'),
      ).rejects.toMatchObject({ code: '42501' })
      await expect(
        app.query('CREATE TABLE forbidden (id integer)'),
      ).rejects.toMatchObject({ code: '42501' })
      await expect(
        app.query('DELETE FROM drizzle.__drizzle_migrations'),
      ).rejects.toMatchObject({ code: '42501' })
      await migrationClient.query(
        'CREATE TABLE public.future_permissions (id serial PRIMARY KEY, value text)',
      )
      await migrationClient.query(
        'ALTER TABLE public.future_permissions ADD COLUMN migrated boolean DEFAULT true',
      )
      expect(
        (
          await app.query(
            "INSERT INTO future_permissions (value) VALUES ('future') RETURNING id,migrated",
          )
        ).rows,
      ).toEqual([{ id: 1, migrated: true }])
      await app.query(`DELETE FROM "User" WHERE id='permissions-test'`)
      expect(
        (await app.query('SELECT count(*)::int AS count FROM openai_logs'))
          .rows[0].count,
      ).toBe(0)
      const journal = (
        await migrationClient.query(
          'SELECT * FROM drizzle.__drizzle_migrations ORDER BY id',
        )
      ).rows
      await runMigrations(migrationClient)
      expect(
        (
          await migrationClient.query(
            'SELECT * FROM drizzle.__drizzle_migrations ORDER BY id',
          )
        ).rows,
      ).toEqual(journal)
    } finally {
      await app.end()
      await migrationClient.query(
        'DROP TABLE IF EXISTS public.future_permissions',
      )
    }
  },
)

test.skipIf(!enabled)(
  'preserves imported summaries and notification data without inventing leads',
  async () => {
    await migrationClient.query(`
      INSERT INTO "User" (id,email) VALUES ('import-test','import@example.invalid');
      INSERT INTO nutshell_lead_summary_snapshot
        (id,total_leads,won_count,open_count,lost_count,total_won_value)
        VALUES (1,17,3,9,5,12345.67);
      INSERT INTO lead_notifications
        (id,recipient_id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at)
        VALUES ('notice','import-test','assignee','test@example.invalid','event','Example','https://example.invalid',now());
      INSERT INTO nutshell_webhook_inbox (event_id,lead_id) VALUES ('event','lead');
      INSERT INTO art_wizard_settings (id,system_prompt,image_settings) VALUES (1,'Preserve','{"quality":"high"}');
    `)
    await runMigrations(migrationClient)
    expect(
      (
        await migrationClient.query(
          'SELECT count(*)::int AS count FROM nutshell_leads',
        )
      ).rows,
    ).toEqual([{ count: 0 }])
    expect(
      (
        await migrationClient.query(
          'SELECT total_leads,total_won_value FROM nutshell_lead_summary_snapshot',
        )
      ).rows,
    ).toEqual([{ total_leads: 17, total_won_value: '12345.67' }])
    expect(
      (await migrationClient.query('SELECT id FROM lead_notifications')).rows,
    ).toEqual([{ id: 'notice' }])
    expect(
      (
        await migrationClient.query(
          'SELECT event_id,lead_id FROM nutshell_webhook_inbox',
        )
      ).rows,
    ).toEqual([{ event_id: 'event', lead_id: 'lead' }])
    expect(
      (
        await migrationClient.query(
          'SELECT image_settings FROM art_wizard_settings',
        )
      ).rows,
    ).toEqual([{ image_settings: { quality: 'high' } }])
  },
)

const outcomeSnapshot = {
  rev: 'opaque-r1',
  description: null,
  stageId: 19,
  stageName: 'Complete',
  pipelineId: 7,
  pipelineName: 'Sales',
  status: 'pending',
  isComplete: true,
  completePipelineId: 7,
  completeStageId: 19,
  assigneeId: 'Teams:24',
  assigneeEmail: null,
  value: '125.50',
  currency: 'USD',
  sourceIds: [35, 115],
  createdAt: null,
  closedAt: null,
}

test.skipIf(!enabled)(
  'enforces outcome snapshot shape and Complete independently of sales status',
  async () => {
    await runMigrations(migrationClient)
    await migrationClient.query(
      `INSERT INTO lead_tracking_state (lead_id,version,snapshot,synced_at) VALUES (701,'v1',$1,now())`,
      [JSON.stringify(outcomeSnapshot)],
    )
    try {
      const invalid = [
        null,
        [],
        {},
        { ...outcomeSnapshot, status: 'complete' },
        { ...outcomeSnapshot, status: null },
        { ...outcomeSnapshot, status: undefined },
        { ...outcomeSnapshot, isComplete: 'true' },
        { ...outcomeSnapshot, isComplete: false },
        { ...outcomeSnapshot, pipelineId: 8 },
        { ...outcomeSnapshot, stageId: null },
        { ...outcomeSnapshot, completeStageId: 0 },
        { ...outcomeSnapshot, assigneeId: 'local-user' },
        { ...outcomeSnapshot, sourceIds: [35, '115'] },
        { ...outcomeSnapshot, sourceIds: [0] },
        { ...outcomeSnapshot, sourceIds: [1.5] },
        { ...outcomeSnapshot, sourceIds: [[35]] },
        { ...outcomeSnapshot, sourceIds: [null] },
        { ...outcomeSnapshot, value: 125.5 },
        { ...outcomeSnapshot, createdAt: 123 },
      ]
      for (const snapshot of invalid) {
        await expect(
          migrationClient.query(
            'UPDATE lead_tracking_state SET snapshot=$1 WHERE lead_id=701',
            [JSON.stringify(snapshot)],
          ),
          JSON.stringify(snapshot),
        ).rejects.toMatchObject({ code: '23514' })
      }
      for (const snapshot of [
        { ...outcomeSnapshot, value: '1e+21', assigneeId: 'Users:3' },
        { ...outcomeSnapshot, status: 'won', stageId: 20, isComplete: false },
        {
          ...outcomeSnapshot,
          status: 'open',
          stageId: null,
          pipelineId: null,
          isComplete: false,
          assigneeId: null,
          value: null,
          currency: null,
          sourceIds: [],
        },
      ]) {
        await migrationClient.query(
          'UPDATE lead_tracking_state SET snapshot=$1 WHERE lead_id=701',
          [JSON.stringify(snapshot)],
        )
        expect(
          (
            await migrationClient.query(
              'SELECT snapshot FROM lead_tracking_state WHERE lead_id=701',
            )
          ).rows[0].snapshot,
        ).toEqual(snapshot)
      }
    } finally {
      await migrationClient.query(
        'DELETE FROM lead_tracking_state WHERE lead_id=701',
      )
    }
  },
)

test.skipIf(!enabled)(
  'enforces one baseline and validates both historical snapshots',
  async () => {
    await runMigrations(migrationClient)
    const snapshot = JSON.stringify(outcomeSnapshot)
    await migrationClient.query(
      `INSERT INTO lead_tracking_state (lead_id,version,snapshot,synced_at) VALUES (702,'v1',$1,now())`,
      [snapshot],
    )
    const insert = (
      kind: string,
      previous: string | null,
      current = snapshot,
    ) =>
      migrationClient.query(
        `INSERT INTO lead_tracking_history (lead_id,kind,previous,current,observed_at) VALUES (702,$1,$2,$3,now())`,
        [kind, previous, current],
      )
    try {
      await expect(insert('baseline', snapshot)).rejects.toMatchObject({
        code: '23514',
      })
      await expect(insert('stage', null)).rejects.toMatchObject({
        code: '23514',
      })
      await expect(insert('status', null)).rejects.toMatchObject({
        code: '23514',
      })
      await expect(insert('stage', '{}')).rejects.toMatchObject({
        code: '23514',
      })
      await expect(insert('stage', 'null')).rejects.toMatchObject({
        code: '23514',
      })
      await expect(insert('baseline', null, '{}')).rejects.toMatchObject({
        code: '23514',
      })
      await insert('baseline', null)
      await expect(insert('baseline', null)).rejects.toMatchObject({
        code: '23505',
      })
      const changed = JSON.stringify({
        ...outcomeSnapshot,
        status: 'won',
        stageId: 20,
        isComplete: false,
      })
      await insert('stage', snapshot, changed)
      await insert('status', snapshot, changed)
      await expect(insert('value', null)).rejects.toMatchObject({
        code: '23514',
      })
      await expect(insert('revenue', snapshot)).rejects.toMatchObject({
        code: '23514',
      })
      await insert(
        'value',
        changed,
        JSON.stringify({
          ...JSON.parse(changed),
          value: '100.25',
          currency: 'USD',
        }),
      )
      expect(
        (
          await migrationClient.query(
            'SELECT kind FROM lead_tracking_history WHERE lead_id=702 ORDER BY id',
          )
        ).rows,
      ).toEqual([
        { kind: 'baseline' },
        { kind: 'stage' },
        { kind: 'status' },
        { kind: 'value' },
      ])
    } finally {
      await migrationClient.query(
        'DELETE FROM lead_tracking_history WHERE lead_id=702; DELETE FROM lead_tracking_state WHERE lead_id=702',
      )
    }
  },
)

test.skipIf(!enabled)(
  'enforces capture run lifecycle and retry checkpoint essentials',
  async () => {
    await runMigrations(migrationClient)
    const record = (
      await migrationClient.query(
        `INSERT INTO lead_records (nutshell_lead_id,account_id) VALUES (703,'synthetic') RETURNING id`,
      )
    ).rows[0].id
    const run = (
      await migrationClient.query(
        `INSERT INTO lead_capture_runs (lead_id,scope,started_at) VALUES ($1,'[]','2026-12-01T10:00:00Z') RETURNING id`,
        [record],
      )
    ).rows[0].id
    await migrationClient.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id) VALUES (703)',
    )
    try {
      for (const [state, pages, endedAt] of [
        ['running', -1, null],
        ['completed', 0, null],
        ['partial', 1, null],
        ['failed', 0, null],
        ['running', 0, '2026-12-01T10:01:00Z'],
        ['completed', 1, '2026-12-01T09:59:59Z'],
      ]) {
        await expect(
          migrationClient.query(
            'UPDATE lead_capture_runs SET state=$1,pages_retrieved=$2,ended_at=$3 WHERE id=$4',
            [state, pages, endedAt, run],
          ),
        ).rejects.toMatchObject({ code: '23514' })
      }
      for (const state of ['completed', 'partial', 'failed']) {
        await migrationClient.query(
          `UPDATE lead_capture_runs SET state=$1,ended_at=started_at WHERE id=$2`,
          [state, run],
        )
      }
      for (const column of ['transcript_capture', 'email_capture']) {
        const state = column === 'transcript_capture' ? 'pending' : 'idle'
        const valid = {
          state,
          attempts: 0,
          nextAttemptAt: '2026-12-01T10:01:00Z',
        }
        for (const invalid of [
          null,
          {},
          [],
          { ...valid, state: 'completed' },
          { ...valid, attempts: -1 },
          { ...valid, attempts: 1.5 },
          { ...valid, attempts: '0' },
          { ...valid, attempts: undefined },
          { ...valid, nextAttemptAt: null },
          { ...valid, nextAttemptAt: 'not-a-date' },
        ]) {
          await expect(
            migrationClient.query(
              `UPDATE nutshell_leads SET ${column}=$1 WHERE nutshell_lead_id=703`,
              [JSON.stringify(invalid)],
            ),
          ).rejects.toMatchObject({ code: '23514' })
        }
        for (const checkpoint of [
          valid,
          { ...valid, state: 'running', attempts: 1 },
          {
            ...valid,
            state: column === 'transcript_capture' ? 'captured' : 'partial',
          },
        ]) {
          await migrationClient.query(
            `UPDATE nutshell_leads SET ${column}=$1 WHERE nutshell_lead_id=703`,
            [JSON.stringify(checkpoint)],
          )
          expect(
            (
              await migrationClient.query(
                `SELECT ${column} AS checkpoint FROM nutshell_leads WHERE nutshell_lead_id=703`,
              )
            ).rows[0].checkpoint,
          ).toEqual(checkpoint)
        }
        await migrationClient.query(
          `UPDATE nutshell_leads SET ${column}=NULL WHERE nutshell_lead_id=703`,
        )
      }
    } finally {
      await migrationClient.query('DELETE FROM lead_records WHERE id=$1', [
        record,
      ])
      await migrationClient.query(
        'DELETE FROM nutshell_leads WHERE nutshell_lead_id=703',
      )
    }
  },
)

test.skipIf(!enabled)(
  'upgrades existing data without repairs and rolls back constraints on incompatible rows',
  async () => {
    await admin.query('CREATE DATABASE constraint_upgrade')
    const client = new Client({
      host: directory,
      user: 'postgres',
      database: 'constraint_upgrade',
    })
    await client.connect()
    const migrations = readMigrationFiles({ migrationsFolder: 'drizzle' })
    const applyConstraints = async () => {
      await client.query('BEGIN')
      try {
        for (const migration of migrations.slice(26))
          for (const sql of migration.sql) await client.query(sql)
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }
    try {
      await client.query('CREATE EXTENSION vector')
      for (const migration of migrations.slice(0, 26))
        for (const sql of migration.sql) await client.query(sql)
      await client.query(
        `INSERT INTO lead_tracking_state (lead_id,version,snapshot,synced_at) VALUES (704,'existing',$1,now());`,
        [JSON.stringify(outcomeSnapshot)],
      )
      await client.query(
        `INSERT INTO lead_tracking_history (lead_id,kind,current,observed_at) SELECT lead_id,'baseline',snapshot,synced_at FROM lead_tracking_state`,
      )
      const record = (
        await client.query(
          `INSERT INTO lead_records (nutshell_lead_id,account_id) VALUES (704,'synthetic') RETURNING id`,
        )
      ).rows[0].id
      await client.query(
        `INSERT INTO lead_capture_runs (lead_id,scope,state,started_at,ended_at) VALUES ($1,'[]','completed','2026-12-01T10:00:00Z','2026-12-01T10:01:00Z')`,
        [record],
      )
      await client.query(
        'INSERT INTO nutshell_leads (nutshell_lead_id) VALUES (704)',
      )
      const original = (await client.query('SELECT * FROM lead_tracking_state'))
        .rows
      const before = (await client.query(catalog)).rows
      for (const scenario of [
        {
          damage: `UPDATE lead_tracking_state SET snapshot='{}'`,
          repair: `UPDATE lead_tracking_state SET snapshot=$1`,
          parameters: [JSON.stringify(outcomeSnapshot)],
          code: '23514',
        },
        {
          damage: `INSERT INTO lead_tracking_history (lead_id,kind,current,observed_at) SELECT lead_id,'baseline',snapshot,synced_at FROM lead_tracking_state`,
          repair: `DELETE FROM lead_tracking_history WHERE id=(SELECT max(id) FROM lead_tracking_history)`,
          parameters: [],
          code: '23505',
        },
        {
          damage: `UPDATE lead_tracking_history SET kind='status'`,
          repair: `UPDATE lead_tracking_history SET kind='baseline'`,
          parameters: [],
          code: '23514',
        },
        {
          damage: `UPDATE lead_capture_runs SET ended_at=NULL`,
          repair: `UPDATE lead_capture_runs SET ended_at='2026-12-01T10:01:00Z'`,
          parameters: [],
          code: '23514',
        },
        {
          damage: `UPDATE nutshell_leads SET email_capture='{}'`,
          repair: `UPDATE nutshell_leads SET email_capture=NULL`,
          parameters: [],
          code: '23514',
        },
      ]) {
        await client.query(scenario.damage)
        const damaged = (
          await client.query(
            `SELECT to_jsonb(t) AS row FROM lead_tracking_state t UNION ALL SELECT to_jsonb(h) FROM lead_tracking_history h UNION ALL SELECT to_jsonb(r) FROM lead_capture_runs r UNION ALL SELECT to_jsonb(n) FROM nutshell_leads n`,
          )
        ).rows
        await expect(applyConstraints()).rejects.toMatchObject({
          code: scenario.code,
        })
        expect((await client.query(catalog)).rows).toEqual(before)
        expect(
          (
            await client.query(
              `SELECT to_jsonb(t) AS row FROM lead_tracking_state t UNION ALL SELECT to_jsonb(h) FROM lead_tracking_history h UNION ALL SELECT to_jsonb(r) FROM lead_capture_runs r UNION ALL SELECT to_jsonb(n) FROM nutshell_leads n`,
            )
          ).rows,
        ).toEqual(damaged)
        // Repair only synthetic fixtures, never as part of the migration.
        await client.query(scenario.repair, scenario.parameters)
      }
      await applyConstraints()
      expect(
        (await client.query('SELECT * FROM lead_tracking_state')).rows,
      ).toEqual(original.map((row) => ({ ...row, prior_syncs: [] })))
      expect((await client.query(catalog)).rows).toEqual(expectedSchema)
    } finally {
      await client.end()
      await admin.query('DROP DATABASE constraint_upgrade')
    }
  },
  30000,
)

test.skipIf(!enabled)(
  'rejects a modified migration journal rather than skipping unknown history',
  async () => {
    const original = (
      await migrationClient.query(
        'SELECT id,hash FROM drizzle.__drizzle_migrations ORDER BY id LIMIT 1',
      )
    ).rows[0]
    await migrationClient.query(
      'UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE id=$2',
      ['tampered', original.id],
    )
    try {
      await expect(runMigrations(migrationClient)).rejects.toThrow(
        'Migration history does not match',
      )
    } finally {
      await migrationClient.query(
        'UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE id=$2',
        [original.hash, original.id],
      )
    }
  },
)
