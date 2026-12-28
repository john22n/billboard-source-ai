import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { createAttachmentCapture } from './lead-attachment-capture'

vi.mock('server-only', () => ({}))

const enabled = process.env.BILLBOARD_ATTACHMENT_TEST === '1'
const test = it.skipIf(!enabled)
const workerEntry = './lead-email-capture'
const cronEntry = '../app/api/cron/capture-emails/route'
const encryptionKey = Buffer.alloc(32, 9).toString('base64')
const samplePdf = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n',
)

let pool: Pool
let directory: string
let started = false

const state = vi.hoisted<{
  enabled: boolean
  accountId: string | null
  encryptionKey: string | null
  cronSecret: string | null
  tasks: Array<() => Promise<unknown>>
}>(() => ({
  enabled: true,
  accountId: 'synthetic-account',
  encryptionKey: Buffer.alloc(32, 9).toString('base64'),
  cronSecret: 'test-cron-secret',
  tasks: [],
}))

vi.mock('@/db', () => ({
  getDb: async () => drizzle(pool),
  getPgPool: async () => pool,
}))

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => state.tasks.push(task),
}))

vi.mock('@/lib/config', () => ({
  serverConfig: {
    nutshell: {
      requireApiKey: () => 'test-only',
      webhookSecret: 'w'.repeat(32),
    },
    emailCapture: {
      get enabled() {
        return state.enabled
      },
      get accountId() {
        return state.accountId
      },
      get encryptionKey() {
        return state.encryptionKey
      },
    },
    leadNotifications: { integrationEmail: 'rep@example.test', enabled: false },
    leadTracking: { enabled: false },
    cron: {
      get secret() {
        return state.cronSecret
      },
    },
  },
}))

beforeAll(async () => {
  if (!enabled) return
  const root = resolve('.amp/in/orb-backup')
  mkdirSync(root, { recursive: true })
  directory = mkdtempSync(`${root}/email-capture-pg-`)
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
      `${directory}/postgres.log`,
      '-o',
      "-h 127.0.0.1 -p 54343 -k ''",
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  pool = new Pool({
    host: '127.0.0.1',
    port: 54343,
    user: 'postgres',
    database: 'postgres',
  })
  await pool.query('CREATE EXTENSION vector')
  for (const migration of readMigrationFiles({ migrationsFolder: 'drizzle' })) {
    for (const sql of migration.sql) await pool.query(sql)
  }
}, 30_000)

beforeEach(async () => {
  state.enabled = true
  state.accountId = 'synthetic-account'
  state.encryptionKey = encryptionKey
  state.cronSecret = 'test-cron-secret'
  state.tasks.length = 0
  if (!enabled) return
  await pool.query(
    'DELETE FROM lead_records; DELETE FROM nutshell_leads; DELETE FROM web_leads; DELETE FROM lead_tracking_state; DELETE FROM lead_tracking_inbox',
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

afterAll(async () => {
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'smart', '-w', 'stop'], {
      stdio: 'pipe',
    })
  if (directory) rmSync(directory, { recursive: true, force: true })
})

function restEmail(
  id: number,
  options: {
    subject: string
    body: string
    bodyHtml?: string | null
    from: string[]
    to: string[]
    withPdf?: boolean
    rev?: string
  },
) {
  const emailId = `${id}-emails`
  const fileId = `${id * 10}-files`
  return {
    meta: { instanceId: 'synthetic-account' },
    emails: [
      {
        id: emailId,
        rev: options.rev ?? 'rev-1',
        subject: options.subject,
        body: options.body,
        bodyHtml: options.bodyHtml ?? null,
        failedToSend: false,
        isAutomatedReply: false,
        createdTime: 1796320000,
        modifiedTime: 1796320000,
        sentTime: 1796320000,
        deletedTime: null,
        links: {
          from: options.from,
          to: options.to,
          cc: [],
          bcc: [],
          files: options.withPdf ? [fileId] : [],
        },
      },
    ],
    files: options.withPdf
      ? [
          {
            id: fileId,
            filename: 'proposal.pdf',
            mimetype: 'application/pdf',
            href: `https://app.nutshell.com/rest/emails/${emailId}/files/${fileId}`,
            rev: 'f-1',
            createdTime: 1796320000,
            modifiedTime: 1796320000,
            deletedTime: null,
            isAvailable: true,
            links: { parent: { id: emailId } },
          },
        ]
      : [],
  }
}

function emailWebhook(leadIds: number[], eventId: number) {
  return new Request(
    `https://example.test/api/webhooks/nutshell?token=${'w'.repeat(32)}`,
    {
      method: 'POST',
      body: JSON.stringify({
        events: [
          {
            id: `${eventId}-events`,
            payloadType: 'leads',
            action: 'update',
            links: { payloads: leadIds.map((id) => `${id}-leads`) },
          },
        ],
      }),
    },
  )
}

test('skips non-platform leads, respects feature flag, and enforces cron auth', async () => {
  const { processEmailCapture } = await import(workerEntry)
  const { GET } = await import(cronEntry)

  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (100, NULL)',
  )
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)

  state.enabled = false
  expect(await processEmailCapture()).toEqual({ state: 'disabled' })
  expect(fetchMock).not.toHaveBeenCalled()

  state.enabled = true
  expect(await processEmailCapture()).toEqual({ state: 'idle' })
  expect(fetchMock).not.toHaveBeenCalled()

  expect(
    (await GET(new Request('http://localhost/api/cron/capture-emails'))).status,
  ).toBe(401)
  expect(
    (
      await GET(
        new Request('http://localhost/api/cron/capture-emails', {
          headers: { authorization: 'Bearer wrong-secret' },
        }),
      )
    ).status,
  ).toBe(401)
  const ok = await GET(
    new Request('http://localhost/api/cron/capture-emails', {
      headers: { authorization: 'Bearer test-cron-secret' },
    }),
  )
  expect(ok.status).toBe(200)
  expect(await ok.json()).toEqual({ state: 'idle' })

  state.cronSecret = null
  expect(
    (await GET(new Request('http://localhost/api/cron/capture-emails'))).status,
  ).toBe(503)
})

async function completeness(start = '-infinity', end = 'infinity') {
  return (
    await pool.query(
      readFileSync('scripts/lead-trace-completeness.sql', 'utf8'),
      [start, end],
    )
  ).rows
}

