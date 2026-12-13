import {
  afterAll,
  beforeAll,
  beforeEach,
  afterEach,
  expect,
  it,
  vi,
} from 'vitest'
import { NextRequest } from 'next/server'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { createAttachmentCapture } from '@/lib/lead-attachment-capture'
import { upsertNutshellLead } from '@/lib/dal'
import { signMarketReceipt } from '@/lib/market-receipt'

vi.mock('server-only', () => ({}))

const enabled = process.env.BILLBOARD_ATTACHMENT_TEST === '1'
const test = it.skipIf(!enabled)
let pool: Pool
let directory: string
let started = false
const actor = vi.hoisted(() => ({ id: 'rep', dbUnavailable: false }))
vi.mock('@/db', () => ({
  getDb: async () => {
    if (actor.dbUnavailable) throw new Error('Database unavailable')
    return drizzle(pool)
  },
  getPgPool: async () => pool,
}))
const background = vi.hoisted(() => ({
  tasks: [] as (() => Promise<unknown>)[],
  enabled: false,
}))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => background.tasks.push(task),
}))

vi.mock('@/lib/auth', () => ({
  getSession: async () => ({
    userId: actor.id,
    email: 'rep@example.test',
    sessionStartedAt: 123,
  }),
}))
vi.mock('@/lib/config', () => ({
  serverConfig: {
    nutshell: { requireApiKey: () => 'test-only' },
    auth: { jwtSecret: 'test-secret-that-is-long-enough-for-hs256-signing' },
    transcriptCapture: {
      get enabled() {
        return background.enabled
      },
      accountId: 'synthetic-account',
      encryptionKey: Buffer.alloc(32, 7).toString('base64'),
    },
    leadNotifications: { integrationEmail: 'rep@example.test' },
    cron: { secret: 'test-cron-secret' },
  },
  isMissingConfig: () => false,
  configErrorResponseBody: () => ({}),
}))
import { POST } from './route'
import { POST as recover } from '../recover-note/route'
import { GET as retryCapture } from '../../cron/capture-transcripts/route'

beforeAll(async () => {
  if (!enabled) return
  const root = resolve('.amp/in/orb-backup')
  mkdirSync(root, { recursive: true })
  directory = mkdtempSync(`${root}/note-delivery-pg-`)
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
      "-h 127.0.0.1 -p 54344 -k ''",
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  pool = new Pool({
    host: '127.0.0.1',
    port: 54344,
    user: 'postgres',
    database: 'postgres',
  })
  await pool.query('CREATE EXTENSION vector')
  for (const migration of readMigrationFiles({ migrationsFolder: 'drizzle' }))
    for (const sql of migration.sql) await pool.query(sql)
  await pool.query(
    `INSERT INTO "User" (id, email) VALUES ('rep','rep@example.test')`,
  )
}, 30000)

beforeEach(async () => {
  if (enabled) {
    await pool.query('TRUNCATE lead_records CASCADE')
    await pool.query('TRUNCATE nutshell_leads CASCADE')
  }
})

afterAll(async () => {
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
      stdio: 'pipe',
    })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  actor.id = 'rep'
  actor.dbUnavailable = false
  background.enabled = false
  background.tasks.length = 0
})

function transcriptFixture(leadId: unknown = 42) {
  background.enabled = true
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const source = {
    text: '',
    unavailable: false,
    accessStatus: 503,
    changed: false,
    rejectNote: false,
    written: false,
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      if (String(url).endsWith('/rest/leads/42-leads')) {
        if (source.unavailable)
          return new Response(null, { status: source.accessStatus })
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: '42-leads' }],
        })
      }
      const { method, params } = JSON.parse(init.body)
      if (method === 'newNote') {
        source.text = params.note
        if (source.rejectNote)
          return Response.json({ error: { message: 'Rejected' } })
        source.written = true
      }
      const results: Record<string, unknown> = {
        findUsers: [{ id: 1, emails: ['rep@example.test'] }],
        searchUniversal: { accounts: [{ id: 2, name: 'Alpine Dental' }] },
        newContact: { id: 3 },
        newSource: { id: 4 },
        newLead: { id: leadId },
        newNote: { id: 77 },
        getLead: {
          id: 42,
          notes: source.written
            ? [
                {
                  id: 77,
                  entityType: 'Notes',
                  note: source.changed
                    ? 'Replaced with a summary.'
                    : source.text,
                  noteMarkup: '**Full source markup**',
                  noteHtml: '<p>Full source HTML</p>',
                  rev: 'original',
                  user: { id: 1 },
                  createdTime: '2026-12-03T10:00:00Z',
                },
              ]
            : [],
        },
      }
      return Response.json({ result: results[method] ?? [] })
    }),
  )
  return source
}

