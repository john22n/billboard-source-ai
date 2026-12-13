import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { Client } from 'pg'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterAll, beforeAll, expect, test } from 'vitest'

const enabled = process.env.BILLBOARD_PRODUCTION_MIGRATION_TEST === '1'
const entry = './migrate-production.mjs'
const migration = 'amp-billboard-db-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
const runtime = 'vercel-billboard-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
const vectorFixture =
  '[' + Array.from({ length: 512 }, (_, i) => (i - 255) / 1024).join(',') + ']'
const port = 54340
let directory: string
let started = false
const clients: Client[] = []
let admin: Client
let source: Client
let destination: Client

async function connect(database: string, user = 'postgres') {
  const client = new Client({ host: '127.0.0.1', port, database, user })
  await client.connect()
  clients.push(client)
  return client
}

beforeAll(async () => {
  if (!enabled) return
  mkdirSync(resolve('.amp/in/orb-backup'), { recursive: true })
  directory = mkdtempSync(resolve('.amp/in/orb-backup/production-import-'))
  execFileSync(
    'initdb',
    [
      '-D',
      directory,
      '-U',
      'postgres',
      '-A',
      'trust',
      '--no-locale',
      '-E',
      'UTF8',
    ],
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
      // CI checkout paths can exceed PostgreSQL's Unix-socket path limit.
      `-h 127.0.0.1 -p ${port} -k ''`,
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  admin = await connect('postgres')
  await admin.query(
    `CREATE ROLE neondb_owner LOGIN; CREATE ROLE "${migration}" LOGIN; CREATE ROLE "${runtime}" LOGIN`,
  )
  for (const name of ['neondb', 'billboard_prod']) {
    await admin.query(
      `CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8'`,
    )
    const bootstrap = await connect(name)
    await bootstrap.query('CREATE EXTENSION vector')
    const role = name === 'neondb' ? 'neondb_owner' : migration
    await bootstrap.query(
      `GRANT CONNECT, CREATE ON DATABASE ${name} TO "${role}"; GRANT USAGE, CREATE ON SCHEMA public TO "${role}"`,
    )
    await bootstrap.end()
    clients.splice(clients.indexOf(bootstrap), 1)
  }
  source = await connect('neondb', 'neondb_owner')
  destination = await connect('billboard_prod', migration)
  for (const m of readMigrationFiles({ migrationsFolder: 'drizzle' })) {
    for (const sql of m.sql) await source.query(sql)
  }
  // The historical Neon source does not contain post-cutover tables.
  await source.query(`DROP TABLE call_assessments,lead_analysis_revisions,lead_email_versions,lead_note_versions,lead_document_attachments,lead_documents,lead_capture_runs,lead_records;
    DROP TABLE lead_tracking_history,lead_tracking_inbox,lead_tracking_state;
    DROP TABLE lead_market_inquiries;
    DROP TABLE lead_notifications,nutshell_webhook_inbox,nutshell_lead_summary_snapshot,lead_discovery_state;
    ALTER TABLE art_wizard_settings DROP COLUMN image_settings;
    ALTER TABLE nutshell_leads DROP COLUMN intake;
    ALTER TABLE nutshell_leads DROP COLUMN note_delivery;
    ALTER TABLE nutshell_leads DROP COLUMN platform_created_at;
    ALTER TABLE nutshell_leads DROP COLUMN transcript_capture;
    ALTER TABLE nutshell_leads DROP COLUMN email_capture;
    ALTER TABLE nutshell_leads DROP COLUMN email_capture_request_id;
    INSERT INTO "User"(id,email,calls_accepted,calls_missed) VALUES ('a','a@example.invalid',7,19),('B','b@example.invalid',2,11);
    INSERT INTO "Passkey"(id,user_id,credential_id,public_key,counter,created_at) VALUES ('pass','a','credential','key',13,'2026-01-02 03:04:05.123456');
    INSERT INTO art_wizard_settings(id,system_prompt,image_prompts) VALUES (1,'café','{"z":null,"a":[1,"x"]}');
    INSERT INTO nutshell_leads(id,nutshell_lead_id,created_by_user_id,value) VALUES (11,479,'a',1234.57);
    INSERT INTO openai_logs(id,user_id,model,prompt_tokens,completion_tokens,total_tokens,cost) VALUES (23,'a','fixture',3,7,10,0.012345);
    INSERT INTO rate_limit_buckets VALUES ('one',17,'2026-04-05 06:07:08.123456+03');
    INSERT INTO billboard_locations(id,city,state) SELECT i,'fixture-'||i,'ZZ' FROM generate_series(1,103) i;
    ALTER SEQUENCE billboard_locations_id_seq RESTART WITH 100001;
    SELECT setval('nutshell_leads_id_seq',30000,true);
    SELECT setval('openai_logs_id_seq',40000,false)`)
  await source.query('UPDATE billboard_locations SET embedding=$1 WHERE id=2', [
    vectorFixture,
  ])
}, 30000)

afterAll(async () => {
  for (const client of clients) await client.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
      stdio: 'pipe',
    })
  if (directory) rmSync(directory, { recursive: true, force: true })
})

