import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readMigrationFiles } from 'drizzle-orm/migrator'

export const migrationUser =
  'amp-billboard-db-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
const runtimeUser = 'vercel-billboard-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam'
const tables = [
  'User',
  'Passkey',
  'app_metrics',
  'art_wizard_settings',
  'billboard_locations',
  'nutshell_leads',
  'openai_logs',
  'rate_limit_buckets',
  'reported_issues',
]
const added = [
  'call_assessments',
  'lead_notifications',
  'nutshell_webhook_inbox',
  'nutshell_lead_summary_snapshot',
  'lead_discovery_state',
  'lead_tracking_state',
  'lead_tracking_history',
  'lead_tracking_inbox',
  'lead_records',
  'lead_capture_runs',
  'lead_documents',
  'lead_document_attachments',
  'lead_note_versions',
  'lead_email_versions',
  'lead_market_inquiries',
]
const migrations = readMigrationFiles({
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
})
const quote = (value) => '"' + value.replaceAll('"', '""') + '"'
const session =
  "SET LOCAL timezone='UTC'; SET LOCAL datestyle='ISO, YMD'; SET LOCAL search_path=public; SET LOCAL statement_timeout='10min'; SET LOCAL lock_timeout='5s'"

export async function beginImport(source, destination) {
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await destination.query('BEGIN')
  for (const client of [source, destination]) await client.query(session)
}

export async function assertEmptyDestination(client) {
  const objects =
    await client.query(`SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('public','drizzle') AND NOT EXISTS
    (SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')`)
  assert.equal(objects.rowCount, 0, 'Destination must be empty')
  assert.equal(
    (await client.query("SELECT to_regnamespace('drizzle') AS schema")).rows[0]
      .schema,
    null,
    'Destination journal already exists',
  )
}

export async function assertIdentities(source, destination) {
  const query =
    'SELECT current_database() AS database,current_user AS username,session_user AS login'
  assert.deepEqual(
    (await source.query(query)).rows[0],
    { database: 'neondb', username: 'neondb_owner', login: 'neondb_owner' },
    'Source identity mismatch',
  )
  assert.deepEqual(
    (await destination.query(query)).rows[0],
    {
      database: 'billboard_prod',
      username: migrationUser,
      login: migrationUser,
    },
    'Destination identity mismatch',
  )
}

// These controls survive this process exiting. Only an administrator may reopen
// connections/login after independent post-copy checks and callback preparation.
export async function assertWriteFences(source, destination) {
  const sourceFence = (
    await source.query(`SELECT NOT datallowconn AS fenced,
    NOT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) AS drained,
    NOT EXISTS(SELECT 1 FROM pg_prepared_xacts WHERE database=current_database()) AS no_prepared
    FROM pg_database WHERE datname=current_database()`)
  ).rows[0]
  assert.deepEqual(
    sourceFence,
    { fenced: true, drained: true, no_prepared: true },
    'Source connection fence/drain is not established',
  )
  const targetFence = (
    await destination.query(
      `SELECT NOT rolcanlogin AS fenced,
    NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolcanlogin AND NOT r.rolsuper AND r.rolname<>current_user
      AND pg_has_role(r.oid,pg_roles.oid,'MEMBER')) AS no_members,
    NOT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) AS drained,
    NOT EXISTS(SELECT 1 FROM pg_prepared_xacts WHERE database=current_database()) AS no_prepared
    FROM pg_roles WHERE rolname=$1`,
      [runtimeUser],
    )
  ).rows[0]
  assert.deepEqual(
    targetFence,
    { fenced: true, drained: true, no_prepared: true, no_members: true },
    'Destination runtime fence/drain is not established',
  )
}

