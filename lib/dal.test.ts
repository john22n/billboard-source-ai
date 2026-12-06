import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest'
import { callAssessments, nutshellLeads, openaiLogs, user } from '@/db/schema'

const model = vi.hoisted(() => ({ parse: vi.fn() }))
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { parse: model.parse } }
  },
}))

vi.mock('server-only', () => ({}))
vi.mock('@/db', () => ({ getDb: async () => database }))
vi.mock('@/lib/auth', () => ({
  getSession: async () => ({ role: 'admin', userId: 'rep' }),
}))
vi.mock('@/lib/config', () => ({
  serverConfig: {
    callAssessments: { enabled: true },
    nutshell: { requireApiKey: () => 'test-only' },
    openai: { requireApiKey: () => 'test-only' },
    cron: { secret: 'test-cron-secret' },
  },
  isMissingConfig: () => false,
  configErrorResponseBody: () => ({}),
}))

import { getNutshellLeadStats, upsertNutshellLead } from './dal'
import { POST } from '@/app/api/nutshell/sync-leads/route'
import { GET } from '@/app/api/cron/sync-lead-sales/route'
import deployment from '../vercel.json'

it('adds only tracing recovery jobs to the production schedule', () => {
  expect(deployment.crons).toEqual([
    { path: '/api/cron/capture-transcripts', schedule: '* * * * *' },
    { path: '/api/cron/capture-emails', schedule: '*/5 * * * *' },
    { path: '/api/cron/process-lead-tracking', schedule: '* * * * *' },
    { path: '/api/cron/process-lead-notifications', schedule: '* * * * *' },
    { path: '/api/cron/clear-openai-logs', schedule: '0 0 * * *' },
    { path: '/api/cron/set-workers-offline', schedule: '0 0,1 * * *' },
    { path: '/api/cron/sync-market-data', schedule: '0 4,5 * * 1' },
  ])
})

it.runIf(process.env.BILLBOARD_DB_TEST === '1')(
  'preserves production admin totals independently of tracing stage and keeps evidence server-only',
  async () => {
    await database.insert(nutshellLeads).values([
      {
        nutshellLeadId: 9001,
        status: 1,
        value: '125.50',
        currency: 'USD',
        stageName: 'Proposal',
        callTranscript: 'private original',
      },
      {
        nutshellLeadId: 9002,
        status: 0,
        value: '900.00',
        stageName: 'Complete',
      },
      { nutshellLeadId: 9003, status: 2, value: '70.00' },
    ])
    const stats = await getNutshellLeadStats()
    expect(stats).toMatchObject({
      totalLeads: 3,
      wonCount: 1,
      openCount: 1,
      lostCount: 1,
      totalWonValue: 125.5,
    })
    for (const lead of stats.leads) {
      for (const field of [
        'callTranscript',
        'noteDelivery',
        'platformCreatedAt',
        'transcriptCapture',
        'emailCapture',
        'emailCaptureRequestId',
        'stageName',
        'saleConfirmedAt',
      ])
        expect(lead).not.toHaveProperty(field)
    }
  },
)

let pool: Pool
let database: ReturnType<typeof drizzle>
let directory: string
let started = false
const enabled = process.env.BILLBOARD_DB_TEST === '1'

beforeAll(async () => {
  if (!enabled) return
  const scratch = resolve('.amp/in/orb-backup')
  mkdirSync(scratch, { recursive: true })
  directory = mkdtempSync(`${scratch}/sales-db-`)
  execFileSync('initdb', [
    '-D',
    directory,
    '-U',
    'postgres',
    '-A',
    'trust',
    '--no-locale',
  ])
  execFileSync('pg_ctl', [
    '-D',
    directory,
    '-l',
    `${directory}/postgres.log`,
    '-o',
    `-h '' -k ${directory}`,
    '-w',
    'start',
  ])
  started = true
  pool = new Pool({ host: directory, user: 'postgres', database: 'postgres' })
  database = drizzle(pool)
  for (const statement of await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({
      user,
      nutshellLeads,
      callAssessments,
      openaiLogs,
    }),
  ))
    await pool.query(statement)
}, 30_000)

beforeEach(async () => {
  if (enabled) await pool.query('TRUNCATE nutshell_leads, "User" CASCADE')
})

