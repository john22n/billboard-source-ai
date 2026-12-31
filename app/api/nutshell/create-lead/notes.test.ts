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
import { processEmailCapture } from '@/lib/lead-email-capture'
import { upsertNutshellLead } from '@/lib/dal'
import { signMarketReceipt } from '@/lib/market-receipt'
import { createLiveCallTranscription } from '@/packages/call-transcription/live'
import {
  finalizeTwilioTranscriptions,
  readTwilioSnapshot,
  recordTwilioEvent,
} from '@/packages/call-transcription/server'

const sentences = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []))
vi.mock('server-only', () => ({}))
vi.mock('twilio', () => ({
  default: () => ({
    intelligence: {
      v2: {
        transcripts: (sid: string) => ({
          fetch: async () => ({
            sid,
            accountSid: 'ACtest',
            serviceSid: 'GAservice',
            status: 'completed',
            channel: {
              participants: [
                { channel_participant: 1, role: 'Agent' },
                { channel_participant: 2, role: 'Customer' },
              ],
            },
          }),
          sentences: { list: sentences },
        }),
      },
    },
  }),
}))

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
  tasks: new Array<() => Promise<unknown>>(),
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
    twilio: {
      accountSid: 'ACtest',
      intelligenceServiceSid: 'GAservice',
      requireAccountCredentials: () => ({ accountSid: 'ACtest' }),
    },
    nutshell: { requireApiKey: () => 'test-only' },
    auth: { jwtSecret: 'test-secret-that-is-long-enough-for-hs256-signing' },
    emailCapture: {
      enabled: true,
      accountId: 'synthetic-account',
      encryptionKey: Buffer.alloc(32, 7).toString('base64'),
    },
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
import { GET as deliver } from '../../cron/deliver-transcripts/route'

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
    await pool.query(`DELETE FROM call_transcription_sessions;
      DELETE FROM lead_records;
      DELETE FROM lead_market_inquiries;
      DELETE FROM nutshell_leads`)
  }
})