async function assertSourceObjects(source) {
  const names = (
    await source.query(
      'SELECT tablename FROM pg_tables WHERE schemaname=\'public\' ORDER BY tablename COLLATE "C"',
    )
  ).rows.map((row) => row.tablename)
  assert.deepEqual(names, [...tables].sort(), 'Unexpected source tables')
  const unsupported =
    await source.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND (c.relkind IN ('v','m','f','p') OR c.relrowsecurity)
    UNION ALL SELECT 1 FROM pg_trigger WHERE NOT tgisinternal
    UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
    UNION ALL SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname NOT LIKE 'pg_%'`)
  assert.equal(unsupported.rowCount, 0, 'Unreconciled source objects')
}

async function locale(client) {
  return (
    await client.query(`SELECT datcollate,datctype,datlocprovider,datcollversion,
    to_jsonb(d)->>'datlocale' AS locale,pg_encoding_to_char(encoding) AS encoding
    FROM pg_database d WHERE datname=current_database()`)
  ).rows[0]
}

async function inventory(client) {
  const columns = (
    await client.query(`SELECT c.relname AS table_name,a.attname AS name,
    format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required,
    pg_get_expr(d.adbin,d.adrelid) AS default_value,a.attidentity,a.attgenerated
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE n.nspname='public' AND c.relkind='r' ORDER BY c.relname COLLATE "C",a.attname COLLATE "C"`)
  ).rows
  const constraints = (
    await client.query(`SELECT conrelid::regclass::text AS table_name,conname AS name,pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype<>'n' ORDER BY conrelid::regclass::text COLLATE "C",conname COLLATE "C"`)
  ).rows
  const indexes = (
    await client.query(`SELECT tablename AS table_name,indexname AS name,indexdef AS definition
    FROM pg_indexes WHERE schemaname='public' ORDER BY tablename COLLATE "C",indexname COLLATE "C"`)
  ).rows
  return { columns, constraints, indexes }
}

async function buildSchema(client) {
  await client.query(
    'CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)',
  )
  for (const migration of migrations) {
    for (const statement of migration.sql) await client.query(statement)
    await client.query(
      'INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ($1,$2)',
      [migration.hash, migration.folderMillis],
    )
  }
}

function reconcile(from, to, table) {
  const columns = from.columns.filter((column) => column.table_name === table)
  const target = to.columns.filter((column) => column.table_name === table)
  for (const column of columns)
    assert.deepEqual(
      target.find((item) => item.name === column.name),
      column,
      `Column mismatch: ${table}`,
    )
  const extras = target.filter(
    (item) => !columns.some((column) => column.name === item.name),
  )
  assert.deepEqual(
    extras.map((column) => column.name),
    {
      art_wizard_settings: ['image_settings'],
      nutshell_leads: [
        'email_capture',
        'email_capture_request_id',
        'intake',
        'note_delivery',
        'platform_created_at',
        'transcript_capture',
      ],
    }[table] ?? [],
    'Unexpected added columns',
  )
  reconcileConstraintsAndIndexes(from, to, table)
  return columns
}

function reconcileConstraintsAndIndexes(from, to, table) {
  for (const category of ['constraints', 'indexes']) {
    const select = (item) => item.table_name.replaceAll('"', '') === table
    // These checks apply only to nullable checkpoint and intake columns, which
    // stay NULL during the historical import. All source constraints and
    // indexes must still match exactly; do not relax reconciliation globally.
    const addedChecks =
      {
        'nutshell_leads.constraints': [
          'nutshell_leads_email_checkpoint_check',
          'nutshell_leads_intake_check',
          'nutshell_leads_transcript_checkpoint_check',
        ],
      }[`${table}.${category}`] ?? []
    const targetItems = to[category].filter(select)
    assert.deepEqual(
      targetItems
        .filter((item) => addedChecks.includes(item.name))
        .map((item) => item.name),
      addedChecks,
      `Missing checkpoint constraints: ${table}`,
    )
    assert.deepEqual(
      targetItems.filter((item) => !addedChecks.includes(item.name)),
      from[category].filter(select),
      `Schema mismatch: ${table}`,
    )
  }
}

async function digest(client, table, columns, consume = async () => {}) {
  const hash = createHash('sha256')
  const key =
    { rate_limit_buckets: 'key', reported_issues: 'report_id' }[table] ?? 'id'
  const projection = columns
    .map((column) => `${quote(column.name)}::text`)
    .join(',')
  await client.query(
    `DECLARE copy_cursor NO SCROLL CURSOR FOR SELECT ${projection} FROM public.${quote(table)} ORDER BY ${quote(key)}::text COLLATE "C"`,
  )
  let count = 0
  try {
    for (;;) {
      const { rows } = await client.query({
        text: 'FETCH 100 FROM copy_cursor',
        rowMode: 'array',
      })
      if (!rows.length) break
      hash.update(
        rows
          .map((row) => {
            const text = JSON.stringify(row)
            return Buffer.byteLength(text) + ':' + text
          })
          .join(''),
      )
      await consume(rows)
      count += rows.length
    }
  } finally {
    await client.query('CLOSE copy_cursor')
  }
  return { count, sha256: hash.digest('hex') }
}

async function copyTable(source, destination, table, columns) {
  return digest(source, table, columns, async (rows) => {
    const placeholders = rows
      .map(
        (row, i) =>
          '(' +
          row.map((_, j) => '$' + (i * columns.length + j + 1)).join(',') +
          ')',
      )
      .join(',')
    await destination.query(
      `INSERT INTO public.${quote(table)} (${columns.map((column) => quote(column.name)).join(',')}) VALUES ${placeholders}`,
      rows.flat(),
    )
  })
}

async function copySequences(source, destination) {
  const sequences = (
    await source.query(
      'SELECT sequencename,increment_by,cycle,cache_size FROM pg_sequences WHERE schemaname=\'public\' ORDER BY sequencename COLLATE "C"',
    )
  ).rows
  assert.deepEqual(
    sequences.map((row) => row.sequencename),
    [
      'billboard_locations_id_seq',
      'nutshell_leads_id_seq',
      'openai_logs_id_seq',
    ],
  )
  const result = []
  for (const sequence of sequences) {
    assert.equal(String(sequence.increment_by), '1')
    assert.equal(sequence.cycle, false)
    assert.equal(String(sequence.cache_size), '1')
    const { last_value, is_called } = (
      await source.query(
        `SELECT last_value::text,is_called FROM public.${quote(sequence.sequencename)}`,
      )
    ).rows[0]
    const next = BigInt(last_value) + (is_called ? 1n : 0n)
    const table = sequence.sequencename.replace(/_id_seq$/, '')
    const max = (
      await destination.query(
        `SELECT max(id)::text AS value FROM public.${quote(table)}`,
      )
    ).rows[0].value
    assert(
      next > BigInt(max ?? '0'),
      'Sequence allocation must exceed copied IDs',
    )
    await destination.query(
      `ALTER SEQUENCE public.${quote(sequence.sequencename)} RESTART WITH ${next}`,
    )
    result.push({ name: sequence.sequencename, next: String(next) })
  }
  return result
}

async function assertRuntimeGrants(client) {
  const unexpected = await client.query(
    `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE n.nspname IN ('public','drizzle') AND
      (a.grantee NOT IN (quote_ident(current_user)::regrole,quote_ident($1)::regrole) OR
       (n.nspname='drizzle' AND a.grantee=quote_ident($1)::regrole))`,
    [runtimeUser],
  )
  assert.equal(unexpected.rowCount, 0, 'Unexpected destination grantee')
  const permissions = (
    await client.query(
      `SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,
    has_schema_privilege(oid,'public','USAGE') AS usage,
    has_schema_privilege(oid,'public','CREATE') AS ddl,has_schema_privilege(oid,'drizzle','USAGE') AS journal,
    pg_has_role(oid,current_user,'MEMBER') AS owner,
    (SELECT bool_and(has_table_privilege($1,'public.'||quote_ident(t.tablename),p.priv))
    FROM pg_tables t CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p(priv) WHERE t.schemaname='public') AS dml,
    (SELECT bool_and(has_sequence_privilege($1,'public.'||quote_ident(s.sequencename),p.priv))
    FROM pg_sequences s CROSS JOIN unnest(ARRAY['USAGE','SELECT']) p(priv) WHERE s.schemaname='public') AS sequences
    FROM pg_roles WHERE rolname=$1`,
      [runtimeUser],
    )
  ).rows[0]
  assert.deepEqual(
    permissions,
    {
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
      usage: true,
      ddl: false,
      journal: false,
      owner: false,
      dml: true,
      sequences: true,
    },
    'Runtime privilege mismatch',
  )
}

export async function copyProductionData(source, destination) {
  await assertSourceObjects(source)
  const sourceLocale = await locale(source)
  assert.deepEqual(
    sourceLocale,
    {
      datcollate: 'C.UTF-8',
      datctype: 'C.UTF-8',
      datlocprovider: 'b',
      datcollversion: '1',
      locale: 'C.UTF-8',
      encoding: 'UTF8',
    },
    'Unexpected source locale',
  )
  assert.deepEqual(
    await locale(destination),
    sourceLocale,
    'Destination locale mismatch',
  )
  await buildSchema(destination)
  const from = await inventory(source),
    to = await inventory(destination)
  const report = { tables: [], sequences: [], schema: to, locale: sourceLocale }
  for (const table of tables) {
    const columns = reconcile(from, to, table)
    const expected = await copyTable(source, destination, table, columns)
    report.tables.push({ table, columns, ...expected })
  }
  report.sequences = await copySequences(source, destination)
  await destination.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${quote(runtimeUser)};
    GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${quote(runtimeUser)};
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO ${quote(runtimeUser)};
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO ${quote(runtimeUser)}`)
  await verifyProductionData(destination, report)
  return report
}