test('distinguishes missing scans from empty timelines and counts each eligible lead once', async () => {
  expect(await completeness()).toMatchObject([
    { channel: 'all', leads: 0, email_complete_pct: null },
  ])
  await pool.query(`INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at)
    VALUES (701, '2025-01-01Z'), (702, NULL), (703, '2025-02-01Z');
    INSERT INTO web_leads (lead_id,created_at,event_id,source_ids,initial_assignee,assignment_event_id)
      VALUES (701,'2025-01-01Z','70-events','{35}','2-users','71-events'),
             (702,'2025-01-02Z','72-events','{35}','2-users','73-events');
    UPDATE web_leads SET email_capture = '{"state":"idle","attempts":0,"nextAttemptAt":"2099-01-01T00:00:00Z","lastSyncedAt":"2025-01-03T00:00:00Z","paginationComplete":true,"knownEmailCount":0}';
    INSERT INTO lead_tracking_state (lead_id,version,snapshot,synced_at)
      VALUES (702,'1','{"rev":"1","description":null,"stageId":null,"stageName":null,
        "pipelineId":null,"pipelineName":null,"status":"open","isComplete":false,
        "completePipelineId":1,"completeStageId":2,"assigneeId":null,"assigneeEmail":null,
        "value":null,"currency":null,"sourceIds":[35],"createdAt":null,"closedAt":null}',
        now() - interval '25 hours')`)
  expect(await completeness('2025-01-01Z', '2025-02-01Z')).toMatchObject([
    {
      channel: 'all',
      leads: 2,
      email_unscanned: 1,
      email_empty: 1,
      email_incomplete: 0,
      email_complete_pct: 50,
      outcome_missing: 1,
      outcome_stale: 1,
      contact_unknown: 1,
      contact_not_observed: 1,
      budget_missing: 2,
    },
    { channel: 'call', leads: 1, email_unscanned: 1, transcript_missing: 1 },
    { channel: 'web', leads: 1, email_empty: 1, transcript_missing: 0 },
  ])
  await pool.query(`UPDATE web_leads SET email_capture_request_id = 'pending'`)
  expect((await completeness())[0]).toMatchObject({
    email_empty: 0,
    email_incomplete: 1,
  })
})

test('shares only channel-level outcomes even with addresses in CRM text', async () => {
  await pool.query(`INSERT INTO nutshell_leads (nutshell_lead_id,platform_created_at,intake)
    VALUES(777,'2025-01-01','{"version":1,"market":"private@example.test"}');
    INSERT INTO lead_tracking_state (lead_id,version,snapshot,synced_at)
      VALUES (777,'1','{"rev":"1","description":"Private","stageId":2,"stageName":null,
        "pipelineId":1,"pipelineName":null,"status":"won","isComplete":true,
        "completePipelineId":1,"completeStageId":2,"assigneeId":null,"assigneeEmail":null,
        "campaign":{"market":"private@example.test"},"outcome":{"description":"Private"},
        "value":null,"currency":null,"sourceIds":[],"createdAt":null,"closedAt":null}',now())`)
  const shared = async () =>
    (
      await pool.query(
        readFileSync('scripts/lead-outcomes-anonymized.sql', 'utf8'),
        ['2025-01-01', '2025-02-01'],
      )
    ).rows
  await pool.query(`INSERT INTO nutshell_leads (nutshell_lead_id,platform_created_at)
    SELECT n,'2025-01-01' FROM generate_series(778,780) n;
    INSERT INTO web_leads (lead_id,created_at,event_id,source_ids,initial_assignee,assignment_event_id)
    VALUES (800,'2025-01-01','81-events','{35}','2-users','82-events')`)
  expect(await shared()).toEqual([])
  await pool.query(
    `INSERT INTO nutshell_leads (nutshell_lead_id,platform_created_at) VALUES (781,'2025-01-01')`,
  )
  expect(await shared()).toEqual([
    {
      channel: 'call',
      leads: 5,
      won_complete: 1,
      lost: 0,
      cancelled: 0,
      open: 0,
      pending: 0,
      won_incomplete: 0,
      unobserved: 4,
    },
  ])
  expect(JSON.stringify(await completeness())).not.toMatch(/@|Private|777/)
})

async function emailSweep(contactsComplete = true) {
  const { processEmailCapture } = await import(workerEntry)
  await pool.query(`INSERT INTO "User" (id,email) VALUES ('agent','agent@example.test') ON CONFLICT DO NOTHING;
    INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (503,'2025-01-01')`)
  const message = restEmail(301, {
    subject: 'Offer',
    body: 'Rate $500',
    from: ['agent@example.test'],
    to: ['buyer@example.test'],
  })
  Object.assign(message.emails[0], {
    isEmailAutomation: false,
    sentTime: 1735776000,
  })
  const confirmed = { entityType: 'Emails', id: 301, leads: [503] }
  const disputed = { ...confirmed, leads: [503, 999] }
  const reads = vi.fn(() => Response.json(message))
  async function scan(rows: unknown[]) {
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/503-leads'))
        return Response.json({
          meta: message.meta,
          leads: [{ id: '503-leads', links: { contacts: ['1-contacts'] } }],
          contacts: contactsComplete
            ? [{ id: '1-contacts', emails: [{ value: 'buyer@example.test' }] }]
            : [],
        })
      if (url.endsWith('/json')) {
        const { page, limit } = JSON.parse(String(init?.body)).params
        return Response.json({
          result: rows.slice((page - 1) * limit, page * limit),
        })
      }
      if (url.endsWith('/301-emails')) return reads()
      throw new Error('Unexpected email fetch')
    })
    await pool.query(
      `UPDATE nutshell_leads SET email_capture=jsonb_set(email_capture,'{nextAttemptAt}','"2020-01-01T00:00:00Z"')`,
    )
    await processEmailCapture(503)
    return (await completeness())[0]
  }
  return { message, confirmed, disputed, scan, reads }
}

test.each([false, true])(
  'keeps a new webhook queued across discovery slices (original webhook: %s)',
  async (originalWebhook) => {
    const { POST } = await import('../app/api/webhooks/nutshell/route')
    const { confirmed, scan, reads } = await emailSweep()
    const activities = Array.from({ length: 2000 }, () => ({
      entityType: 'Activities',
    }))
    if (originalWebhook)
      expect((await POST(emailWebhook([503], 1))).status).toBe(202)
    expect(await scan(activities)).toMatchObject({ email_incomplete: 1 })
    expect((await POST(emailWebhook([503], 2))).status).toBe(202)
    expect(await scan([confirmed, ...activities])).toMatchObject({
      email_queued: 1,
    })
    expect(reads).not.toHaveBeenCalled()
    expect(await scan([confirmed])).toMatchObject({
      email_queued: 0,
      contact_observed: 1,
    })
    expect(reads).toHaveBeenCalledTimes(1)
  },
)

test('restarts legacy partial scans without consuming the webhook until discovery finishes', async () => {
  const { confirmed, disputed, scan, reads } = await emailSweep()
  await pool.query(
    `UPDATE nutshell_leads SET email_capture_request_id='queued', email_capture='{"state":"partial","attempts":0,"knownEmailCount":12,"nextAttemptAt":"2020-01-01T00:00:00Z","scan":{"nextPage":2,"pending":[],"paginationComplete":false,"hasGaps":false}}'`,
  )
  const rows = Array.from({ length: 2000 }, () => ({
    entityType: 'Activities',
  }))
  const pages = [
    disputed,
    ...rows.slice(1, 100),
    confirmed,
    ...rows.slice(101),
    { entityType: 'Activities' },
  ]
  expect(await scan(pages)).toMatchObject({ email_queued: 1 })
  expect(await scan(pages)).toMatchObject({
    email_queued: 0,
    email_uncertain: 1,
  })
  expect(reads).not.toHaveBeenCalled()
})