const sampleTranscript =
  'Client: Budget is $8,500.\nRep: I will send three locations.\nClient: Email the signed agreement to María.'
const submitTranscript = (transcript = sampleTranscript, intake = {}) =>
  POST(
    new NextRequest('http://localhost/api/nutshell/create-lead', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Rep',
        entityName: 'Alpine Dental',
        phone: '3035550100',
        email: 'client@example.test',
        transcript,
        ...intake,
      }),
    }),
  )

const denver = {
  id: '54382cb9-e289-4d9b-8f50-ab5fe439c972',
  primary: true,
  city: 'Denver',
  state: 'CO',
  area: '',
  requestedAt: '2026-12-03T09:45:00Z',
  status: 'pending',
}

test('saves the original intake and unpriced target without copying private evidence', async () => {
  transcriptFixture()
  const response = await submitTranscript(sampleTranscript, {
    targetCity: 'Denver',
    state: 'CO',
    businessName: 'Dentistry',
    typeName: 'Est. B2C',
    leadType: 'Availer',
    campaignLength: ['3 months', '6 months'],
    budget: '$2,000 - $3,000 per month',
    ballpark: '$0',
    hasMediaExperience: false,
    notes: 'private details',
    createdByUserId: 'other',
    marketInquiries: [denver],
  })
  expect(response.status).toBe(200)
  const { rows } = await pool.query(`SELECT created_by_user_id, intake, inquiry
    FROM nutshell_leads l JOIN lead_market_inquiries m ON m.lead_id=l.id
    WHERE nutshell_lead_id=42`)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    created_by_user_id: 'rep',
    inquiry: denver,
    intake: {
      version: 1,
      advertiserCategory: 'Dentistry',
      leadIntent: 'Availer',
      advertiserType: 'Est. B2C',
      duration: '3 months, 6 months',
      otherAdvertising: 'false',
      budgetSource: 'explicit',
      budget: {
        text: '$2,000 - $3,000 per month',
        low: '2000',
        high: '3000',
        period: 'month',
      },
      rateEstimate: { text: '$0', low: '0', high: '0' },
    },
  })
  expect(JSON.stringify(rows)).not.toMatch(
    /private details|client@example|3035550100|Alpine Dental|María/,
  )
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toMatch(
    /private details|client@example|3035550100|María/,
  )
})

const draft = { targetCity: 'Denver', state: 'CO', marketInquiries: [denver] }

test.each(
  [true, [42], '4.2e1', '42.0', 0, -1, 2147483648].map((id) => ({ id })),
)('treats malformed Nutshell API ID $id as unconfirmed', async ({ id }) => {
  transcriptFixture(id)
  const response = await submitTranscript('', draft)
  expect(response.status).toBe(502)
  expect((await response.json()).error).toMatch(/check nutshell/i)
  expect((await pool.query('SELECT id FROM nutshell_leads')).rows).toEqual([])
})

test('blocks replay of even one previously submitted UUID before CRM writes', async () => {
  transcriptFixture('42')
  const initial = await submitTranscript('', { ...draft, leadType: '' })
  expect(await initial.json()).toMatchObject({ leadId: 42, captureGap: false })
  vi.mocked(fetch).mockClear()
  const replay = await submitTranscript('', {
    ...draft,
    marketInquiries: [
      { ...denver, id: crypto.randomUUID() },
      { ...denver, primary: false },
    ],
  })
  expect(replay.status).toBe(409)
  expect((await replay.json()).error).toMatch(/check nutshell/i)
  expect(fetch).not.toHaveBeenCalled()
})

test('fails closed when the database cannot check submitted UUIDs', async () => {
  transcriptFixture()
  actor.dbUnavailable = true
  const response = await submitTranscript('', draft)
  expect(response.status).toBe(503)
  expect((await response.json()).error).toMatch(/try again/i)
  expect(fetch).not.toHaveBeenCalled()
})

test('persists campaign details for each requested market', async () => {
  transcriptFixture()
  const primary = {
    ...denver,
    startMonth: '2027-01',
    campaignLength: ['3 months'],
    boardType: 'Digital',
  }
  const other = {
    ...denver,
    id: crypto.randomUUID(),
    primary: false,
    city: 'Boulder',
    startMonth: '2027-05',
    campaignLength: ['6 months'],
    boardType: 'Static',
  }
  const response = await submitTranscript('', {
    ...draft,
    marketInquiries: [primary, other],
  })
  expect(response.status).toBe(200)
  const { rows } = await pool.query('SELECT inquiry FROM lead_market_inquiries')
  expect(rows).toEqual(
    expect.arrayContaining([{ inquiry: primary }, { inquiry: other }]),
  )
})

