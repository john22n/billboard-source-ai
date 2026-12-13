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
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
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

const state = vi.hoisted(() => ({
  enabled: true,
  accountId: 'synthetic-account' as string | null,
  encryptionKey: Buffer.alloc(32, 9).toString('base64') as string | null,
  cronSecret: 'test-cron-secret' as string | null,
  tasks: [] as (() => Promise<unknown>)[],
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
    'TRUNCATE lead_records, nutshell_leads RESTART IDENTITY CASCADE',
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

afterAll(async () => {
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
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

test('captures full platform email exchanges from webhook post-response work, isolates uncertain emails, and deduplicates', async () => {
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
    // Shared across two leads -> must be recorded as uncertain, not copied into confirmed emails.
    { id: 7003, entityType: 'Emails', leads: [{ id: 501 }, { id: 999 }] },
    // Missing direct lead link -> must be recorded as uncertain.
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
  for (const task of state.tasks) await task()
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

  // Verify uncertain emails were logged in run manifest without entering lead_email_versions.
  const latestRun = trace.runs.at(-1)!
  const manifest = latestRun.manifest as Array<{
    emailId?: string
    state: string
  }>
  expect(manifest).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ emailId: '7003-emails', state: 'uncertain' }),
      expect.objectContaining({ emailId: '7004-emails', state: 'uncertain' }),
    ]),
  )

  // A due sweep rechecks retained sources while unchanged originals deduplicate.
  await pool.query(
    `UPDATE nutshell_leads SET email_capture = jsonb_set(email_capture, '{nextAttemptAt}', to_jsonb($1::text)) WHERE nutshell_lead_id = 501`,
    [new Date(Date.now() - 1000).toISOString()],
  )
  fetchedEmailUrls.length = 0
  const second = await processEmailCapture(501)
  expect(second).toMatchObject({ state: 'partial', capturedEmails: 2 })
  expect(fetchedEmailUrls).toHaveLength(2)
  const rechecked = await reader.read(501)
  expect(rechecked.emails).toEqual(trace.emails)
  expect(rechecked.attachments).toEqual(trace.attachments)
  expect((await reader.coverage(501)).emails.counts).toMatchObject({
    uniqueSources: 4,
    versions: 2,
    attempts: 8,
  })
})