test.each([
  ['agent@example.test', [], true, true],
  ['agent@example.test', ['other@example.test'], true, false],
  ['outside@example.test', ['agent@example.test'], false, false],
  ['buyer@example.test', [], false, true],
  ['buyer@example.test', ['invalid'], false, true],
] as const)(
  'preserves unknown direction for %s to %j',
  async (from, to, automated, complete) => {
    const { message, confirmed, scan } = await emailSweep(complete)
    Object.assign(message.emails[0], { isEmailAutomation: automated })
    Object.assign(message.emails[0].links, { from: [from], to })
    await scan([confirmed])
    expect(
      (
        await pool.query(
          'SELECT communication_kind,customer_outreach FROM lead_email_versions',
        )
      ).rows,
    ).toEqual([{ communication_kind: null, customer_outreach: null }])
  },
)

test.each([true, false])(
  'refuses contradictory associations across resumed pages (disputed first: %s)',
  async (first) => {
    const { confirmed, disputed, reads, scan } = await emailSweep()
    const pages = [
      first ? disputed : confirmed,
      ...Array.from({ length: 1999 }, () => ({ entityType: 'Activities' })),
      first ? confirmed : disputed,
    ]
    await scan(pages)
    expect(reads).not.toHaveBeenCalled()
    expect(await scan(pages)).toMatchObject({
      email_uncertain: 1,
      contact_unknown: 1,
      rep_pricing_observed: 0,
    })
    expect(reads).not.toHaveBeenCalled()
  },
)

async function reviewEmail(leadId: number, decision: 'confirmed' | 'rejected') {
  const capture = createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    credentials: 'synthetic',
    encryptionKey: Buffer.alloc(32, 9),
    allowedLeadIds: [leadId],
  })
  return capture.capture({
    leadId,
    emails: [
      {
        emailId: '301-emails',
        decision,
        reviewer: 'reviewer',
        reason: 'association review',
        reviewedAt: new Date().toISOString(),
      },
    ],
  })
}

const cutoff = async () =>
  (await pool.query('SELECT clock_timestamp()::text AS cutoff')).rows[0].cutoff

const leadInsights = async (
  start: string | Date,
  end: string | Date,
  at: string | Date,
) =>
  (
    await pool.query(readFileSync('scripts/lead-insights.sql', 'utf8'), [
      start,
      end,
      at,
      1,
    ])
  ).rows

const firstLeadInsight = async (at: string) =>
  (await leadInsights('2025-01-01', '2025-02-01', at))[0]

test.each(['none', 'legacy', 'interrupted'])(
  'automatic sweeps cannot override a reviewed rejection (later capture: %s)',
  async (later) => {
    const { confirmed, disputed, scan, reads } = await emailSweep()
    await reviewEmail(503, 'rejected')
    if (later !== 'none') {
      await scan([])
      const run = await reviewEmail(503, 'confirmed')
      await pool.query(
        later === 'legacy'
          ? `UPDATE lead_capture_runs SET scope=jsonb_set(scope,'{0,reviewer}','"system:platform-lead-timeline"') WHERE id=$1`
          : `UPDATE lead_capture_runs SET state='running',ended_at=NULL WHERE id=$1`,
        [run.id],
      )
      reads.mockClear()
    }
    await scan([disputed])
    expect(await scan([confirmed])).toMatchObject({
      contact_unknown: 1,
      contact_observed: 0,
    })
    expect(reads).not.toHaveBeenCalled()
    expect(
      (await pool.query('SELECT id FROM lead_email_versions')).rowCount,
    ).toBe(later === 'none' ? 0 : 1)
    await reviewEmail(503, 'confirmed')
    expect(reads).toHaveBeenCalledTimes(1)
    await scan([disputed])
    await scan([confirmed])
    expect(reads).toHaveBeenCalledTimes(2)
  },
)

test.each(['running', 'failed'])(
  'honors scope-only rejections from %s mixed imports',
  async (state) => {
    const { confirmed, scan, reads } = await emailSweep()
    expect(await scan([confirmed])).toMatchObject({ contact_observed: 1 })
    reads.mockClear()
    const rejection = await reviewEmail(503, 'rejected')
    await pool.query(
      `UPDATE lead_capture_runs SET state=$2,ended_at=CASE WHEN $2='failed' THEN ended_at END,
    scope='[{"emailId":"302-emails","decision":"confirmed","reviewer":"human"}]'::jsonb || scope,
    manifest='[{"emailId":"302-emails","state":"listing"}]' WHERE id=$1`,
      [rejection.id, state],
    )
    expect(await scan([confirmed])).toMatchObject({
      contact_observed: 0,
      rep_pricing_observed: 0,
    })
    expect(reads).not.toHaveBeenCalled()
    expect(
      (
        await pool.query(`SELECT id FROM lead_capture_runs WHERE ended_at IS NOT NULL
    AND manifest @> '[{"emailId":"301-emails","state":"rejected"}]'`)
      ).rowCount,
    ).toBe(1)
    expect(await firstLeadInsight(await cutoff())).toMatchObject({
      human_outbound_emails: 0,
      rep_pricing_emails: 0,
    })
  },
)

test.each(['running', 'failed'])(
  'flags a %s manual recapture before its first entry without losing finalized attribution',
  async (state) => {
    const { confirmed, scan } = await emailSweep()
    expect(await scan([confirmed])).toMatchObject({ email_complete: 1 })
    const recapture = await reviewEmail(503, 'confirmed')
    await pool.query(
      `UPDATE lead_capture_runs SET state=$2, ended_at=CASE WHEN $2='failed' THEN ended_at END, manifest='[]' WHERE id=$1`,
      [recapture.id, state],
    )
    expect((await completeness())[0]).toMatchObject({
      email_incomplete: 1,
      contact_observed: 1,
      rep_pricing_observed: 1,
    })
    expect(await firstLeadInsight(await cutoff())).toMatchObject({
      human_outbound_emails: 1,
      rep_pricing_emails: 1,
    })
  },
)

test('retries completed entries in interrupted runs and restores evidence without duplicating versions', async () => {
  const { confirmed, scan, reads } = await emailSweep()
  await scan([confirmed])
  await pool.query(`UPDATE lead_capture_runs SET state='running',ended_at=NULL`)
  expect(await firstLeadInsight(await cutoff())).toMatchObject({
    human_outbound_emails: 0,
  })
  expect(await scan([confirmed])).toMatchObject({
    contact_observed: 1,
    rep_pricing_observed: 1,
    email_complete: 1,
  })
  expect(reads).toHaveBeenCalledTimes(2)
  expect(
    (await pool.query('SELECT id FROM lead_email_versions')).rowCount,
  ).toBe(1)
  expect(await firstLeadInsight(await cutoff())).toMatchObject({
    human_outbound_emails: 1,
    rep_pricing_emails: 1,
  })
})