test('rejects an unknown lead intent before CRM writes', async () => {
  transcriptFixture()
  expect((await submitTranscript('', { leadType: 'Dentistry' })).status).toBe(
    400,
  )
  expect(fetch).not.toHaveBeenCalled()
})

test('saves the signed price even when the catalog changes before submission', async () => {
  transcriptFixture()
  const pricing = {
    locationId: 98,
    city: 'Denver',
    state: 'CO',
    market: 'Denver Metro',
    target: 'Denver, CO',
    matchPrecision: 'city_state' as const,
    lookedUpAt: denver.requestedAt,
    source: 'four_week' as const,
    ranges: [
      {
        label: '4-Week Range',
        text: '$1,000 - $3,000',
        low: '1000',
        high: '3000',
        currency: 'USD',
        period: 'four_week' as const,
      },
    ],
  }
  const receipt = await signMarketReceipt(
    { userId: actor.id, sessionStartedAt: 123 },
    denver,
    pricing,
  )
  await pool.query(
    `INSERT INTO billboard_locations(id,city,state,four_week_range) VALUES(98,'Denver','CO','$9,000 - $10,000')`,
  )
  const response = await submitTranscript('', {
    targetCity: 'Denver',
    state: 'CO',
    marketInquiries: [{ ...denver, status: 'available', receipt }],
  })
  expect(await response.json()).toMatchObject({ leadId: 42, captureGap: false })
  await pool.query(`DELETE FROM billboard_locations WHERE id=98`)
  const { rows } = await pool.query(
    `SELECT inquiry->'pricing' AS pricing FROM lead_market_inquiries`,
  )
  expect(rows).toEqual([{ pricing }])
})

test.each(
  [
    [denver, denver],
    [{ ...denver, city: 'Pueblo' }],
    [{ ...denver, status: 'available', receipt: 'forged' }],
    [{ ...denver, pricing: { low: '1' } }],
    [{ ...denver, campaignLength: [123] }],
  ].map((marketInquiries) => ({ marketInquiries })),
)(
  'rejects invalid inquiry data before any CRM request: %j',
  async ({ marketInquiries }) => {
    transcriptFixture()
    const response = await submitTranscript('', {
      targetCity: 'Denver',
      state: 'CO',
      marketInquiries,
    })
    expect(response.status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
  },
)

test('does not retry a lead creation with an uncertain outcome', async () => {
  transcriptFixture()
  const rpc = globalThis.fetch
  let attempts = 0
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    if (JSON.parse(String(init?.body)).method === 'newLead') {
      attempts++
      throw new Error('lost response')
    }
    return rpc(url, init)
  })
  const response = await submitTranscript()
  expect(attempts).toBe(1)
  expect(response.status).toBe(502)
  expect((await response.json()).error).toMatch(/check nutshell/i)
})

const savedEvidence = () =>
  createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    credentials: 'synthetic',
    encryptionKey: Buffer.alloc(32, 7),
    allowedLeadIds: [42],
  })
const cronRequest = () =>
  new Request('http://localhost/api/cron/capture-transcripts', {
    headers: { authorization: 'Bearer test-cron-secret' },
  })

test.each([
  'Billboard Source offers a range of advertising options, including bulletin, poster, and digital billboard formats. Our out-of-home (OOH) solutions ensure maximum impressions and daily effective circulation (DEC). Choose from static bulletins, vinyl displays, trivision, and LED options to suit your advertising needs.',
  'Billboard Source offers various advertising options, including bulletin, poster, digital billboard, static bulletin, and LED.',
])(
  'omits promotional boilerplate from the delivered transcript: %s',
  async (boilerplate) => {
    const source = transcriptFixture()
    const spoken = 'Caller: What is the CPM for a digital billboard in Denver?'
    const response = await submitTranscript(
      `Caller: ${boilerplate}\n\n${spoken}`,
    )
    expect(response.status).toBe(200)
    expect(source.text.split('--- CALL TRANSCRIPT ---')[1]?.trim()).toBe(spoken)
  },
)

test('keeps a spoken budget separate from Ballpark without copying the conversation', async () => {
  transcriptFixture()
  await submitTranscript(
    'Sales Rep: Budget is $9,000.\nCaller: Our budget is $2,500 per month. Email me at private@example.test.',
    { ballpark: '$3,000' },
  )
  const { rows } = await pool.query('SELECT intake FROM nutshell_leads')
  expect(rows[0].intake).toMatchObject({
    budgetSource: 'conversation',
    budget: { text: '$2,500 per month', low: '2500', period: 'month' },
    rateEstimate: { low: '3000' },
  })
  expect(JSON.stringify(rows)).not.toMatch(/private|9000|9,000/)
})