export async function verifyProductionData(client, report) {
  await client.query(session)
  assert.deepEqual(
    await locale(client),
    report.locale,
    'Readback locale mismatch',
  )
  assert.deepEqual(
    await inventory(client),
    report.schema,
    'Readback schema mismatch',
  )
  for (const { table, columns, count, sha256 } of report.tables) {
    assert.deepEqual(
      await digest(client, table, columns),
      { count, sha256 },
      `Full-row checksum mismatch: ${table}`,
    )
  }
  for (const { name, next } of report.sequences) {
    assert.deepEqual(
      (
        await client.query(
          `SELECT last_value::text,is_called FROM public.${quote(name)}`,
        )
      ).rows[0],
      { last_value: next, is_called: false },
      'Sequence readback mismatch',
    )
  }
  for (const table of added)
    assert.equal(
      (
        await client.query(
          `SELECT count(*)::int AS n FROM public.${quote(table)}`,
        )
      ).rows[0].n,
      0,
      'New table must be empty',
    )
  assert.equal(
    (
      await client.query(
        'SELECT count(*)::int AS n FROM art_wizard_settings WHERE image_settings IS NOT NULL',
      )
    ).rows[0].n,
    0,
  )
  assert.equal(
    (
      await client.query(
        'SELECT count(*)::int AS n FROM nutshell_leads WHERE email_capture IS NOT NULL OR email_capture_request_id IS NOT NULL OR intake IS NOT NULL OR note_delivery IS NOT NULL OR platform_created_at IS NOT NULL OR transcript_capture IS NOT NULL',
      )
    ).rows[0].n,
    0,
  )
  const journal = (
    await client.query(
      'SELECT hash,created_at::text FROM drizzle.__drizzle_migrations ORDER BY id',
    )
  ).rows
  assert.deepEqual(
    journal,
    migrations.map((migration) => ({
      hash: migration.hash,
      created_at: String(migration.folderMillis),
    })),
    'Migration journal mismatch',
  )
  await assertRuntimeGrants(client)
}
