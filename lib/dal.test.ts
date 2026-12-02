import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { nutshellLeads, user } from '@/db/schema'

vi.mock('@/db', () => ({ getDb: async () => database }))
vi.mock('@/lib/auth', () => ({
  getSession: async () => ({ role: 'admin', userId: 'rep' }),
}))
vi.mock('@/lib/config', () => ({
  serverConfig: { nutshell: { requireApiKey: () => 'test-only' } },
  isMissingConfig: () => false,
  configErrorResponseBody: () => ({}),
}))

import { getNutshellLeadStats } from './dal'
import { POST } from '@/app/api/nutshell/sync-leads/route'

let pool: Pool
let database: ReturnType<typeof drizzle>
let directory: string
let started = false

beforeAll(async () => {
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

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'immediate', '-w', 'stop'])
})

it('syncs only Won + Complete as sales, retaining zero amounts and reconciling corrections and reopening', async () => {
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
    wonCount: 3,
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
  expect(stats.leads.find((lead) => lead.nutshellLeadId === 1)).toMatchObject({
    saleConfirmedAt: Reflect.get(sale, 'saleConfirmedAt'),
  })

  failDetails = true
  expect(await sync()).toContain('"errors":7')
  expect((await getNutshellLeadStats()).totalWonValue).toBe(2345.67)
  failDetails = false

  leads = [{ id: 1, status: 0, milestone: { name: 'Qualify' } }]
  await sync()
  stats = await getNutshellLeadStats()
  expect(stats).toMatchObject({ wonCount: 2, totalWonValue: 0 })
  expect(stats.leads.find((lead) => lead.nutshellLeadId === 1)).toMatchObject({
    status: 0,
    stageName: 'Qualify',
    value: null,
    closedAt: null,
    saleConfirmedAt: null,
  })
}, 30_000)