test('uses finalization order for attribution and attempt order for in-flight gaps', async () => {
  const { confirmed, disputed, scan } = await emailSweep()
  await scan([confirmed])
  await scan([disputed])
  await scan([confirmed])
  await pool.query(
    `UPDATE lead_capture_runs SET started_at=started_at-interval '1 day' WHERE ended_at=(SELECT max(ended_at) FROM lead_capture_runs)`,
  )
  expect(await firstLeadInsight(await cutoff())).toMatchObject({
    human_outbound_emails: 1,
  })
  expect((await completeness())[0]).toMatchObject({
    contact_observed: 1,
    email_uncertain: 0,
  })
  await pool.query(
    `INSERT INTO lead_capture_runs(lead_id,scope,manifest) SELECT lead_id,scope,manifest FROM lead_capture_runs ORDER BY ended_at DESC LIMIT 1`,
  )
  expect((await completeness())[0]).toMatchObject({
    contact_observed: 1,
    email_incomplete: 1,
  })
})

test('an out-of-cohort ownership conflict suspends attribution until the conflicting claim is rejected', async () => {
  const { confirmed, scan } = await emailSweep()
  await scan([confirmed])
  const before = await cutoff()
  await pool.query(
    `INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES(504,'2025-03-01')`,
  )
  await reviewEmail(504, 'confirmed')
  const during = await cutoff()
  expect((await completeness('2025-01-01', '2025-02-01'))[0]).toMatchObject({
    contact_unknown: 1,
    email_uncertain: 1,
    rep_pricing_observed: 0,
  })
  const rejection = await reviewEmail(504, 'rejected')
  await pool.query(
    `UPDATE lead_capture_runs SET started_at=started_at-interval '1 day' WHERE id=$1`,
    [rejection.id],
  )
  expect((await completeness('2025-01-01', '2025-02-01'))[0]).toMatchObject({
    contact_observed: 1,
    email_uncertain: 0,
  })
  expect(await firstLeadInsight(before)).toMatchObject({
    human_outbound_emails: 1,
  })
  expect(await firstLeadInsight(during)).toMatchObject({
    human_outbound_emails: 0,
    rep_pricing_emails: 0,
  })
  expect(await firstLeadInsight(await cutoff())).toMatchObject({
    human_outbound_emails: 1,
  })
})

test('a stored version is not historical evidence until its run ends', async () => {
  const { confirmed, scan } = await emailSweep()
  await scan([confirmed])
  const { stored, ended } = (
    await pool.query(
      `SELECT first_observed_at::text AS stored, ended_at::text AS ended FROM lead_email_versions e JOIN lead_capture_runs r ON r.id=e.capture_run_id`,
    )
  ).rows[0]
  expect(await firstLeadInsight(stored)).toMatchObject({
    human_outbound_emails: 0,
    rep_pricing_emails: 0,
  })
  expect(await firstLeadInsight(ended)).toMatchObject({
    human_outbound_emails: 1,
    rep_pricing_emails: 1,
  })
})

test('reports follow the last observed version when content reverts', async () => {
  const { confirmed, disputed, scan, message } = await emailSweep()
  await scan([confirmed])
  await scan([disputed])
  message.emails[0].body = 'Thanks'
  await scan([confirmed])
  const middle = await cutoff()
  await scan([disputed])
  message.emails[0].body = 'Rate $500'
  expect(await scan([confirmed])).toMatchObject({ rep_pricing_observed: 1 })
  expect(await firstLeadInsight(middle)).toMatchObject({
    rep_pricing_emails: 0,
  })
  expect(await firstLeadInsight(await cutoff())).toMatchObject({
    rep_pricing_emails: 1,
  })
  expect(
    (await pool.query('SELECT id FROM lead_email_versions')).rowCount,
  ).toBe(2)
})

test('disputes suspend attribution until reconfirmation without rewriting prior reports', async () => {
  const { confirmed, disputed, scan } = await emailSweep()
  expect(await scan([confirmed])).toMatchObject({ contact_observed: 1 })
  const before = await cutoff()
  expect(await scan([disputed])).toMatchObject({
    contact_observed: 0,
    contact_unknown: 1,
    email_uncertain: 1,
    rep_pricing_observed: 0,
    email_amount_observed: 0,
  })
  const during = await cutoff()
  expect(await scan([confirmed])).toMatchObject({
    contact_observed: 1,
    email_uncertain: 0,
    rep_pricing_observed: 1,
    email_complete: 1,
  })
  expect(await firstLeadInsight(before)).toMatchObject({
    human_outbound_emails: 1,
    rep_pricing_emails: 1,
  })
  expect(await firstLeadInsight(during)).toMatchObject({
    first_email_contact_at: null,
    human_outbound_emails: 0,
    rep_pricing_emails: 0,
    email_amount_mentions: 0,
  })
  expect(await firstLeadInsight(await cutoff())).toMatchObject({
    human_outbound_emails: 1,
    rep_pricing_emails: 1,
  })
  expect(
    (await pool.query('SELECT id FROM lead_email_versions')).rowCount,
  ).toBe(1)
})

test.each([
  [undefined, 'contact_unknown'],
  [[], 'contact_unknown'],
  [['invalid'], 'contact_unknown'],
  [['agent@example.test'], 'contact_not_observed'],
  [['invalid', 'buyer@example.test'], 'contact_observed'],
] as const)('classifies recipients %j as %s', async (to, metric) => {
  const { confirmed, message, scan } = await emailSweep()
  Object.assign(message.emails[0].links, { to })
  expect(await scan([confirmed])).toMatchObject({
    email_complete: 1,
    [metric]: 1,
  })
})