test('discards unrelated form text without hiding a clear spoken budget', async () => {
  transcriptFixture()
  await submitTranscript('Caller: I can spend $2,500 per month.', {
    budget: 'call private@example.test',
    ballpark: '$900, email private@example.test',
  })
  const { rows } = await pool.query('SELECT intake FROM nutshell_leads')
  expect(rows[0].intake).toMatchObject({
    budgetSource: 'conversation',
    budget: { low: '2500', currency: 'USD', period: 'month' },
  })
  expect(JSON.stringify(rows)).not.toContain('private')
})

test('keeps Ballpark as an estimate when the caller gives no budget', async () => {
  transcriptFixture()
  await submitTranscript(
    'Sales Rep: Is your budget $9,000?\nCaller: What does $4,000 get me?',
    { ballpark: '$0' },
  )
  const { rows } = await pool.query('SELECT intake FROM nutshell_leads')
  expect(rows[0].intake).not.toHaveProperty('budget')
  expect(rows[0].intake.rateEstimate.low).toBe('0')
})

test('preserves real speech beside boilerplate and legitimate advertising discussions', async () => {
  const source = transcriptFixture()
  const spoken = 'Caller: My budget is $8,500 for Denver.'
  const formats =
    'Sales Rep: Billboard Source offers bulletin, poster, digital billboard, static bulletin, and LED. Which format do you want?'
  await submitTranscript(
    [
      `${spoken} Billboard Source offers various advertising options, including bulletin, poster, digital billboard, static bulletin, and LED. Please email me the rates.`,
      formats,
    ].join('\n'),
  )
  expect(source.text.split('--- CALL TRANSCRIPT ---')[1]?.trim()).toBe(
    `${spoken} Please email me the rates.\n${formats}`,
  )
})

test('rechecks delivered notes without replacing originals or delivery provenance', async () => {
  const source = transcriptFixture()
  await submitTranscript('Caller: I need a board near Denver.')
  for (const task of background.tasks.splice(0)) await task()
  const capture = savedEvidence()
  const original = (await capture.read(42)).notes[0]
  const originalText = source.text
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 86400001)
  await retryCapture(cronRequest())
  expect((await capture.read(42)).notes).toHaveLength(1)
  expect((await capture.read(42)).runs).toHaveLength(2)
  vi.setSystemTime(Date.now() + 86400001)
  source.text += '\nCaller: My budget changed.'
  await retryCapture(cronRequest())
  const revised = await capture.read(42)
  expect(revised.notes).toHaveLength(2)
  expect(revised.notes[0].id).toBe(original.id)
  expect(await capture.noteOriginal(42, original.id)).toMatchObject({
    note: originalText,
  })
  expect(revised.notes[1].contentKind).toBe('unknown')
  expect(await capture.coverage(42)).toMatchObject({
    expectedSources: {
      transcriptNote: { deliveryState: 'verified', retained: true },
    },
    notes: {
      counts: { uniqueSources: 1, versions: 2, attempts: 3 },
      needsInvestigation: true,
      sources: [
        { state: 'source_changed', lastSuccessfulAt: new Date().toISOString() },
      ],
    },
  })
  vi.setSystemTime(Date.now() + 60001)
  source.changed = true
  await retryCapture(cronRequest())
  expect(await capture.coverage(42)).toMatchObject({
    notes: {
      sources: [
        { quality: { limitation: 'not_assessed', distinctLabels: null } },
      ],
    },
  })
  vi.setSystemTime(Date.now() + 120001)
  source.changed = false
  source.text = originalText
  await retryCapture(cronRequest())
  expect((await capture.read(42)).notes).toHaveLength(3)
  expect(await capture.coverage(42)).toMatchObject({
    notes: {
      sources: [
        {
          state: 'retained',
          quality: {
            noteVersionId: original.id,
            limitation: 'single_label_observed',
          },
        },
      ],
    },
  })
})

test('reserves the shared transcript slot for initial capture before older rechecks', async () => {
  transcriptFixture()
  await submitTranscript()
  for (const task of background.tasks.splice(0)) await task()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 86400001)
  await pool.query(
    `INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at, note_delivery, transcript_capture)
    SELECT 43, platform_created_at, note_delivery || '{"noteId":88}'::jsonb,
      jsonb_build_object('state','pending','attempts',0,'nextAttemptAt',$1::text)
    FROM nutshell_leads WHERE nutshell_lead_id = 42`,
    [new Date().toISOString()],
  )
  const provider = fetch
  const requests: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      requests.push(String(url))
      if (String(url).endsWith('/43-leads'))
        return new Response(null, { status: 503 })
      return provider(url, init)
    }),
  )
  await retryCapture(cronRequest())
  expect(requests).toEqual(['https://app.nutshell.com/rest/leads/43-leads'])
  expect((await savedEvidence().read(42)).runs).toHaveLength(1)
  await retryCapture(cronRequest())
  expect((await savedEvidence().read(42)).runs).toHaveLength(2)
})