it.runIf(enabled)(
  'retries invalid model output and persists the scored profile and coaching for its user',
  async () => {
    const { processCallAssessments } = await import('./call-assessment-worker')
    const { saveCallAssessment, getCallAssessment } =
      await import('./call-assessment-store')
    await database.insert(user).values({ id: 'rep', email: 'rep@example.test' })
    const callSid = `CA${'3'.repeat(32)}`
    await saveCallAssessment({
      callSid,
      userId: 'rep',
      startedAt: new Date(),
      endedAt: new Date(),
      transcript: {
        turns: [
          { id: '1', speaker: 'caller', text: 'When will you update me?' },
          { id: '2', speaker: 'agent', text: 'When I hear back.' },
        ],
        incomplete: false,
      },
    })
    model.parse.mockResolvedValueOnce({
      model: 'gpt-5.4-2026-03-05',
      choices: [{ message: { parsed: { invalid: true } } }],
    })
    expect(await processCallAssessments(callSid)).toBe(0)
    expect((await getCallAssessment('rep', callSid))?.status).toBe('pending')
    expect((await getCallAssessment('rep', callSid))?.model).toBe(
      'gpt-5.4-2026-03-05',
    )
    expect((await getCallAssessment('rep', callSid))?.assessment).toBeNull()
    // Move retry time, not application state, to exercise the durable retry path.
    await pool.query(
      "UPDATE call_assessments SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE call_sid = $1",
      [callSid],
    )
    const na = {
      anchor: 'not_applicable',
      explanation: 'Outside the narrow inquiry.',
      evidence: [],
    }
    model.parse.mockResolvedValueOnce({
      model: 'gpt-5.4-2026-03-05',
      choices: [
        {
          message: {
            parsed: {
              callPurpose: 'initial_inquiry',
              inquiryScope: 'specific_board',
              assessable: true,
              reason: null,
              limitations: ['Short inquiry'],
              dimensions: {
                purposeLocation: na,
                feasibilityApproval: na,
                costsTradeoffs: na,
                inventoryConstraints: na,
                nextStep: {
                  anchor: 'incomplete_handoff',
                  explanation: 'No update deadline.',
                  evidence: [{ turnId: '2' }],
                },
              },
              strength: null,
              recommendations: [
                {
                  focus: 'agree_follow_up',
                  evidence: [{ turnId: '2' }],
                },
              ],
            },
          },
        },
      ],
    })
    expect(await processCallAssessments(callSid)).toBe(1)
    const saved = await getCallAssessment('rep', callSid)
    expect(saved?.status).toBe('completed')
    expect(saved?.assessment?.dimensions.nextStep.score).toBe(1)
    expect(saved?.assessment?.dimensions.costsTradeoffs.score).toBeNull()
    expect(saved?.assessment?.recommendations[0].text).toBe(
      'Preserve any agreed update window, establish one if missing, and confirm what happens after the customer receives the options.',
    )
    expect(saved?.assessment?.recommendations[0].evidence).toEqual([
      { turnId: '2', quote: 'When I hear back.' },
    ])
    expect(saved?.rubricVersion).toBe('initial-call-v4')
    expect(saved?.model).toBe('gpt-5.4-2026-03-05')
    expect(saved?.assessedAt).toBeInstanceOf(Date)
    expect(saved?.attempts).toBe(2)
    expect(await processCallAssessments(callSid)).toBe(0)
  },
)