test.runIf(enabled)(
  'rehearses without retaining schema or data, preserving full rows and sequence allocations',
  async () => {
    const { migrateProduction } = await import(entry)
    const report = await migrateProduction(source, destination, {
      connectDestination: () => connect('billboard_prod', migration),
    })
    expect(report.outcome).toBe('rolled-back')
    expect(
      report.tables.find(
        (t: { table: string }) => t.table === 'billboard_locations',
      ).count,
    ).toBe(103)
    expect(report.sequences.map((s: { next: string }) => s.next)).toEqual([
      '100001',
      '30001',
      '40000',
    ])
    expect(
      (
        await destination.query(
          'SELECT to_regclass(\'public."User"\') AS table',
        )
      ).rows[0].table,
    ).toBeNull()
  },
  30000,
)

test.runIf(enabled)(
  'rejects a different locale provider before creating application schema',
  async () => {
    const { migrateProduction } = await import(entry)
    await destination.end()
    await admin.query(
      'ALTER DATABASE billboard_prod RENAME TO preserved_target',
    )
    await admin.query(
      "CREATE DATABASE billboard_prod TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LOCALE 'C.UTF-8'",
    )
    const bootstrap = await connect('billboard_prod')
    try {
      await bootstrap.query(
        `CREATE EXTENSION vector; GRANT CONNECT,CREATE ON DATABASE billboard_prod TO "${migration}"; GRANT USAGE,CREATE ON SCHEMA public TO "${migration}"`,
      )
      destination = await connect('billboard_prod', migration)
      await expect(
        migrateProduction(source, destination, {
          connectDestination: () => connect('billboard_prod', migration),
        }),
      ).rejects.toThrow('Destination locale mismatch')
      expect(
        (await destination.query("SELECT to_regnamespace('drizzle') AS schema"))
          .rows[0].schema,
      ).toBeNull()
    } finally {
      await destination.end()
      await bootstrap.end()
      await admin.query('DROP DATABASE billboard_prod')
      await admin.query(
        'ALTER DATABASE preserved_target RENAME TO billboard_prod',
      )
      destination = await connect('billboard_prod', migration)
    }
  },
)

test.runIf(enabled)(
  'rejects identity, schema drift and concurrent import without leaving partial data',
  async () => {
    const { migrateProduction } = await import(entry)
    const options = {
      connectDestination: () => connect('billboard_prod', migration),
    }
    await expect(
      migrateProduction(admin, destination, options),
    ).rejects.toThrow('Source identity mismatch')
    const competing = await connect('billboard_prod', migration)
    try {
      await competing.query('SELECT pg_advisory_lock(181818,25432)')
      await expect(
        migrateProduction(source, destination, options),
      ).rejects.toThrow('Another production import')
    } finally {
      await competing.end()
    }
    await source.query(
      'ALTER TABLE "User" ALTER COLUMN calls_accepted SET DEFAULT 47',
    )
    try {
      await expect(
        migrateProduction(source, destination, options),
      ).rejects.toThrow('Column mismatch')
    } finally {
      await source.query(
        'ALTER TABLE "User" ALTER COLUMN calls_accepted SET DEFAULT 0',
      )
    }
    expect(
      (await destination.query("SELECT to_regnamespace('drizzle') AS schema"))
        .rows[0].schema,
    ).toBeNull()
  },
)

test.runIf(enabled)(
  'refuses inherited public access instead of exposing imported customer data',
  async () => {
    const { migrateProduction } = await import(entry)
    await destination.query(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC',
    )
    try {
      await expect(
        migrateProduction(source, destination, {
          connectDestination: () => connect('billboard_prod', migration),
        }).then(() => undefined),
      ).rejects.toThrow('Unexpected destination grantee')
    } finally {
      await destination.query(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM PUBLIC',
      )
    }
    expect(
      (await destination.query("SELECT to_regnamespace('drizzle') AS schema"))
        .rows[0].schema,
    ).toBeNull()
  },
)