test('a stale revision worker cannot replace a newer lease', async () => {
  transcriptFixture()
  await submitTranscript()
  for (const task of background.tasks.splice(0)) await task()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 86400001)
  const provider = fetch
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      if (String(url).endsWith('/42-leads'))
        await pool.query(
          `UPDATE nutshell_leads SET transcript_capture = transcript_capture ||
        jsonb_build_object('attempts', 100, 'nextAttemptAt', $1::text)`,
          [new Date(Date.now() + 120000).toISOString()],
        )
      return provider(url, init)
    }),
  )
  await retryCapture(cronRequest())
  expect(await savedEvidence().coverage(42)).toMatchObject({
    expectedSources: {
      transcriptNote: { captureState: 'running', consecutiveAttempts: 100 },
    },
  })
  expect(await (await retryCapture(cronRequest())).json()).toEqual({
    state: 'idle',
  })
  expect((await savedEvidence().read(42)).notes).toHaveLength(1)
})

test.each(['unavailable', 'denied', 'missing', 'interrupted'] as const)(
  'recovers a %s revision check without losing retained evidence',
  async (failure) => {
    const source = transcriptFixture()
    await submitTranscript()
    for (const task of background.tasks.splice(0)) await task()
    const capture = savedEvidence()
    const before = await capture.coverage(42)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 86400001)
    if (failure === 'interrupted') {
      await pool.query(
        `UPDATE nutshell_leads SET transcript_capture =
        transcript_capture || jsonb_build_object('state', 'running', 'recheck', true, 'nextAttemptAt', $1::text)`,
        [new Date(Date.now() + 120000).toISOString()],
      )
    } else {
      source.unavailable = failure === 'unavailable' || failure === 'denied'
      source.accessStatus = failure === 'denied' ? 403 : 503
      source.written = failure !== 'missing'
      await retryCapture(cronRequest())
      const gap = await capture.coverage(42)
      expect(gap.notes.checks).toMatchObject({
        lastWorkerAttemptedAt: new Date().toISOString(),
      })
      expect(gap.notes.checks.lastSuccessfulAt).toBe(
        before.notes.checks.lastSuccessfulAt,
      )
      expect(gap.notes.checks.freshness).toBe('stale')
      expect(gap.notes.needsRetry).toBe(true)
      expect(gap.notes.counts.retained).toBe(1)
      expect(gap.notes.counts.deleted).toBe(0)
      if (failure === 'denied') expect(gap.notes.counts.inaccessible).toBe(1)
    }
    expect(await (await retryCapture(cronRequest())).json()).toEqual({
      state: 'idle',
    })
    source.unavailable = false
    source.written = true
    vi.setSystemTime(Date.now() + 180000)
    await Promise.all([
      retryCapture(cronRequest()),
      retryCapture(cronRequest()),
    ])
    const after = await capture.read(42)
    expect(after.notes).toHaveLength(1)
    expect(after.runs).toHaveLength(failure === 'interrupted' ? 2 : 3)
    expect(await capture.coverage(42)).toMatchObject({
      expectedSources: {
        transcriptNote: { captureState: 'captured', consecutiveAttempts: 0 },
      },
      notes: { needsRetry: false, checks: { freshness: 'fresh' } },
    })
  },
)

test.each([
  ['Caller: I need a board.', 'single_label_observed', 1],
  ['I need a board. Can you help?', 'no_recognized_labels', 0],
  ['Caller: I need a board.\nRep: I can help.', 'multiple_labels_observed', 2],
] as const)(
  'reports conservative quality for %s',
  async (transcript, limitation, labels) => {
    transcriptFixture()
    await submitTranscript(transcript)
    for (const task of background.tasks.splice(0)) await task()
    const capture = savedEvidence()
    const version = (await capture.read(42)).notes[0]
    expect(await capture.coverage(42)).toMatchObject({
      notes: {
        sources: [
          {
            quality: {
              noteVersionId: version.id,
              method: 'recognized-line-labels-v1',
              limitation,
              distinctLabels: labels,
              completeness: 'unknown',
              speakerIdentities: 'unknown',
            },
          },
        ],
      },
    })
  },
)

test('omits prompt echoes while preserving spoken billboard terms in the Nutshell note', async () => {
  const source = transcriptFixture()
  const glossary =
    'terms include Billboard Source, Nutshell, bulletin, poster, digital billboard, static bulletin, out-of-home, OOH, CPM, impressions, DEC, daily effective circulation, vinyl, trivision, and LED'
  const spoken = 'Caller: What is the CPM for a digital billboard?'
  await submitTranscript(
    [
      `Sales Rep: A sales call about billboard advertising. ${glossary}`,
      spoken,
      `Sales Rep: ${glossary}.`,
    ].join('\n'),
  )
  expect(source.text.split('--- CALL TRANSCRIPT ---')[1]?.trim()).toBe(spoken)
})