test('captures verified web exchanges and measures the first human email to a linked customer', async () => {
  const { processEmailCaptureBatch } = await import(workerEntry)
  const { POST } = await import('../app/api/webhooks/nutshell/route')
  const created = 1796320000
  await pool.query(`INSERT INTO "User" (id,email) VALUES ('sales','rep@example.test');
    INSERT INTO web_leads (lead_id,created_at,enrolled_at,event_id,source_ids,initial_assignee,assignment_event_id)
      VALUES (502,to_timestamp(1796320000),to_timestamp(1796320060),'50-events','{35}','2-users','51-events')`)
  const rep = 'Rep <REP@example.test>'
  const buyer = 'buyer@client.test'
  const messages = [
    { sentTime: created - 1 },
    { failedToSend: true },
    { isEmailAutomation: true, body: 'Pricing $999' },
    { isAutomatedReply: true },
    { isEmailAutomation: null },
    { deletedTime: created + 100 },
    {
      sentTime: created + 600,
      body: 'Checking in\nOn Tuesday, Sales wrote:\nRate $2000',
    },
    { sentTime: created + 300, withPdf: true, body: 'Rate: $2,000 per month' },
    { sentTime: null },
    { from: buyer, to: rep, body: 'Our budget is $1500.' },
    { to: 'other@client.test' },
    { from: 'unknown@example.test' },
    { to: rep },
  ]
  const contacts = [
    { id: '3-contacts', emails: [{ value: null }, { value: buyer }] },
    { id: '4-contacts', emails: [{ value: 'other@client.test' }] },
  ]
  const emails = messages.map(
    ({ from = rep, to = buyer, withPdf, body, ...flags }, index) => {
      const response = restEmail(101 + index, {
        subject: 'Test',
        body: body ?? 'Private email',
        from: [from],
        to: [to],
        withPdf,
      })
      Object.assign(
        response.emails[0],
        { sentTime: created + 10, isEmailAutomation: false },
        flags,
      )
      return response
    },
  )
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = String(input)
    if (url.endsWith('/leads/502-leads'))
      return Response.json({
        meta: { instanceId: 'synthetic-account' },
        leads: [{ id: '502-leads', links: { contacts: ['3-contacts'] } }],
        contacts,
      })
    if (url.endsWith('/api/v1/json'))
      return Response.json({
        result: emails.map((_, i) => ({
          id: 101 + i,
          entityType: 'Emails',
          leads: [502],
        })),
      })
    if (url.endsWith('/files/1080-files'))
      return new Response(samplePdf, {
        headers: { 'content-type': 'application/pdf' },
      })
    const match = url.match(/emails\/(\d+)-emails$/)
    if (!match) throw new Error('Unexpected URL')
    return Response.json(emails[Number(match[1]) - 101])
  })
  expect(await (await POST(emailWebhook([502, 999], 50))).json()).toMatchObject(
    { emailCaptureScheduled: 1 },
  )
  expect(await processEmailCaptureBatch()).toMatchObject({
    state: 'completed',
    processed: 1,
    failed: 0,
  })
  const reader = createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    credentials: 'unused',
    encryptionKey: Buffer.from(encryptionKey, 'base64'),
    allowedLeadIds: [502],
  })
  const trace = await reader.read(502)
  expect(trace.emails).toHaveLength(emails.length)
  expect(await reader.original(502, trace.attachments[0].documentId!)).toEqual(
    samplePdf,
  )
  expect(await reader.emailOriginal(502, trace.emails[0].id)).toMatchObject({
    body: 'Private email',
  })
  await expect(
    reader.capture({
      leadId: 502,
      notes: [
        {
          noteId: 1,
          decision: 'confirmed',
          reviewer: 'test',
          reviewedAt: new Date().toISOString(),
          reason: 'test',
        },
      ],
    }),
  ).rejects.toThrow('Platform-created Lead')
  const start = new Date(created * 1000)
  const end = new Date((created + 3600) * 1000)
  expect(
    await leadInsights(start, end, new Date((created + 900) * 1000)),
  ).toMatchObject([
    {
      first_email_contact_at: null,
      first_customer_email_at: null,
      first_automated_email_at: null,
      rep_pricing_emails: 0,
    },
  ])
  const rows = await leadInsights(start, end, new Date(Date.now() + 1000))
  expect(rows).toMatchObject([
    {
      channel: 'web',
      first_email_contact_at: new Date((created + 300) * 1000),
      first_email_contact_seconds: 300,
      first_automated_email_at: new Date((created + 10) * 1000),
      first_customer_email_at: new Date((created + 10) * 1000),
      human_outbound_emails: 2,
      customer_emails: 1,
      rep_pricing_emails: 1,
      customer_budget_emails: 1,
      email_amount_mentions: 2,
    },
  ])
  expect(JSON.stringify(rows)).not.toMatch(/@|Private email|\$1500|\$2,000/)
  const metrics = await completeness()
  expect(metrics[0]).toMatchObject({
    leads: 1,
    contact_observed: 1,
    customer_email_observed: 1,
    automated_contact_observed: 1,
    rep_pricing_observed: 1,
    customer_budget_observed: 1,
    first_contact_uncertain: 1,
    email_complete_pct: 100,
    attachment_gap: 0,
    with_attachments: 1,
  })
  expect(JSON.stringify(metrics)).not.toMatch(
    /@|Private email|proposal.pdf|502|108-emails/,
  )
  await pool.query(`INSERT INTO lead_capture_runs (lead_id,scope,manifest,started_at,state,ended_at)
    SELECT id,'{}','[{"emailId":"108-emails","state":"attachment_listing_failed"}]',now()-interval '1 day','partial',now() - interval '1 day' FROM lead_records`)
  expect((await completeness())[0]).toMatchObject({ attachment_gap: 0 })
  await pool.query(
    `UPDATE lead_capture_runs SET started_at=clock_timestamp(),ended_at=clock_timestamp() WHERE state='partial'`,
  )
  expect((await completeness())[0]).toMatchObject({
    attachment_gap: 1,
    email_incomplete: 1,
  })
  await pool.query(`UPDATE lead_email_versions SET content_state='missing' WHERE email_id='101-emails';
    UPDATE lead_capture_runs SET manifest='[{"emailId":"108-emails","state":"completed","files":[{"state":"unavailable"}]}]' WHERE state='partial'`)
  expect((await completeness())[0]).toMatchObject({
    attachment_gap: 1,
    email_content_missing: 1,
    email_incomplete: 1,
  })
  expect(
    (
      await pool.query(
        `SELECT email_id, customer_outreach FROM lead_email_versions WHERE email_id IN ('108-emails','110-emails','111-emails') ORDER BY email_id`,
      )
    ).rows,
  ).toEqual([
    { email_id: '108-emails', customer_outreach: true },
    { email_id: '110-emails', customer_outreach: false },
    { email_id: '111-emails', customer_outreach: null },
  ])
  expect(
    (await pool.query('SELECT email_capture_request_id FROM web_leads')).rows[0]
      .email_capture_request_id,
  ).toBeNull()
  expect((await pool.query('SELECT * FROM nutshell_leads')).rowCount).toBe(0)
})