it.runIf(enabled)(
  'persists independent calls per user, deduplicates retries, and fences concurrent assessment workers',
  async () => {
    const modulePath = './call-assessment-store'
    const {
      saveCallAssessment,
      getCallAssessment,
      claimCallAssessment,
      finishCallAssessment,
    } = await import(modulePath)
    await database.insert(user).values([
      { id: 'rep', email: 'rep@example.test' },
      { id: 'other', email: 'other@example.test' },
    ])
    const input = {
      callSid: `CA${'1'.repeat(32)}`,
      userId: 'rep',
      startedAt: new Date(),
      endedAt: new Date(),
      transcript: {
        turns: [{ id: 'a', speaker: 'caller', text: 'A billboard please' }],
        incomplete: false,
      },
    }
    await Promise.all([saveCallAssessment(input), saveCallAssessment(input)])
    await saveCallAssessment({ ...input, callSid: `CA${'2'.repeat(32)}` })
    expect(await getCallAssessment('other', input.callSid)).toBeNull()
    expect(
      (await getCallAssessment('rep', input.callSid)).transcript.turns[0].text,
    ).toBe('A billboard please')
    const claims = await Promise.all([
      claimCallAssessment(input.callSid),
      claimCallAssessment(input.callSid),
    ])
    expect(claims.filter(Boolean)).toHaveLength(1)
    const claim = claims.find(Boolean)
    expect(
      await finishCallAssessment(
        { ...claim, leaseToken: 'stale' },
        {
          status: 'not_assessable',
          assessment: null,
          reason: 'Both speakers must be captured.',
        },
      ),
    ).toBe(false)
    expect(
      await finishCallAssessment(claim, {
        status: 'not_assessable',
        assessment: null,
        reason: 'Both speakers must be captured.',
      }),
    ).toBe(true)
    await saveCallAssessment(input)
    expect((await getCallAssessment('rep', input.callSid)).status).toBe(
      'not_assessable',
    )
    expect(await claimCallAssessment(input.callSid)).toBeNull()
    expect((await getCallAssessment('rep', `CA${'2'.repeat(32)}`)).status).toBe(
      'pending',
    )
  },
)

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'immediate', '-w', 'stop'])
})

it.runIf(enabled)(
  'syncs only Won + Complete as sales, retaining zero amounts and reconciling corrections and reopening',
  async () => {
    let leads = [
      {
        id: 1,
        status: 10,
        milestone: { name: 'Complete' },
        value: { amount: 1234.56, currency: 'USD' },
        closedTime: '2026-12-01T12:00:00Z',
      },
      {
        id: 2,
        status: 10,
        milestone: { name: 'Proposal' },
        value: { amount: 8000, currency: 'USD' },
      },
      {
        id: 3,
        status: 1,
        milestone: { name: 'Complete' },
        value: { amount: 9000, currency: 'USD' },
      },
      {
        id: 4,
        status: 10,
        milestone: { name: 'Complete' },
        value: { amount: 0, currency: 'USD' },
      },
      {
        id: 5,
        status: 11,
        milestone: { name: 'Complete' },
        value: { amount: 7000, currency: 'USD' },
      },
      { id: 6, status: 10, milestone: { name: 'Complete' } },
      { id: 7, status: 10, value: { amount: 6000, currency: 'USD' } },
      {
        id: 8,
        status: 10,
        milestone: { name: 'Complete' },
        value: { amount: 5000, currency: 'CAD' },
      },
    ]
    let failDetails = false
    vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
      const { method, params } = JSON.parse(String(options.body))
      if (method === 'newSource') return Response.json({ result: { id: 17 } })
      if (method === 'findLeads')
        return Response.json({ result: leads.map(({ id }) => ({ id })) })
      if (method === 'getLead')
        return Response.json(
          failDetails
            ? { error: { message: 'Unavailable' } }
            : { result: leads.find(({ id }) => id === params.leadId) },
        )
      throw new Error(`Unexpected method ${method}`)
    })
    const sync = async () => {
      const response = await POST()
      expect(response.status).toBe(200)
      return response.text()
    }
    expect(await sync()).toContain('"errors":0')
    let stats = await getNutshellLeadStats()
    expect(stats).toMatchObject({
      wonCount: 4,
      openCount: 1,
      lostCount: 1,
      totalWonValue: 1234.56,
    })
    const sale = stats.leads.find((lead) => lead.nutshellLeadId === 1)!
    expect(sale).toMatchObject({
      stageName: 'Complete',
      value: '1234.56',
      saleConfirmedAt: expect.any(Date),
    })
    expect(stats.leads.find((lead) => lead.nutshellLeadId === 4)?.value).toBe(
      '0.00',
    )
    expect(
      stats.leads.find((lead) => lead.nutshellLeadId === 6)?.value,
    ).toBeNull()
    for (const id of [2, 3, 5, 7])
      expect(
        stats.leads.find((lead) => lead.nutshellLeadId === id),
      ).toMatchObject({ saleConfirmedAt: null })

    leads[0].value!.amount = 2345.67
    await sync()
    stats = await getNutshellLeadStats()
    expect(stats.totalWonValue).toBe(2345.67)
    expect(stats.leads.find((lead) => lead.nutshellLeadId === 1)).toMatchObject(
      {
        saleConfirmedAt: sale.saleConfirmedAt,
      },
    )

    failDetails = true
    expect(await sync()).toContain('"errors":8')
    expect((await getNutshellLeadStats()).totalWonValue).toBe(2345.67)
    failDetails = false

    leads = [{ id: 1, status: 0, milestone: { name: 'Qualify' } }]
    await sync()
    stats = await getNutshellLeadStats()
    expect(stats).toMatchObject({ wonCount: 3, totalWonValue: 0 })
    expect(stats.leads.find((lead) => lead.nutshellLeadId === 1)).toMatchObject(
      {
        status: 0,
        stageName: 'Qualify',
        value: null,
        closedAt: null,
        saleConfirmedAt: null,
      },
    )
    // Won alone must also stop qualifying if a completed lead moves backwards.
    leads = [{ id: 4, status: 10, milestone: { name: 'Proposal' } }]
    await sync()
    expect((await getNutshellLeadStats()).wonCount).toBe(2)
    expect(
      (await getNutshellLeadStats()).leads.find(
        (lead) => lead.nutshellLeadId === 4,
      )?.saleConfirmedAt,
    ).toBeNull()
  },
  30_000,
)