afterAll(async () => {
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'smart', '-w', 'stop'], {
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
    changed: false,
    rejectNote: false,
    loseNoteResponse: false,
    loseLeadResponse: false,
    failPersistence: false,
    reads: new Array<number>(),
    written: false,
    leads: 0,
    noteTargets: new Array<number>(),
    fields: {} as Record<string, string>,
  }
  function createLead(fields: Record<string, string>) {
    source.fields = fields
    source.leads++
    if (source.loseLeadResponse) throw new Error('Response lost')
    if (source.failPersistence) actor.dbUnavailable = true
  }
  function readLead(id: number) {
    source.reads.push(id)
    if (source.unavailable) throw new Error('CRM offline')
  }
  function createNote(id: number, text: string) {
    source.noteTargets.push(id)
    source.text = text
    if (source.rejectNote)
      return Response.json({ error: { message: 'Rejected' } })
    source.written = true
    if (source.loseNoteResponse) throw new Error('Response lost')
    return Response.json({ result: { id: 77 } })
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      if (String(url).endsWith('/rest/leads/42-leads')) {
        if (source.unavailable) return new Response(null, { status: 503 })
        return Response.json({
          meta: { instanceId: 'synthetic-account' },
          leads: [{ id: '42-leads' }],
        })
      }
      const { method, params } = JSON.parse(init.body)
      if (method === 'newLead') createLead(params.lead.customFields)
      if (method === 'getLead') readLead(params.leadId)
      if (method === 'newNote') return createNote(params.entity.id, params.note)
      const results: Record<string, unknown> = {
        findUsers: [{ id: 1, emails: ['rep@example.test'] }],
        searchUniversal: { accounts: [{ id: 2, name: 'Alpine Dental' }] },
        newContact: { id: 3 },
        newSource: { id: 4 },
        newLead: { id: leadId },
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
  const source = transcriptFixture()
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
  expect(source.fields).toMatchObject({
    Budget: '$2,000 - $3,000 per month',
    'Rate Estimate': '$0',
  })
  expect(source.fields).not.toHaveProperty("ADV's Budget")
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

async function disconnectedCall(
  id: string,
  complete = false,
  dialogue?: string[],
) {
  await pool.query(
    `INSERT INTO call_transcription_sessions
    (session_id, account_sid, parent_call_sid, leg_sid, task_sid, worker_sid, owner_id, inbound_speaker, transcription_sid, disconnected_at, next_attempt_at, recovery_attempts)
    VALUES ($1,'ACtest','parent'||$1,'leg'||$1,'task'||$1,'WKrep','rep','agent','GT'||$1,now(),now(),5)`,
    [id],
  )
  const lines = dialogue ?? [
    'Welcome to Billboard Source.',
    id === 'WRtwo' ? 'Next caller in Boston.' : 'Denver please.',
    'For how long?',
    'Three months.',
    'Yes.',
    'Actually $7,500.',
    'I will send the revised proposal.',
  ]
  const events = ['', ...lines, ...(complete ? [''] : [])].entries().toArray()
  if (dialogue) events.push(...events.splice(-2, 1))
  for (const [index, text] of events) await sendEvent(id, index, text)
}

async function sendEvent(id: string, index: number, text: string) {
  const kind = index === 0 ? 'started' : text ? 'content' : 'stopped'
  const form = new FormData()
  for (const [key, value] of Object.entries({
    AccountSid: 'ACtest',
    CallSid: `leg${id}`,
    TranscriptionSid: `GT${id}`,
    SequenceId: String(index + 1),
    Timestamp: new Date(1800000000000 + index * 1000).toISOString(),
    TranscriptionEvent: `transcription-${kind}`,
    Final: 'true',
    Track: !text
      ? 'both_tracks'
      : [1, 3, 7].includes(index)
        ? 'inbound_track'
        : 'outbound_track',
    TranscriptionData: JSON.stringify({ transcript: text }),
  }))
    form.set(key, value)
  expect(await recordTwilioEvent(id, form)).toBe(true)
}

test('rejects another rep’s session and unknown sessions before CRM access', async () => {
  transcriptFixture()
  await disconnectedCall('WRone')
  actor.id = 'other'
  for (const transcriptionSessionId of ['WRone', 'forged', '']) {
    const result = await submitTranscript('Caller: forged', {
      transcriptionSessionId,
    })
    expect(result.status).toBe(403)
  }
  expect(fetch).not.toHaveBeenCalled()
})

async function runDelivery(status = 200) {
  const response = await deliver(
    new Request('http://localhost/api/cron/deliver-transcripts', {
      headers: { authorization: 'Bearer test-cron-secret' },
    }),
  )
  expect(response.status).toBe(status)
}

async function redeliver() {
  await pool.query(
    `UPDATE call_transcription_sessions SET delivery_updated_at=now()-interval '1 hour'`,
  )
  await Promise.all([runDelivery(), runDelivery()])
}

async function liveSubmission() {
  await disconnectedCall('WRone', true)
  await finalizeTwilioTranscriptions()
  return submitTranscript('', { transcriptionSessionId: 'WRone', ...draft })
}

test.each([false, true])(
  'the dashboard and one verified note agree on late speech (interrupted: %s)',
  async (interrupted) => {
    const crm = transcriptFixture()
    const first = 'J-A-Y, L.E.D. billboards, $5,000,'
    const last = '$5,000. Actually $7,500.'
    const fragments: [number, string, number, number][] = [
      [1, 'Welcome.', 0, 1],
      [2, first, 1, 2],
      [2, last, 2, 3],
    ]
    if (interrupted) fragments.push([1, 'Yes.', 1.5, 2.1])
    sentences.mockResolvedValueOnce(
      fragments.map(
        ([mediaChannel, transcript, start, end], sentenceIndex) => ({
          sid: `GX${sentenceIndex}`,
          sentenceIndex,
          mediaChannel,
          transcript,
          startTime: String(start),
          endTime: String(end),
        }),
      ),
    )
    await disconnectedCall('WRone', true, [
      'Welcome.',
      `${first} ${last}`,
      ...(interrupted ? ['Yes.'] : []),
    ])
    await submitTranscript('', { transcriptionSessionId: 'WRone', ...draft })
    await finalizeTwilioTranscriptions()
    const snapshot = await readTwilioSnapshot('WRone', 'rep')
    const dashboard = createLiveCallTranscription()
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(snapshot))
    try {
      await dashboard.start({ provider: 'twilio', sessionId: 'WRone' })
      await vi.waitFor(() =>
        expect(dashboard.getSnapshot().completedVersion).toBe(1),
      )
      const expected = `Sales Rep: Welcome.\nCaller: ${first}${interrupted ? '\nSales Rep: Yes.\nCaller: ' : ' '}${last}`
      expect(dashboard.getSnapshot().formatted).toBe(expected)
      await runDelivery()
      await redeliver()
      expect(crm.noteTargets).toEqual([42])
      expect(
        crm.text
          .replaceAll('\r\n', '\n')
          .split('--- CALL TRANSCRIPT ---\n\n')[1],
      ).toBe(dashboard.getSnapshot().formatted)
      expect(await deliveryStatus()).toMatchObject({
        delivery_state: 'verified',
      })
    } finally {
      dashboard.cancel()
    }
  },
)

async function deliveryStatus() {
  const { rows } = await pool.query(
    `SELECT delivery_state,expires_at,encrypted_submission,completed_version,delivery_version,note_delivery,transcript_capture FROM call_transcription_sessions LEFT JOIN nutshell_leads USING(nutshell_lead_id)`,
  )
  return rows[0]
}

test('restores the returned lead and intake after failed local persistence', async () => {
  const crm = transcriptFixture()
  crm.failPersistence = true
  const response = await liveSubmission()
  actor.dbUnavailable = false
  expect(await response.json()).toMatchObject({
    leadId: 42,
    success: true,
    transcriptDelivery: 'pending',
  })
  await redeliver()
  await runDelivery()
  expect(crm.leads).toBe(1)
  expect(crm.noteTargets).toEqual([42])
  expect(
    (await pool.query('SELECT inquiry FROM lead_market_inquiries')).rows,
  ).toEqual([{ inquiry: denver }])
  expect(await deliveryStatus()).toMatchObject({ delivery_state: 'verified' })
})

test('keeps ambiguous creations encrypted and escalates without recreating', async () => {
  const crm = transcriptFixture()
  crm.loseLeadResponse = true
  await liveSubmission()
  expect((await deliveryStatus()).expires_at).toBeNull()
  await redeliver()
  await submitTranscript('', { transcriptionSessionId: 'WRone' })
  expect(crm.leads).toBe(1)
  expect(crm.noteTargets).toEqual([])
  expect(await deliveryStatus()).toMatchObject({
    delivery_state: 'unresolved',
    encrypted_submission: expect.any(String),
  })
})

test.each(['lost', 'rejected', 'interrupted', 'outage'] as const)(
  'reconciles %s note delivery under competing workers',
  async (failure) => {
    const crm = transcriptFixture()
    await liveSubmission()
    crm.rejectNote = failure === 'rejected'
    crm.loseNoteResponse = failure === 'lost'
    crm.unavailable = failure === 'outage'
    if (failure === 'interrupted')
      await pool.query(
        `ALTER TABLE nutshell_leads ADD CONSTRAINT simulate_abort CHECK(note_delivery IS NULL)`,
      )
    try {
      await runDelivery(failure === 'interrupted' ? 503 : 200)
    } finally {
      await pool.query(
        `ALTER TABLE nutshell_leads DROP CONSTRAINT IF EXISTS simulate_abort`,
      )
    }
    expect((await deliveryStatus()).transcript_capture).toBeNull()
    crm.rejectNote = false
    crm.reads = []
    await runDelivery()
    expect(crm.reads).toEqual([])
    await redeliver()
    expect(crm.reads).toEqual(failure === 'rejected' ? [42, 42] : [42])
    if (failure === 'outage') {
      for (let n = 0; n < 8; n++) await redeliver()
      expect(await deliveryStatus()).toMatchObject({
        delivery_state: 'unresolved',
        encrypted_submission: expect.any(String),
        transcript_capture: null,
      })
      crm.reads = []
      await redeliver()
      expect(crm.reads).toEqual([])
    } else
      expect(await deliveryStatus()).toMatchObject({
        delivery_state: 'verified',
        note_delivery: { state: 'verified', noteId: 77 },
      })
    expect(crm.noteTargets).toEqual(failure === 'rejected' ? [42, 42] : [42])
    expect(crm.leads).toBe(1)
  },
)

test('retains later evidence without replacing an edited verified note', async () => {
  const crm = transcriptFixture()
  await liveSubmission()
  await runDelivery()
  crm.changed = true
  const form = new FormData()
  for (const [key, value] of Object.entries({
    AccountSid: 'ACtest',
    CallSid: 'legWRone',
    TranscriptionSid: 'GTWRone',
    SequenceId: '10',
    Timestamp: new Date(1800000010000).toISOString(),
    TranscriptionEvent: 'transcription-content',
    Final: 'true',
    Track: 'inbound_track',
    TranscriptionData: JSON.stringify({ transcript: 'Before Friday.' }),
  }))
    form.set(key, value)
  expect(await recordTwilioEvent('WRone', form)).toBe(true)
  await pool.query('UPDATE call_transcription_sessions SET recovery_attempts=5')
  await finalizeTwilioTranscriptions()
  await redeliver()
  expect(await deliveryStatus()).toMatchObject({
    delivery_state: 'unresolved',
    completed_version: 2,
    delivery_version: 1,
  })
  expect(crm.noteTargets).toEqual([42])
  expect(
    (
      await pool.query(
        'SELECT encrypted_evidence FROM call_transcription_versions',
      )
    ).rows,
  ).toHaveLength(2)
})

test('retains an unresolved delivery instead of capturing mismatched readback', async () => {
  const crm = transcriptFixture()
  crm.changed = true
  await disconnectedCall('WRone')
  await finalizeTwilioTranscriptions()
  await runDelivery()
  expect(crm.leads).toBe(0)
  expect(
    (await submitTranscript('', { transcriptionSessionId: 'WRone' })).status,
  ).toBe(200)
  await runDelivery()
  expect(crm.noteTargets).toEqual([42])
  expect(background.tasks).toHaveLength(0)
  const { rows } = await pool.query(
    'SELECT delivery_state,note_delivery FROM call_transcription_sessions JOIN nutshell_leads USING(nutshell_lead_id)',
  )
  expect(rows).toMatchObject([
    {
      delivery_state: 'unresolved',
      note_delivery: { state: 'unknown', noteId: 77 },
    },
  ])
})

test.each([true, false])(
  'delivers exactly one verified server transcript across the next call (finalized first: %s)',
  async (first) => {
    const crm = transcriptFixture()
    await disconnectedCall('WRone', first)
    if (first) await finalizeTwilioTranscriptions()
    const submit = () =>
      submitTranscript('Caller: My budget is $99,000.', {
        transcriptionSessionId: 'WRone',
        accomplishDetails: 'Reach commuters',
        notes: 'Separate call notes',
        hasMediaExperience: null,
      })
    const responses = await Promise.all([submit(), submit()])
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 409,
    ])
    expect(crm.leads).toBe(1)
    const accepted = responses.find((response) => response.ok)
    expect(await accepted?.json()).toMatchObject({
      leadId: 42,
      success: true,
      transcriptDelivery: 'pending',
    })
    expect(crm.fields['Notes:']).toBe('Separate call notes')
    expect(crm.noteTargets).toEqual([])
    expect(background.tasks).toHaveLength(0)
    const { rows } = await pool.query(
      `SELECT s.delivery_state,s.encrypted_submission,l.intake FROM call_transcription_sessions s JOIN nutshell_leads l USING(nutshell_lead_id) WHERE s.session_id='WRone'`,
    )
    expect(rows[0].delivery_state).toBe('pending')
    expect(rows[0].intake).not.toHaveProperty('budget')
    expect(rows[0].encrypted_submission).not.toMatch(
      /Reach commuters|rep@example|99,000/,
    )
    expect(
      (
        await deliver(
          new Request('http://localhost/api/cron/deliver-transcripts'),
        )
      ).status,
    ).toBe(401)
    if (!first) {
      await runDelivery()
      expect(crm.noteTargets).toEqual([])
    }
    await disconnectedCall('WRtwo')
    await finalizeTwilioTranscriptions()
    await Promise.all([runDelivery(), runDelivery()])
    await runDelivery()
    expect(crm.noteTargets).toEqual([42])
    expect(crm.text).toBe(`Goals: Reach commuters

[Speaker order is approximate]

--- CALL TRANSCRIPT ---

${first ? '' : '[Transcript incomplete]\n'}Sales Rep: Welcome to Billboard Source.
Caller: Denver please.
Sales Rep: For how long?
Caller: Three months.
Caller: Yes.
Caller: Actually $7,500.
Sales Rep: I will send the revised proposal.`)
    expect(
      (await pool.query('SELECT note_delivery FROM nutshell_leads')).rows[0]
        .note_delivery,
    ).toMatchObject({ state: 'verified', noteId: 77 })
    expect(
      (
        await pool.query(
          `SELECT expires_at FROM call_transcription_sessions WHERE session_id='WRone'`,
        )
      ).rows[0].expires_at,
    ).toBeNull()
    expect(background.tasks).toHaveLength(1)
    await submit()
    expect(crm.leads).toBe(1)
  },
)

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