test('defers webhook email exchanges until nightly capture, isolates uncertain emails, and deduplicates', async () => {
  const { GET } = await import(cronEntry)
  const { processEmailCapture } = await import(workerEntry)
  const { POST } = await import('../app/api/webhooks/nutshell/route')
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (501, now()), (100, NULL)',
  )

  const fetchedEmailUrls: string[] = []
  let timelinePagesRequested = 0
  const page1 = Array.from({ length: 100 }, (_, i) =>
    i === 0
      ? { id: 7001, entityType: 'Emails', leads: [{ id: 501 }] }
      : { id: 9000 + i, entityType: 'Activities', leads: [{ id: 501 }] },
  )
  const page2 = [
    { id: 7002, entityType: 'Emails', leads: [{ id: 501 }] },
    { id: 7003, entityType: 'Emails', leads: [{ id: 501 }, { id: 999 }] },
    { id: 7004, entityType: 'Emails', leads: [] },
  ]

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === 'https://app.nutshell.com/rest/leads/501-leads') {
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: '501-leads' }],
        })
      }
      if (url === 'https://app.nutshell.com/api/v1/json') {
        const body = JSON.parse(String(init?.body))
        expect(body.method).toBe('findTimeline')
        timelinePagesRequested++
        return Response.json({
          result: body.params.page === 1 ? page1 : page2,
        })
      }
      if (url === 'https://app.nutshell.com/rest/emails/7001-emails') {
        fetchedEmailUrls.push(url)
        return Response.json(
          restEmail(7001, {
            subject: 'Denver billboard options',
            body: 'Attached are three I-25 boards at $4,500/4wk.',
            bodyHtml: '<p>Attached are three I-25 boards at $4,500/4wk.</p>',
            from: ['rep@example.test'],
            to: ['buyer@alpine.test'],
            withPdf: true,
          }),
        )
      }
      if (
        url ===
        'https://app.nutshell.com/rest/emails/7001-emails/files/70010-files'
      ) {
        return new Response(samplePdf, {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        })
      }
      if (url === 'https://app.nutshell.com/rest/emails/7002-emails') {
        fetchedEmailUrls.push(url)
        return Response.json(
          restEmail(7002, {
            subject: 'Re: Denver billboard options',
            body: 'Board #2 works if we can hold May 1 start.',
            from: ['buyer@alpine.test'],
            to: ['rep@example.test'],
          }),
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }),
  )

  const response = await POST(emailWebhook([501, 100, 999], 5011))
  expect(response.status).toBe(202)
  expect(await response.json()).toMatchObject({ emailCaptureScheduled: 1 })
  expect(timelinePagesRequested).toBe(0)
  expect(fetchedEmailUrls).toEqual([])
  expect(state.tasks).toHaveLength(0)
  await GET(
    new Request('https://example.test/cron', {
      headers: { authorization: 'Bearer test-cron-secret' },
    }),
  )
  expect(timelinePagesRequested).toBe(2)
  expect(fetchedEmailUrls).toEqual([
    'https://app.nutshell.com/rest/emails/7001-emails',
    'https://app.nutshell.com/rest/emails/7002-emails',
  ])

  const reader = createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    encryptionKey: Buffer.from(encryptionKey, 'base64'),
    credentials: 'unused',
    allowedLeadIds: [501],
  })
  const trace = await reader.read(501)
  expect(trace.emails.map((e) => e.emailId).sort()).toEqual([
    '7001-emails',
    '7002-emails',
  ])
  expect(trace.attachments).toHaveLength(1)
  expect(trace.attachments[0]).toMatchObject({
    emailId: '7001-emails',
    filename: 'proposal.pdf',
    state: 'captured',
  })

  const outbound = await reader.emailOriginal(501, trace.emails[0].id)
  const inbound = await reader.emailOriginal(501, trace.emails[1].id)
  const subjects = [outbound.subject, inbound.subject].sort()
  expect(subjects).toEqual([
    'Denver billboard options',
    'Re: Denver billboard options',
  ])
  const pdf = await reader.original(501, trace.attachments[0].documentId!)
  expect(pdf.equals(samplePdf)).toBe(true)

  const latestRun = trace.runs.at(-1)!
  expect(latestRun.manifest).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ emailId: '7003-emails', state: 'uncertain' }),
      expect.objectContaining({ emailId: '7004-emails', state: 'uncertain' }),
    ]),
  )

  await pool.query(
    `UPDATE nutshell_leads SET email_capture = jsonb_set(email_capture, '{nextAttemptAt}', to_jsonb($1::text)) WHERE nutshell_lead_id = 501`,
    [new Date(Date.now() - 1000).toISOString()],
  )
  fetchedEmailUrls.length = 0
  const second = await processEmailCapture(501)
  expect(second).toMatchObject({ state: 'partial', capturedEmails: 0 })
  expect(fetchedEmailUrls).toEqual([])
  expect((await completeness())[0]).toMatchObject({
    leads: 1,
    email_incomplete: 1,
    email_uncertain: 1,
    contact_unknown: 1,
  })
})

test('drains >20 uncaptured emails in bounded batches, handles concurrency, and schedules slow cadence after 30 days closed', async () => {
  const { processEmailCapture } = await import(workerEntry)
  const closedOld = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at, closed_at) VALUES (601, now(), $1)',
    [closedOld],
  )
  const timelineEmails = Array.from({ length: 23 }, (_, i) => ({
    id: 8001 + i,
    entityType: 'Emails',
    leads: [{ id: 601 }],
  }))
  const controller = new AbortController()
  let interrupt = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === 'https://app.nutshell.com/rest/leads/601-leads') {
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: '601-leads' }],
        })
      }
      if (url === 'https://app.nutshell.com/api/v1/json') {
        const body = JSON.parse(String(init?.body))
        return Response.json({
          result: body.params.page === 1 ? timelineEmails : [],
        })
      }
      const match = url.match(/\/rest\/emails\/(\d+)-emails$/)
      if (match) {
        const id = Number(match[1])
        if (interrupt && id === 8022) {
          controller.abort()
          expect(init?.signal?.aborted).toBe(true)
          throw controller.signal.reason
        }
        return Response.json(
          restEmail(id, {
            subject: `Msg ${id}`,
            body: `Body ${id}`,
            from: ['rep@example.test'],
            to: ['buyer@example.test'],
          }),
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }),
  )

  const [a, b] = await Promise.all([
    processEmailCapture(601),
    processEmailCapture(601),
  ])
  expect([a.state, b.state].sort()).toEqual(['busy', 'partial'])

  const afterBatch1 = (
    await pool.query(
      'SELECT email_capture FROM nutshell_leads WHERE nutshell_lead_id = 601',
    )
  ).rows[0].email_capture
  expect(afterBatch1.state).toBe('partial')
  expect(
    (await pool.query('SELECT count(*)::int AS n FROM lead_email_versions'))
      .rows[0].n,
  ).toBe(20)

  await pool.query(
    `UPDATE nutshell_leads SET email_capture = jsonb_set(email_capture, '{nextAttemptAt}', to_jsonb($1::text)) WHERE nutshell_lead_id = 601`,
    [new Date(Date.now() - 1000).toISOString()],
  )
  interrupt = true
  await expect(processEmailCapture(601, controller.signal)).rejects.toThrow()
  interrupt = false
  await pool.query(
    `UPDATE nutshell_leads SET email_capture = jsonb_set(email_capture, '{nextAttemptAt}', to_jsonb($1::text)) WHERE nutshell_lead_id = 601`,
    [new Date(Date.now() - 1000).toISOString()],
  )
  const batch2 = await processEmailCapture(601)
  expect(batch2).toMatchObject({ state: 'completed', capturedEmails: 2 })
  expect(
    (await pool.query('SELECT count(*)::int AS n FROM lead_email_versions'))
      .rows[0].n,
  ).toBe(23)

  const afterBatch2 = (
    await pool.query(
      'SELECT email_capture FROM nutshell_leads WHERE nutshell_lead_id = 601',
    )
  ).rows[0].email_capture
  expect(afterBatch2.state).toBe('idle')
  const delayMs = Date.parse(afterBatch2.nextAttemptAt) - Date.now()
  expect(delayMs).toBeGreaterThan(20 * 60 * 60 * 1000)
})