test('rechecks edits, access loss, explicit deletion and changed associations without losing originals', async () => {
  const { processEmailCapture } = await import(workerEntry)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (502, now())',
  )
  const reader = createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    encryptionKey: Buffer.from(encryptionKey, 'base64'),
    credentials: 'synthetic',
    allowedLeadIds: [502],
  })
  let mode = 'initial'
  let emailReads = 0
  const revisedPdf = Buffer.from(
    '%PDF-1.4\nRevised synthetic proposal\n%%EOF\n',
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith('/502-leads'))
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: '502-leads' }],
        })
      if (url.endsWith('/json'))
        return Response.json({
          result: [
            {
              id: 7011,
              entityType: 'Emails',
              leads: mode === 'shared' ? [502, 999] : [502],
            },
          ],
        })
      if (url.endsWith('-files'))
        return new Response(mode === 'initial' ? samplePdf : revisedPdf, {
          headers: { 'content-type': 'application/pdf' },
        })
      emailReads++
      const accessStatus = new Map([
        ['denied', 403],
        ['not-found', 404],
      ]).get(mode)
      if (accessStatus) return new Response(null, { status: accessStatus })
      const detail = restEmail(7011, {
        subject: 'Proposal',
        body: mode === 'initial' ? 'Original terms' : 'Revised terms',
        from: ['rep@example.test'],
        to: ['buyer@example.test'],
        withPdf: true,
      })
      return Response.json(
        mode === 'deleted'
          ? {
              ...detail,
              emails: [{ ...detail.emails[0], deletedTime: 1796320100 }],
              files: [{ ...detail.files[0], deletedTime: 1796320100 }],
            }
          : detail,
      )
    }),
  )
  async function sweep(next: string) {
    mode = next
    await pool.query(
      `UPDATE nutshell_leads SET email_capture=jsonb_set(email_capture,'{nextAttemptAt}',to_jsonb('2000-01-01T00:00:00Z'::text))`,
    )
    return processEmailCapture(502)
  }
  await processEmailCapture(502)
  const initial = await reader.read(502)
  await sweep('edited')
  const edited = await reader.read(502)
  expect(edited.emails).toHaveLength(2)
  expect(edited.attachments).toHaveLength(2)
  expect(edited.emails[0]).toEqual(initial.emails[0])
  expect(await reader.emailOriginal(502, initial.emails[0].id)).toMatchObject({
    body: 'Original terms',
  })
  expect(
    await reader.original(502, initial.attachments[0].documentId!),
  ).toEqual(samplePdf)
  expect(await reader.original(502, edited.attachments[1].documentId!)).toEqual(
    revisedPdf,
  )
  const checked = (await reader.coverage(502)).emails.sources[0]
  expect(checked.lastSuccessfulAt).toEqual(expect.any(String))
  expect(edited.runs.at(-1)!.manifest).toEqual([
    expect.objectContaining({
      attemptedAt: checked.lastAttemptedAt,
      checkedAt: checked.lastSuccessfulAt,
      files: [
        expect.objectContaining({
          attemptedAt: expect.any(String),
          checkedAt: expect.any(String),
        }),
      ],
    }),
  ])
  for (const failure of ['denied', 'not-found']) {
    await sweep(failure)
    const report = await reader.coverage(502)
    expect(report.emails.sources[0]).toMatchObject({
      state: 'inaccessible',
      retained: true,
      versions: 2,
      lastSuccessfulAt: checked.lastSuccessfulAt,
    })
    expect(report.emails.counts).toMatchObject({ deleted: 0, inaccessible: 1 })
  }
  await sweep('deleted')
  const deleted = await reader.coverage(502)
  expect(deleted.emails.sources[0]).toMatchObject({
    state: 'deleted',
    retained: true,
    versions: 3,
  })
  expect(deleted.attachments.sources[0]).toMatchObject({
    state: 'deleted',
    retained: true,
  })
  expect(deleted.emails.counts.deleted).toBe(1)
  const readsBeforeShared = emailReads
  await sweep('shared')
  expect(emailReads).toBe(readsBeforeShared)
  expect((await reader.coverage(502)).emails.sources[0].state).toBe('ambiguous')
  expect((await reader.coverage(502)).attachments.sources[0].state).toBe(
    'ambiguous',
  )
  await sweep('recovered')
  const recovered = await reader.coverage(502)
  expect(recovered.emails.sources[0]).toMatchObject({
    state: 'retained',
    versions: 3,
    attempts: 7,
  })
  expect(recovered.attachments.sources[0]).toMatchObject({
    state: 'retained',
    versions: 3,
  })
  expect((await reader.read(502)).emails[0]).toEqual(initial.emails[0])
})

test.each([0, -60_000])(
  'prioritizes new and failed emails before bounded rechecks across interruption (app clock offset %i ms)',
  async (offset) => {
    const { processEmailCapture } = await import(workerEntry)
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (503, now())',
    )
    const reader = createAttachmentCapture({
      pool,
      accountId: 'synthetic-account',
      encryptionKey: Buffer.from(encryptionKey, 'base64'),
      credentials: 'synthetic',
      allowedLeadIds: [503],
    })
    let count = 20
    let interrupt = false
    const controller = new AbortController()
    const reads: number[] = []
    let timelineReads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.endsWith('/503-leads'))
          return Response.json({
            meta: { instanceId: 'synthetic-account' },
            leads: [{ id: '503-leads' }],
          })
        if (url.endsWith('/json')) {
          timelineReads++
          return Response.json({
            result: Array.from({ length: count }, (_, i) => ({
              id: 7100 + i,
              entityType: 'Emails',
              leads: [503],
            })),
          })
        }
        const id = Number(url.match(/\/(\d+)-emails$/)?.[1])
        reads.push(id)
        if (interrupt && id === 7101) {
          controller.abort()
          throw controller.signal.reason
        }
        return Response.json(
          restEmail(id, {
            subject: 'Synthetic',
            body: 'Exact original',
            from: ['rep@example.test'],
            to: ['buyer@example.test'],
          }),
        )
      }),
    )
    async function due() {
      await pool.query(
        `UPDATE nutshell_leads SET email_capture=jsonb_set(email_capture,'{nextAttemptAt}',to_jsonb('2000-01-01T00:00:00Z'::text))`,
      )
      reads.length = 0
    }
    await processEmailCapture(503)
    const original = await reader.read(503)
    count = 40
    await due()
    interrupt = true
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + offset })
    try {
      await expect(
        processEmailCapture(503, controller.signal),
      ).rejects.toThrow()
    } finally {
      vi.useRealTimers()
    }
    // Fifteen new messages are retained before any old source spends the budget.
    expect(reads).toEqual([
      ...Array.from({ length: 15 }, (_, i) => 7120 + i),
      7100,
      7101,
    ])
    interrupt = false
    await due()
    await processEmailCapture(503)
    expect(timelineReads).toBe(2)
    // 7100 succeeded this sweep. 7101 failed after an older success, so retry
    // it with new sources without spending one of the five recheck slots.
    expect(reads).toEqual([
      7101,
      ...Array.from({ length: 5 }, (_, i) => 7135 + i),
      7102,
      7103,
      7104,
      7105,
      7106,
    ])
    for (let slice = 0; slice < 3; slice++) {
      await due()
      await processEmailCapture(503)
      expect(reads.length).toBeLessThanOrEqual(5)
    }
    const report = await reader.coverage(503)
    expect(report.emails.counts).toMatchObject({
      uniqueSources: 40,
      versions: 40,
    })
    expect(report.emails.discovery).toMatchObject({
      paginationComplete: true,
      observedEmailCount: 40,
    })
    expect((await reader.read(503)).emails.slice(0, 20)).toEqual(
      original.emails,
    )
  },
)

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

  // Force next batch due and drain the remaining 3 emails.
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
  // Closed >30 days ago -> next refresh scheduled ~24 hours out (>20h).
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