test.each([false, true])(
  'automatically retains the full verified transcript note (sync inserted first: %s)',
  async (syncFirst) => {
    const source = transcriptFixture()
    if (syncFirst) await upsertNutshellLead({ nutshellLeadId: 42, status: 0 })
    const response = await submitTranscript()
    expect(await response.json()).toMatchObject({
      success: true,
      leadId: 42,
      noteDelivery: { state: 'verified', noteId: 77 },
    })
    for (const task of background.tasks.splice(0)) await task()
    const capture = savedEvidence()
    const evidence = await capture.read(42)
    expect(evidence.notes).toHaveLength(1)
    expect(evidence.notes[0]).toMatchObject({
      noteId: 77,
      contentKind: 'contains_transcript',
      sourceAuthorId: 1,
      sourceRevision: 'original',
      sourceCreatedAt: '2026-12-03T10:00:00.000Z',
    })
    expect(await capture.noteOriginal(42, evidence.notes[0].id)).toEqual({
      note: source.text,
      noteMarkup: '**Full source markup**',
      noteHtml: '<p>Full source HTML</p>',
    })
    expect(source.text).toContain(sampleTranscript)
    expect(evidence.emails).toEqual([])
    // A later ordinary sync must not remove ownership or reset completed capture.
    await upsertNutshellLead({ nutshellLeadId: 42, status: 1 })
    const recovery = await recover(
      new Request('http://localhost/api/nutshell/recover-note', {
        method: 'POST',
        body: JSON.stringify({ leadId: 42, text: source.text }),
      }),
    )
    expect(recovery.status).toBe(200)
    expect(await recovery.json()).toMatchObject({
      noteDelivery: { state: 'verified', noteId: 77 },
    })
    for (const task of background.tasks.splice(0)) await task()
    expect(await (await retryCapture(cronRequest())).json()).toEqual({
      state: 'idle',
    })
    expect((await capture.read(42)).runs).toHaveLength(evidence.runs.length)
  },
)

test.each(['unavailable', 'changed', 'interrupted'] as const)(
  'retries %s capture without duplicating evidence or changing verified delivery',
  async (failure) => {
    const source = transcriptFixture()
    await submitTranscript()
    if (failure !== 'interrupted') {
      source[failure] = true
      for (const task of background.tasks.splice(0)) await task()
    } else background.tasks.length = 0
    const capture = savedEvidence()
    const before = await capture.read(42)
    expect(before.notes).toHaveLength(failure === 'changed' ? 1 : 0)
    if (failure === 'changed') {
      expect(before.runs[0]).toMatchObject({
        state: 'partial',
        manifest: [{ noteId: 77, state: 'source_changed' }],
      })
      expect(before.notes[0].contentKind).toBe('unknown')
    }
    source.unavailable = false
    source.changed = false
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 180_000)
    const results = await Promise.all([
      retryCapture(cronRequest()),
      retryCapture(cronRequest()),
    ])
    expect(results.every((r) => r.status === 200)).toBe(true)
    const after = await capture.read(42)
    expect(after.notes).toHaveLength(failure === 'changed' ? 2 : 1)
    expect(
      after.notes.filter((n) => n.contentKind === 'contains_transcript'),
    ).toHaveLength(1)
    expect(await (await retryCapture(cronRequest())).json()).toEqual({
      state: 'idle',
    })
    const recovery = await recover(
      new Request('http://localhost/api/nutshell/recover-note', {
        method: 'POST',
        body: JSON.stringify({ leadId: 42, text: source.text }),
      }),
    )
    expect(await recovery.json()).toMatchObject({
      noteDelivery: { state: 'verified', noteId: 77 },
    })
    for (const task of background.tasks.splice(0)) await task()
    expect((await capture.read(42)).runs).toHaveLength(after.runs.length)
  },
)

test('does not capture without a transcript, platform provenance, or cron authorization', async () => {
  transcriptFixture()
  await submitTranscript('')
  expect(await (await retryCapture(cronRequest())).json()).toEqual({
    state: 'idle',
  })
  expect((await savedEvidence().read(42)).notes).toEqual([])
  await pool.query('TRUNCATE nutshell_leads CASCADE')
  await submitTranscript()
  background.tasks.length = 0
  expect(
    (
      await retryCapture(
        new Request('http://localhost/api/cron/capture-transcripts'),
      )
    ).status,
  ).toBe(401)
  expect((await savedEvidence().read(42)).notes).toEqual([])
  background.enabled = false
  expect(await (await retryCapture(cronRequest())).json()).toEqual({
    state: 'disabled',
  })
  background.enabled = true
  await pool.query(
    'UPDATE nutshell_leads SET platform_created_at = NULL, intake = NULL',
  )
  expect(await (await retryCapture(cronRequest())).json()).toEqual({
    state: 'idle',
  })
  await pool.query(
    'UPDATE nutshell_leads SET platform_created_at = now(), transcript_capture = NULL',
  )
  expect(await (await retryCapture(cronRequest())).json()).toEqual({
    state: 'idle',
  })
})