it.runIf(enabled)(
  'weekly refresh authenticates, updates old tracked leads, and preserves their original transcript and rep',
  async () => {
    await database.insert(user).values({ id: 'rep', email: 'rep@example.test' })
    // This lead is older than the manual import's 90-day discovery window.
    await upsertNutshellLead({
      nutshellLeadId: 101,
      status: 0,
      createdByUserId: 'rep',
      nutshellCreatedAt: new Date('2025-01-01T00:00:00Z'),
      callTranscript: 'Caller: I need a billboard. Rep: What is your budget?',
    })
    const fetcher = vi.fn(async (_url: string, options: RequestInit) => {
      const { method, params } = JSON.parse(String(options.body))
      expect(method).toBe('getLead')
      return Response.json({
        result: {
          id: params.leadId,
          status: 10,
          milestone: { name: 'Complete' },
          value: { amount: 321.09, currency: 'USD' },
          assignee: { emails: ['new-owner@example.test'] },
        },
      })
    })
    vi.stubGlobal('fetch', fetcher)
    expect((await GET(new Request('https://example.test'))).status).toBe(401)
    expect(fetcher).not.toHaveBeenCalled()
    const response = await GET(
      new Request('https://example.test', {
        headers: { Authorization: 'Bearer test-cron-secret' },
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      synced: 1,
      errors: 0,
      remaining: 0,
    })
    expect(
      (await getNutshellLeadStats()).leads.find(
        (lead) => lead.nutshellLeadId === 101,
      ),
    ).toMatchObject({
      status: 10,
      stageName: 'Complete',
      value: '321.09',
      createdByUserId: 'rep',
    })
    const {
      rows: [stored],
    } = await pool.query(
      'SELECT call_transcript, nutshell_created_at FROM nutshell_leads WHERE nutshell_lead_id = 101',
    )
    expect(stored.call_transcript).toBe(
      'Caller: I need a billboard. Rep: What is your budget?',
    )
    expect(stored.nutshell_created_at.toISOString()).toBe(
      '2025-01-01T00:00:00.000Z',
    )
    expect((await getNutshellLeadStats()).leads[0]).not.toHaveProperty(
      'callTranscript',
    )

    fetcher.mockResolvedValue(
      Response.json({ error: { message: 'Unavailable' } }),
    )
    const failed = await GET(
      new Request('https://example.test', {
        headers: { Authorization: 'Bearer test-cron-secret' },
      }),
    )
    expect(failed.status).toBe(503)
    expect(await failed.json()).toMatchObject({
      synced: 0,
      errors: 1,
      remaining: 0,
    })
    expect((await getNutshellLeadStats()).totalWonValue).toBe(321.09)

    // A time-limited run reports unfinished leads rather than false success.
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(720_001)
    const timedOut = await GET(
      new Request('https://example.test', {
        headers: { Authorization: 'Bearer test-cron-secret' },
      }),
    )
    expect(timedOut.status).toBe(503)
    expect(await timedOut.json()).toMatchObject({
      synced: 0,
      errors: 0,
      remaining: 1,
    })
  },
  30_000,
)