test('capture retries still work before the Lead Intake migration is available', async () => {
  transcriptFixture()
  expect((await submitTranscript()).status).toBe(200)
  background.tasks.length = 0
  await pool.query(
    'ALTER TABLE nutshell_leads RENAME COLUMN intake TO staged_intake',
  )
  try {
    expect(await (await retryCapture(cronRequest())).json()).toMatchObject({
      state: 'completed',
    })
    expect((await savedEvidence().read(42)).notes).toHaveLength(1)
    expect(await processEmailCapture(42)).toEqual({
      state: 'idle',
      capturedEmails: 0,
    })
    expect(await processEmailCapture(42)).toEqual({ state: 'idle' })
  } finally {
    await pool.query(
      'ALTER TABLE nutshell_leads RENAME COLUMN staged_intake TO intake',
    )
  }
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
  const source = transcriptFixture()
  await submitTranscript(
    'Sales Rep: Budget is $9,000.\nCaller: Our monthly budget is $2,500. Email me at private@example.test.',
    { ballpark: '$3,000' },
  )
  expect(source.fields).toMatchObject({ 'Rate Estimate': '$3,000' })
  expect(source.fields).not.toHaveProperty('Budget')
  expect(source.fields).not.toHaveProperty("ADV's Budget")
  const { rows } = await pool.query('SELECT intake FROM nutshell_leads')
  expect(rows[0].intake).toMatchObject({
    budgetSource: 'conversation',
    budget: { text: '$2,500 per month', low: '2500', period: 'month' },
    rateEstimate: { low: '3000' },
  })
  expect(JSON.stringify(rows)).not.toMatch(/private|9000|9,000/)
})