test.runIf(enabled)(
  'requires persistent fences, commits once, and refuses a populated destination',
  async () => {
    const { migrateProduction } = await import(entry)
    const options = {
      mode: 'apply',
      connectDestination: () => connect('billboard_prod', migration),
    }
    await expect(
      migrateProduction(source, destination, options),
    ).rejects.toThrow('Source connection fence')
    const undrained = await connect('neondb', 'neondb_owner')
    await admin.query('ALTER DATABASE neondb ALLOW_CONNECTIONS false')
    await expect(
      migrateProduction(source, destination, options),
    ).rejects.toThrow('Source connection fence')
    await undrained.end()
    await expect(
      migrateProduction(source, destination, options),
    ).rejects.toThrow('Destination runtime fence')
    await admin.query(`ALTER ROLE "${runtime}" NOLOGIN`)
    const report = await migrateProduction(source, destination, options)
    expect(report.outcome).toBe('committed-and-verified')
    expect(
      (
        await destination.query(
          'SELECT embedding=$1::vector AS intact FROM billboard_locations WHERE id=2',
          [vectorFixture],
        )
      ).rows[0].intact,
    ).toBe(true)
    expect(
      (
        await destination.query(
          'SELECT calls_accepted,calls_missed FROM "User" WHERE id=$1',
          ['a'],
        )
      ).rows,
    ).toEqual([{ calls_accepted: 7, calls_missed: 19 }])
    expect(
      (await destination.query('SELECT created_at::text FROM "Passkey"'))
        .rows[0].created_at,
    ).toBe('2026-01-02 03:04:05.123456')
    expect(
      (
        await destination.query(
          'SELECT last_value::text,is_called FROM nutshell_leads_id_seq',
        )
      ).rows[0],
    ).toEqual({ last_value: '30001', is_called: false })
    await expect(
      migrateProduction(source, destination, options),
    ).rejects.toThrow('Destination must be empty')
    expect(
      (await destination.query('SELECT count(*)::int AS count FROM "User"'))
        .rows[0].count,
    ).toBe(2)
  },
  30000,
)

async function clearDisposableTarget() {
  await admin.query('ALTER DATABASE neondb ALLOW_CONNECTIONS false')
  await admin.query(`ALTER ROLE "${runtime}" NOLOGIN`)
  const bootstrap = await connect('billboard_prod')
  try {
    await bootstrap.query(`DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE;
      CREATE SCHEMA public; CREATE EXTENSION vector;
      GRANT USAGE,CREATE ON SCHEMA public TO "${migration}";
      GRANT USAGE ON SCHEMA public TO "${runtime}"`)
  } finally {
    await bootstrap.end()
  }
}

test.runIf(enabled)(
  'reports an ambiguous commit without retrying or discarding committed data',
  async () => {
    await clearDisposableTarget()
    const { migrateProduction } = await import(entry)
    const lostResponse = new Proxy(destination, {
      get(target, property) {
        if (property !== 'query') return Reflect.get(target, property)
        return async (...args: unknown[]) => {
          const result = await Reflect.apply(target.query, target, args)
          if (args[0] === 'COMMIT')
            throw new Error('simulated lost commit response')
          return result
        }
      },
    })
    await expect(
      migrateProduction(source, lostResponse, {
        mode: 'apply',
        connectDestination: () => connect('billboard_prod', migration),
      }),
    ).rejects.toMatchObject({ outcome: 'commit-unknown' })
    expect(
      (await destination.query('SELECT count(*)::int AS count FROM "User"'))
        .rows[0].count,
    ).toBe(2)
  },
)

test.runIf(enabled)(
  'detects post-commit corruption through a new connection and leaves maintenance intact',
  async () => {
    await clearDisposableTarget()
    const { migrateProduction } = await import(entry)
    await expect(
      migrateProduction(source, destination, {
        mode: 'apply',
        connectDestination: async () => {
          const fresh = await connect('billboard_prod', migration)
          await fresh.query('UPDATE "User" SET calls_accepted=48 WHERE id=$1', [
            'a',
          ])
          return fresh
        },
      }),
    ).rejects.toMatchObject({ outcome: 'committed-unverified' })
    expect(
      (
        await source.query(
          "SELECT datallowconn FROM pg_database WHERE datname='neondb'",
        )
      ).rows[0].datallowconn,
    ).toBe(false)
    expect(
      (
        await destination.query(
          'SELECT rolcanlogin FROM pg_roles WHERE rolname=$1',
          [runtime],
        )
      ).rows[0].rolcanlogin,
    ).toBe(false)
    expect(
      (
        await destination.query(
          'SELECT calls_accepted FROM "User" WHERE id=$1',
          ['a'],
        )
      ).rows[0].calls_accepted,
    ).toBe(48)
  },
)