test('automatically captures after note recovery, but not before delivery is verified', async () => {
  const source = transcriptFixture()
  source.rejectNote = true
  const result = await (await submitTranscript()).json()
  expect(result.noteDelivery.state).toBe('rejected')
  expect(await (await retryCapture(cronRequest())).json()).toEqual({
    state: 'idle',
  })
  expect((await savedEvidence().read(42)).notes).toEqual([])
  source.rejectNote = false
  const response = await recover(
    new Request('http://localhost/api/nutshell/recover-note', {
      method: 'POST',
      body: JSON.stringify(result.noteRecovery),
    }),
  )
  expect(await response.json()).toMatchObject({
    noteDelivery: { state: 'verified' },
  })
  for (const task of background.tasks.splice(0)) await task()
  const evidence = await savedEvidence().read(42)
  expect(evidence.notes).toHaveLength(1)
  expect(
    await savedEvidence().noteOriginal(42, evidence.notes[0].id),
  ).toMatchObject({ note: source.text })
})

test('reports a rejected transcript note separately from successful lead creation', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'newNote')
        return Response.json({ error: { message: 'Rejected' } })
      const results: Record<string, unknown> = {
        findUsers: [{ id: 1, emails: ['rep@example.test'] }],
        searchUniversal: { accounts: [{ id: 2, name: 'Alpine Dental' }] },
        newContact: { id: 3 },
        newSource: { id: 4 },
        newLead: { id: 42 },
        getLead: { id: 42, notes: [] },
      }
      return Response.json({ result: results[method] ?? [] })
    }),
  )
  const response = await POST(
    new NextRequest('http://localhost/api/nutshell/create-lead', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Rep',
        entityName: 'Alpine Dental',
        phone: '3035550100',
        email: 'client@example.test',
        transcript: 'Caller: I need a board near Denver.',
      }),
    }),
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    success: true,
    leadId: 42,
    noteDelivery: { state: 'rejected', noteId: null },
    noteRecovery: {
      leadId: 42,
      text: expect.stringContaining('--- CALL TRANSCRIPT ---'),
    },
  })
  // The returned new lead is eligible even when its note delivery needs recovery.
  const capture = createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    credentials: 'synthetic',
    encryptionKey: Buffer.alloc(32, 7),
    allowedLeadIds: [42],
  })
  await expect(capture.read(42)).resolves.toMatchObject({ notes: [] })
})

test.each([
  'success',
  'lost-response',
  'rejected',
  'invisible',
  'changed-text',
] as const)(
  'reconciles %s against the existing lead without duplicating uncertain writes',
  async (failure) => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let notes: { id: number; note: string }[] = []
    let creations = 0
    let leads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const { method, params } = JSON.parse(init.body)
        if (method === 'newNote') {
          creations++
          if (creations === 1 && failure === 'rejected')
            return Response.json({ error: { message: 'Rejected' } })
          notes =
            failure === 'invisible'
              ? []
              : [
                  {
                    id: 77,
                    note:
                      failure === 'changed-text'
                        ? 'Different text'
                        : params.note,
                  },
                ]
          if (
            creations === 1 &&
            ['lost-response', 'invisible'].includes(failure)
          )
            throw new Error('Response lost after write')
          return Response.json({ result: { id: 77 } })
        }
        if (method === 'newLead') leads++
        const results: Record<string, unknown> = {
          findUsers: [{ id: 1, emails: ['rep@example.test'] }],
          searchUniversal: { accounts: [{ id: 2, name: 'Alpine Dental' }] },
          newContact: { id: 3 },
          newSource: { id: 4 },
          newLead: { id: 42 },
          getLead: { id: 42, notes },
          findStagesets: [],
          searchByEmail: { contacts: [] },
        }
        expect(method in results).toBe(true)
        return Response.json({ result: results[method] })
      }),
    )
    const created = await POST(
      new NextRequest('http://localhost/api/nutshell/create-lead', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Rep',
          entityName: 'Alpine Dental',
          phone: '3035550100',
          email: 'client@example.test',
          transcript: 'Caller: $4,000 if available.',
        }),
      }),
    )
    const { noteRecovery, noteDelivery } = await created.json()
    expect(noteDelivery.state).toBe(
      failure === 'success'
        ? 'verified'
        : failure === 'rejected'
          ? 'rejected'
          : 'unknown',
    )
    const original = noteRecovery ?? { leadId: 42, text: notes[0].note }
    const request = (body = original) =>
      new Request('http://localhost/api/nutshell/recover-note', {
        method: 'POST',
        body: JSON.stringify(body),
      })
    expect(
      (await recover(request({ ...original, text: 'Changed transcript' })))
        .status,
    ).toBe(403)
    expect((await recover(request({ ...original, leadId: 43 }))).status).toBe(
      403,
    )
    actor.id = 'another-rep'
    expect((await recover(request())).status).toBe(403)
    actor.id = 'rep'
    const responses = await Promise.all([
      recover(request()),
      recover(request()),
    ])
    const expectedState =
      failure === 'invisible' || failure === 'changed-text'
        ? 'unknown'
        : 'verified'
    const results = await Promise.all(
      responses.map((response) => response.json()),
    )
    expect(
      results.some((result) => result.noteDelivery?.state === expectedState),
    ).toBe(true)
    expect(await (await recover(request())).json()).toMatchObject({
      leadId: 42,
      noteDelivery: {
        state: expectedState,
        noteId: failure === 'invisible' ? null : 77,
      },
    })
    expect(leads).toBe(1)
    expect(creations).toBe(failure === 'rejected' ? 2 : 1)
  },
)