test('discards unrelated form text without hiding a clear spoken budget', async () => {
  const source = transcriptFixture()
  await submitTranscript('Caller: I can spend $2,500 per month.', {
    budget: 'call private@example.test',
    ballpark: '$900, email private@example.test',
  })
  expect(source.fields).toHaveProperty('Budget', 'call private@example.test')
  expect(source.fields).not.toHaveProperty("ADV's Budget")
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

const glossary =
  'Billboard Source, Nutshell, bulletin, poster, digital billboard, static bulletin, out-of-home, OOH, CPM, impressions, DEC, daily effective circulation, vinyl, trivision, and LED.'

test.each([
  {
    transcript: [
      'Sales Rep: Thanks for calling Billboard Source.',
      `Caller: ${glossary.replace('and LED', 'LED')}`,
      'Caller: Sure! What do you need help with regarding billboard advertising sales?',
      'Sales Rep: Out-of-home (OOH) advertising refers to advertising outside the home. It includes billboards and posters.',
      'Caller: ###',
      'Caller: Billboard Source.',
      'Caller: Billboard Source.',
      'Caller: I found Billboard Source online. I work at Denver Mazda.',
    ].join('\n'),
    spoken:
      'Sales Rep: Thanks for calling Billboard Source.\nCaller: I found Billboard Source online. I work at Denver Mazda.',
  },
  {
    transcript: `Sales Rep: A sales call about billboard advertising. Terms include ${glossary}\nCaller: What is the CPM for a digital billboard?\nSales Rep: Terms include ${glossary}`,
    spoken: 'Caller: What is the CPM for a digital billboard?',
  },
  {
    transcript: `Sales Rep: Who did you call?\nCaller: Billboard Source\nCaller: ${glossary}\nCaller: Billboard Source`,
    spoken:
      'Sales Rep: Who did you call?\nCaller: Billboard Source\nCaller: Billboard Source',
  },
  {
    transcript: `Sales Rep: Yes. ${glossary}\nCaller: Billboard Source`,
    spoken: 'Sales Rep: Yes.\nCaller: Billboard Source',
  },
])(
  'removes prompt echoes from the note but preserves $spoken',
  async ({ transcript, spoken }) => {
    const source = transcriptFixture()
    await submitTranscript(transcript)
    expect(source.text.split('--- CALL TRANSCRIPT ---')[1]?.trim()).toBe(spoken)
  },
)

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
  await pool.query(
    'DELETE FROM lead_market_inquiries; DELETE FROM nutshell_leads',
  )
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