test('CLI pins both endpoints and rejects source overrides before touching transport', () => {
  const host = 'ep-damp-firefly-aiki9sa0.c-4.us-east-1.aws.neon.tech'
  mkdirSync(resolve('.amp/in/orb-backup'), { recursive: true })
  const home = mkdtempSync(resolve('.amp/in/orb-backup/import-cli-'))
  const configDir = join(home, '.config/amp-gcp')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(
    join(configDir, 'external-account.json'),
    JSON.stringify({
      type: 'external_account',
      audience: 'test',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      token_url: 'https://sts.googleapis.com/v1/token',
      credential_source: { file: join(home, 'unused-token') },
    }),
  )
  const preload = join(home, 'transport.mjs')
  writeFileSync(
    preload,
    `
    import { Client } from 'pg';
    import { Connector } from '@google-cloud/cloud-sql-connector';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    // Only the review/terminal boundary is synthetic; no real SQL is reachable.
    childProcess.execFileSync = (command, args) => {
      if (command === 'git' && args.join(' ') === 'rev-parse HEAD') return 'a'.repeat(40);
      if (command === 'git' && args.join(' ') === 'status --porcelain') return '';
      throw new Error('Unexpected command');
    };
    syncBuiltinESMExports();
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    Client.prototype.connect = async function () {
      const { host, database, user, options } = this.connectionParameters;
      console.log(JSON.stringify({ host, database, user, options }));
    };
    Client.prototype.query = async function () { throw new Error('Transport fixture stop'); };
    Client.prototype.end = async function () {};
    Connector.prototype.getOptions = async function (options) { console.log(JSON.stringify(options)); return {}; };
    Connector.prototype.close = function () {};
  `,
  )
  const run = (url: string, args: string[] = []) =>
    spawnSync(
      process.execPath,
      ['--import', preload, 'scripts/migrate-production.mjs', ...args],
      {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          NODE_ENV: 'test',
          PATH: process.env.PATH,
          HOME: home,
          NEON_PRODUCTION_MIGRATION_URL: url,
        },
      },
    )
  try {
    const validUrl = `postgres://neondb_owner:do-not-print-this@${host.replace('.c-4.', '-pooler.c-4.')}/neondb`
    for (const args of [
      ['--typo'],
      ['--apply'],
      ['--apply', '--approval', 'missing-file'],
    ]) {
      const denied = run(validUrl, args)
      expect(denied.status).toBe(1)
      expect(denied.stdout).toBe('')
      expect(denied.stderr.trim()).toBe(
        'Import stopped before commit; inspect prerequisites. No automatic retry.',
      )
    }
    const approval = {
      releaseCommit: 'a'.repeat(40),
      approvedBy: 'Test operator',
      sourceConfigurationEvidence: 'Synthetic source verification',
      sourceBackup: 'Synthetic source backup',
      destinationBackup: 'Synthetic destination backup',
      restoreEvidence: 'Synthetic restore verification',
      callbackInterruptionAccepted: true,
      callbackReconciliationPlan:
        'Test operator reviews Nutshell and Twilio after reopening',
      runtimeIdentityEvidence: 'Synthetic runtime identity verification',
    }
    const approvalPath = join(home, 'approval.json')
    for (const candidate of [
      { ...approval, callbackInterruptionAccepted: false },
      { ...approval, callbackInterruptionAccepted: undefined },
      { ...approval, callbackReconciliationPlan: '  ' },
      { ...approval, callbackReconciliationPlan: undefined },
      {
        ...approval,
        callbackInterruptionAccepted: undefined,
        callbackReconciliationPlan: undefined,
        callbackPreservationEvidence: 'Obsolete buffer plan',
      },
    ]) {
      writeFileSync(approvalPath, JSON.stringify(candidate))
      const denied = run(validUrl, ['--apply', '--approval', approvalPath])
      expect(denied.status).toBe(1)
      expect(denied.stdout).toBe('')
    }
    writeFileSync(approvalPath, JSON.stringify(approval))
    const accepted = run(validUrl, ['--apply', '--approval', approvalPath])
    // Reaches the synthetic transport, which refuses every query before writing.
    expect(accepted.status).toBe(1)
    expect(accepted.stdout).toContain(host)
    const valid = run(validUrl)
    expect(valid.status).toBe(1)
    expect(
      valid.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      {
        host,
        database: 'neondb',
        user: 'neondb_owner',
        options: '-c default_transaction_read_only=on',
      },
      {
        instanceConnectionName:
          'cs-poc-l0o7at4xalxqxcyxekiay2j:us-central1:billboard-source-db-prod',
        ipType: 'PUBLIC',
        authType: 'IAM',
      },
      { host: 'localhost', database: 'billboard_prod', user: migration },
    ])
    for (const url of [
      `postgres://neondb_owner:secret@wrong.example/neondb`,
      `postgres://wrong:secret@${host}/neondb`,
      `postgres://neondb_owner:secret@${host}/wrong`,
      `postgres://neondb_owner:secret@${host}/neondb?host=wrong.example`,
    ]) {
      const result = run(url)
      expect(result.status).toBe(1)
      expect(result.stderr.trim()).toBe(
        'Import stopped before commit; inspect prerequisites. No automatic retry.',
      )
      expect(result.stdout).toBe('')
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 15000)