test('returns 409 and does not schedule capture when note_delivery changes concurrently before recovery persists', async () => {
  background.enabled = true
  const noteText = '--- CALL TRANSCRIPT ---\nCaller: $4,000 if available.'
  const hash = (await import('@/lib/nutshell-notes')).noteHash(noteText)
  await pool.query(
    `INSERT INTO nutshell_leads (nutshell_lead_id, created_by_user_id, platform_created_at, note_delivery, transcript_capture)
     VALUES (42, 'rep', now(), $1::jsonb, $2::jsonb)`,
    [
      JSON.stringify({
        state: 'unknown',
        noteId: null,
        contentHash: hash,
        checkedAt: '2026-12-03T00:00:00.000Z',
      }),
      JSON.stringify({
        state: 'pending',
        attempts: 0,
        nextAttemptAt: '2026-12-03T00:00:00.000Z',
      }),
    ],
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const { method } = JSON.parse(String(init?.body))
      expect(method).toBe('getLead')
      // Simulate a concurrent non-verified write winning before finishLeadNoteRetry runs.
      await pool.query(
        `UPDATE nutshell_leads SET note_delivery = $1::jsonb WHERE nutshell_lead_id = 42`,
        [
          JSON.stringify({
            state: 'attempting',
            noteId: null,
            contentHash: hash,
            checkedAt: '2026-12-03T00:00:05.000Z',
          }),
        ],
      )
      return Response.json({
        result: { id: 42, notes: [{ id: 77, note: noteText }] },
      })
    }),
  )
  const response = await recover(
    new Request('http://localhost/api/nutshell/recover-note', {
      method: 'POST',
      body: JSON.stringify({ leadId: 42, text: noteText }),
    }),
  )
  expect(response.status).toBe(409)
  expect(background.tasks).toHaveLength(0)
  const stored = (
    await pool.query(
      'SELECT note_delivery FROM nutshell_leads WHERE nutshell_lead_id = 42',
    )
  ).rows[0].note_delivery
  expect(stored.state).toBe('attempting')
})

test('omits noteRecovery when local persistence fails after the preflight', async () => {
  const log = vi.spyOn(console, 'error')
  try {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const { method } = JSON.parse(String(init?.body))
        if (method === 'newLead') actor.dbUnavailable = true
        const results: Record<string, unknown> = {
          findUsers: [{ id: 1, emails: ['rep@example.test'] }],
          searchUniversal: { accounts: [{ id: 2, name: 'Alpine Dental' }] },
          newContact: { id: 3 },
          newSource: { id: 4 },
          newLead: { id: 42 },
          findStagesets: [],
          searchByEmail: { contacts: [] },
        }
        expect(method in results).toBe(true)
        return Response.json({ result: results[method] })
      }),
    )
    const response = await POST(
      new NextRequest('http://localhost/api/nutshell/create-lead', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Rep',
          entityName: 'Alpine Dental',
          phone: '3035550100',
          email: 'client@example.test',
          transcript: 'Caller: $4,000 if available.',
          ...draft,
        }),
      }),
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.leadId).toBe(42)
    expect(body.noteDelivery?.state).toBe('unknown')
    expect(body.noteRecovery).toBeUndefined()
    expect(body.captureGap).toBe(true)
    expect(log).toHaveBeenCalledWith('Lead intake capture failed', {
      nutshellLeadId: 42,
    })
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /client@|3035550100|4,000/,
    )
  } finally {
    log.mockRestore()
    actor.dbUnavailable = false
  }
})