test('resumes beyond twenty timeline pages and restarts completed sweeps', async () => {
  const { processEmailCapture } = await import(workerEntry)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (801, now())',
  )
  const pages: number[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/801-leads'))
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: '801-leads' }],
        })
      if (url.endsWith('/json')) {
        const page = JSON.parse(String(init?.body)).params.page
        pages.push(page)
        return Response.json({
          result:
            page <= 20
              ? Array.from({ length: 100 }, (_, id) => ({
                  id,
                  entityType: 'Activities',
                }))
              : [{ id: 8801, entityType: 'Emails', leads: [801] }],
        })
      }
      return Response.json(
        restEmail(8801, {
          subject: 'Late reply',
          body: 'Please send the contract',
          from: ['buyer@example.test'],
          to: ['rep@example.test'],
        }),
      )
    }),
  )
  expect(await processEmailCapture(801)).toMatchObject({
    state: 'partial',
    capturedEmails: 0,
  })
  await pool.query(
    `UPDATE nutshell_leads SET email_capture = jsonb_set(email_capture, '{nextAttemptAt}', to_jsonb('2000-01-01T00:00:00Z'::text))`,
  )
  expect(await processEmailCapture(801)).toMatchObject({
    state: 'completed',
    capturedEmails: 1,
  })
  expect(pages).toEqual(Array.from({ length: 21 }, (_, i) => i + 1))
  await pool.query(
    `UPDATE nutshell_leads SET email_capture = jsonb_set(email_capture, '{nextAttemptAt}', to_jsonb('2000-01-01T00:00:00Z'::text))`,
  )
  await processEmailCapture(801)
  expect(pages[21]).toBe(1)
})

test('checkpoints discovery before interrupted email reads and resumes without repeating discovery', async () => {
  const { processEmailCapture } = await import(workerEntry)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (811, now())',
  )
  const controller = new AbortController()
  let timelineReads = 0
  let interrupt = true
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith('/811-leads'))
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: '811-leads' }],
        })
      if (url.endsWith('/json')) {
        timelineReads++
        return Response.json({
          result: [{ id: 8811, entityType: 'Emails', leads: [811] }],
        })
      }
      if (interrupt) {
        const saved = (
          await pool.query(
            'SELECT email_capture FROM nutshell_leads WHERE nutshell_lead_id=811',
          )
        ).rows[0].email_capture
        expect(saved.scan.pending).toEqual([
          expect.objectContaining({ emailId: '8811-emails' }),
        ])
        controller.abort()
        throw controller.signal.reason
      }
      return Response.json(
        restEmail(8811, {
          subject: 'Approval',
          body: 'Proceed with the agreement',
          from: ['buyer@example.test'],
          to: ['rep@example.test'],
        }),
      )
    }),
  )
  await expect(processEmailCapture(811, controller.signal)).rejects.toThrow()
  interrupt = false
  await pool.query(
    `UPDATE nutshell_leads SET email_capture=jsonb_set(email_capture,'{nextAttemptAt}',to_jsonb('2000-01-01T00:00:00Z'::text))`,
  )
  expect(await processEmailCapture(811)).toMatchObject({
    state: 'completed',
    capturedEmails: 1,
  })
  expect(timelineReads).toBe(1)
})

test('retains malformed email associations as uncertain and refuses an unidentifiable email row', async () => {
  const { processEmailCapture } = await import(workerEntry)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (812, now())',
  )
  let malformedId = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      if (String(input).endsWith('/812-leads'))
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: '812-leads' }],
        })
      return Response.json({
        result: [
          malformedId
            ? { entityType: 'Emails', id: 'invalid' }
            : { entityType: 'Emails', id: 8812, leads: 'invalid' },
        ],
      })
    }),
  )
  expect(await processEmailCapture(812)).toMatchObject({
    state: 'partial',
    capturedEmails: 0,
  })
  const manifest = (await pool.query('SELECT manifest FROM lead_capture_runs'))
    .rows[0].manifest
  expect(manifest).toContainEqual(
    expect.objectContaining({ emailId: '8812-emails', state: 'uncertain' }),
  )
  expect(
    (await pool.query('SELECT count(*)::int AS n FROM lead_email_versions'))
      .rows[0].n,
  ).toBe(0)
  malformedId = true
  await pool.query(
    `UPDATE nutshell_leads SET email_capture=jsonb_set(email_capture,'{nextAttemptAt}',to_jsonb('2000-01-01T00:00:00Z'::text))`,
  )
  await expect(processEmailCapture(812)).rejects.toThrow(
    'Malformed timeline email',
  )
  expect(
    (await pool.query('SELECT email_capture FROM nutshell_leads')).rows[0]
      .email_capture.state,
  ).toBe('partial')
})

test('cron prioritizes live scans over historical enrollment and continues past an upstream failure', async () => {
  const { GET } = await import(cronEntry)
  await pool.query(
    `INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (901, now()), (902, now()), (903, now());
     INSERT INTO lead_tracking_inbox (key, lead_id, processed_at) VALUES ('backfill:pilot:901', 901, now())`,
  )
  const seen: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = String(input)
      const id = url.match(/(90[123])-leads$/)?.[1]
      if (id) {
        seen.push(id)
        if (id === '902') return new Response(null, { status: 503 })
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: `${id}-leads` }],
        })
      }
      return Response.json({ result: [] })
    }),
  )
  const response = await GET(
    new Request('http://localhost/api/cron/capture-emails', {
      headers: { authorization: 'Bearer test-cron-secret' },
    }),
  )
  expect(response.status).toBe(200)
  expect(seen.at(-1)).toBe('901')
  expect(seen.sort()).toEqual(['901', '902', '903'])
  expect(await response.json()).toMatchObject({ processed: 3, failed: 1 })
  seen.length = 0
  await pool.query(`UPDATE nutshell_leads SET email_capture =
      '{"state":"partial","attempts":0,"paginationComplete":false,"nextAttemptAt":"2020-01-01T00:00:00Z","scan":{"version":2,"nextPage":2,"pending":[],"paginationComplete":false,"hasGaps":false}}'
      WHERE nutshell_lead_id = 901;
    UPDATE nutshell_leads SET email_capture = email_capture || '{"nextAttemptAt":"2020-01-02T00:00:00Z"}' WHERE nutshell_lead_id = 903`)
  const { processEmailCaptureBatch } = await import(workerEntry)
  await processEmailCaptureBatch()
  expect(seen).toEqual(['903', '901'])
  seen.length = 0
  await pool.query(`UPDATE nutshell_leads SET email_capture = email_capture ||
      '{"state":"partial","paginationComplete":false,"nextAttemptAt":"2020-01-01T00:00:00Z","scan":{"version":2,"nextPage":3,"pending":[],"paginationComplete":false,"hasGaps":false}}'
      WHERE nutshell_lead_id = 901;
    INSERT INTO lead_discovery_state(cutoff,upper_bound,window_start,api_cooldown_until) VALUES(now(),now(),now(),now()+interval '5 minutes')`)
  try {
    await processEmailCaptureBatch()
    expect(seen).toEqual(['901'])
  } finally {
    await pool.query('DELETE FROM lead_discovery_state')
  }
})

