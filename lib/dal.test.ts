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
import { nutshellLeads, user } from '@/db/schema'

vi.mock('@/db', () => ({ getDb: async () => database }))
vi.mock('@/lib/auth', () => ({
  getSession: async () => ({ role: 'admin', userId: 'rep' }),
}))
vi.mock('@/lib/config', () => ({
  serverConfig: {
    nutshell: { requireApiKey: () => 'test-only' },
    cron: { secret: 'test-cron-secret' },
  },
  isMissingConfig: () => false,
  configErrorResponseBody: () => ({}),
}))

import { getNutshellLeadStats, upsertNutshellLead } from './dal'
import { POST } from '@/app/api/nutshell/sync-leads/route'
import { GET } from '@/app/api/cron/sync-lead-sales/route'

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
    generateDrizzleJson({ user, nutshellLeads }),
  ))
    await pool.query(statement)
}, 30_000)

beforeEach(async () => {
  if (enabled) await pool.query('TRUNCATE nutshell_leads, "User" CASCADE')
})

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
