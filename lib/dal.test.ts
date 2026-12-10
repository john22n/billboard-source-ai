import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { nutshellLeads, user } from '@/db/schema'

const dbMocks = vi.hoisted(() => ({
  getDb: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('@/db', () => ({ getDb: () => dbMocks.getDb() }))
vi.mock('@/lib/auth', () => ({ getSession: async () => null }))

import { getNutshellLeadStats, getUserByEmail } from './dal'
import deployment from '../vercel.json'

it('propagates database lookup failures from getUserByEmail instead of returning null', async () => {
  const failure = Object.assign(new Error('database unavailable'), {
    code: 'ACQUISITION_DEADLINE',
  })
  dbMocks.getDb.mockRejectedValueOnce(failure)
  await expect(getUserByEmail('rep@billboardsource.com')).rejects.toBe(failure)
})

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

const enabled = process.env.BILLBOARD_DB_TEST === '1'
let pool: Pool
let database: ReturnType<typeof drizzle>
let directory: string
let started = false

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
  dbMocks.getDb.mockImplementation(async () => database)
  for (const statement of await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({ user, nutshellLeads }),
  ))
    await pool.query(statement)
}, 30_000)

afterAll(async () => {
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'immediate', '-w', 'stop'])
})

it.runIf(enabled)(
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