test('backs off on upstream failure and refuses mismatched Nutshell account', async () => {
  const { processEmailCapture } = await import(workerEntry)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (701, now())',
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        meta: { instanceId: 'wrong-account' },
        leads: [{ id: '701-leads' }],
      }),
    ),
  )

  await expect(processEmailCapture(701)).rejects.toThrow()
  const stored = (
    await pool.query(
      'SELECT email_capture FROM nutshell_leads WHERE nutshell_lead_id = 701',
    )
  ).rows[0].email_capture
  expect(stored.state).toBe('partial')
  expect(stored.attempts).toBe(1)
  expect(
    (await pool.query('SELECT count(*)::int AS n FROM lead_email_versions'))
      .rows[0].n,
  ).toBe(0)
})

test.each([
  { closed: false, recover: false },
  { closed: true, recover: false },
  { closed: false, recover: true },
])(
  'captures a new webhook reply during cooldown: %j',
  async ({ closed, recover }) => {
    const { processEmailCapture } = await import(workerEntry)
    const { POST } = await import('../app/api/webhooks/nutshell/route')
    const { GET } = await import(cronEntry)
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at, closed_at) VALUES (951, now(), $1)',
      [closed ? new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) : null],
    )
    const messages = [8951]
    const originals = new Map([
      [
        8951,
        restEmail(8951, {
          subject: 'Proposal',
          body: 'Proposal attached',
          from: ['rep@example.test'],
          to: ['client@example.test'],
        }),
      ],
      [
        8952,
        restEmail(8952, {
          subject: 'Re: Proposal',
          body: 'Client: Please reserve board two.',
          from: ['client@example.test'],
          to: ['rep@example.test'],
        }),
      ],
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        const leadId = url.match(/\/(\d+)-leads$/)?.[1]
        if (leadId)
          return Response.json({
            meta: { instanceId: 'synthetic-account' },
            leads: [{ id: `${leadId}-leads` }],
          })
        if (url.endsWith('/json'))
          return Response.json({
            result: (JSON.parse(String(init?.body)).params.query.id === 951
              ? messages
              : []
            ).map((id: number) => ({
              id,
              entityType: 'Emails',
              leads: [951],
            })),
          })
        const id = Number(url.match(/\/(\d+)-emails$/)?.[1])
        return Response.json(originals.get(id))
      }),
    )
    expect(await processEmailCapture(951)).toMatchObject({
      state: 'completed',
      capturedEmails: 1,
    })
    expect(await processEmailCapture(951)).toEqual({ state: 'idle' })
    messages.push(8952)
    const requested = recover ? [946, 947, 948, 949, 950, 951] : [951]
    if (recover)
      await pool.query(
        `INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at, email_capture)
       SELECT id, now(), $1::jsonb FROM unnest(ARRAY[946,947,948,949,950]) id`,
        [
          JSON.stringify({
            state: 'idle',
            attempts: 0,
            nextAttemptAt: new Date(Date.now() + 3600000).toISOString(),
          }),
        ],
      )
    expect((await POST(emailWebhook(requested, 9511))).status).toBe(202)
    expect(state.tasks).toHaveLength(0)
    expect(
      await (
        await GET(
          new Request('https://example.test/cron', {
            headers: { authorization: 'Bearer test-cron-secret' },
          }),
        )
      ).json(),
    ).toMatchObject({ processed: requested.length, failed: 0 })
    const reader = createAttachmentCapture({
      pool,
      accountId: 'synthetic-account',
      credentials: 'unused',
      encryptionKey: Buffer.from(encryptionKey, 'base64'),
      allowedLeadIds: [951],
    })
    const trace = await reader.read(951)
    expect(trace.emails.map((email) => email.emailId).sort()).toEqual([
      '8951-emails',
      '8952-emails',
    ])
    const reply = trace.emails.find((email) => email.emailId === '8952-emails')!
    expect((await reader.emailOriginal(951, reply.id)).body).toBe(
      'Client: Please reserve board two.',
    )
    expect(await processEmailCapture(951)).toEqual({ state: 'idle' })
  },
)

test('preserves a webhook request arriving during an active capture for a follow-up sweep', async () => {
  const { processEmailCapture } = await import(workerEntry)
  const { POST } = await import('../app/api/webhooks/nutshell/route')
  const { GET } = await import(cronEntry)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (952, now())',
  )
  const messages = [8953]
  let entered!: () => void
  let release!: () => void
  const reading = new Promise<void>((resolve) => {
    entered = resolve
  })
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  let timelineReads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith('/952-leads'))
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: '952-leads' }],
        })
      if (url.endsWith('/json')) {
        const result = messages.map((id) => ({
          id,
          entityType: 'Emails',
          leads: [952],
        }))
        if (++timelineReads === 1) {
          entered()
          await paused
        }
        return Response.json({ result })
      }
      const id = Number(url.match(/\/(\d+)-emails$/)?.[1])
      return Response.json(
        restEmail(id, {
          subject: 'Reply',
          body: `Full message ${id}`,
          from: ['client@example.test'],
          to: ['rep@example.test'],
        }),
      )
    }),
  )
  expect((await POST(emailWebhook([952], 9520))).status).toBe(202)
  const first = processEmailCapture(952)
  await reading
  messages.push(8954)
  try {
    expect((await POST(emailWebhook([952], 9521))).status).toBe(202)
    for (const task of state.tasks) await task()
    expect(timelineReads).toBe(1)
  } finally {
    release()
  }
  expect(await first).toMatchObject({ state: 'completed', capturedEmails: 1 })
  expect(
    await (
      await GET(
        new Request('https://example.test/cron', {
          headers: { authorization: 'Bearer test-cron-secret' },
        }),
      )
    ).json(),
  ).toMatchObject({ processed: 1 })
  expect(
    (
      await pool.query(
        'SELECT email_id FROM lead_email_versions ORDER BY email_id',
      )
    ).rows,
  ).toEqual([{ email_id: '8953-emails' }, { email_id: '8954-emails' }])
  expect(await processEmailCapture(952)).toEqual({ state: 'idle' })
})

test('webhook requests preserve failure backoff and remain recoverable afterward', async () => {
  const { processEmailCapture } = await import(workerEntry)
  const { POST } = await import('../app/api/webhooks/nutshell/route')
  const { GET } = await import(cronEntry)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (953, now())',
  )
  const failedRead = vi.fn(async () => new Response(null, { status: 503 }))
  vi.stubGlobal('fetch', failedRead)
  await expect(processEmailCapture(953)).rejects.toThrow()
  expect((await POST(emailWebhook([953], 9531))).status).toBe(202)
  for (const task of state.tasks) await task()
  expect(failedRead).toHaveBeenCalledOnce()
  expect(
    await (
      await GET(
        new Request('https://example.test/cron', {
          headers: { authorization: 'Bearer test-cron-secret' },
        }),
      )
    ).json(),
  ).toEqual({ state: 'idle' })
  await pool.query(
    `UPDATE nutshell_leads SET email_capture=jsonb_set(email_capture,'{nextAttemptAt}',to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE nutshell_lead_id=953`,
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) =>
      String(input).endsWith('/953-leads')
        ? Response.json({
            meta: { instanceId: 'synthetic-account' },
            leads: [{ id: '953-leads' }],
          })
        : Response.json({ result: [] }),
    ),
  )
  expect(await processEmailCapture(953)).toEqual({
    state: 'idle',
    capturedEmails: 0,
  })
})