test('cron drains multiple due leads and continues past an upstream failure', async () => {
  const { GET } = await import(cronEntry)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (901, now()), (902, now()), (903, now())',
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
  expect(seen.sort()).toEqual(['901', '902', '903'])
  expect(await response.json()).toMatchObject({ processed: 3, failed: 1 })
})

test('coverage distinguishes failed discovery from a successful empty provider-visible sweep', async () => {
  const { processEmailCapture } = await import(workerEntry)
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (701, now())',
  )
  const reader = createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    encryptionKey: Buffer.from(encryptionKey, 'base64'),
    credentials: 'synthetic',
    allowedLeadIds: [701],
  })
  expect((await reader.coverage(701)).emails.discovery.state).toBe(
    'never_checked',
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 })),
  )
  await expect(processEmailCapture(701)).rejects.toThrow()
  const failed = await reader.coverage(701)
  expect(failed.emails.discovery.state).toBe('attempted_without_success')
  expect(failed.emails.discovery.sweepCompletedAt).toBeNull()
  expect(failed.emails.checks.lastAttemptedAt).toEqual(expect.any(String))
  expect(failed.emails.checks.lastSuccessfulAt).toBeNull()
  expect(failed.emails.checks.freshness).toBe('unknown')
  expect(failed.emails.consecutiveWorkerAttempts).toBe(1)
  await pool.query(
    `UPDATE nutshell_leads SET email_capture = jsonb_set(email_capture, '{nextAttemptAt}', '"2020-01-01T00:00:00Z"') WHERE nutshell_lead_id = 701`,
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.includes('/rest/leads/')
        ? Response.json({
            meta: { instanceId: 'synthetic-account' },
            leads: [{ id: '701-leads' }],
          })
        : Response.json({ result: [] }),
    ),
  )
  await processEmailCapture(701)
  const empty = await reader.coverage(701)
  expect(empty.emails.discovery).toMatchObject({
    state: 'checked_empty',
    completeMailbox: false,
    observedEmailCount: 0,
  })
  expect(empty.emails.discovery.sweepCompletedAt).toEqual(expect.any(String))
  expect(empty.emails.counts).toMatchObject({ uniqueSources: 0, versions: 0 })
  expect(empty.emails.checks.freshness).toBe('fresh')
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
    // Recovery must also honor a durably accepted event if post-response work is lost.
    if (recover) {
      expect(
        await (
          await GET(
            new Request('https://example.test/cron', {
              headers: { authorization: 'Bearer test-cron-secret' },
            }),
          )
        ).json(),
      ).toMatchObject({ processed: 6, failed: 0 })
    } else {
      for (const task of state.tasks) await task()
    }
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
