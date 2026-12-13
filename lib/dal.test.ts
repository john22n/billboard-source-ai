import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { nutshellLeads } from '@/db/schema'

const dbMocks = vi.hoisted(() => ({
  getDb: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('@/db', () => ({ getDb: () => dbMocks.getDb() }))
vi.mock('@/lib/auth', () => ({ getSession: async () => null }))

import { getNutshellLeadStats, getUserByEmail, upsertNutshellLead } from './dal'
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
  await pool.query('CREATE EXTENSION vector')
  for (const migration of readMigrationFiles({ migrationsFolder: 'drizzle' }))
    for (const statement of migration.sql) await pool.query(statement)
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
        'intake',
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

it.runIf(enabled)(
  'captures intake and markets only at first verified creation, atomically',
  async () => {
    await pool.query(
      `INSERT INTO billboard_locations(id, city, state) VALUES (1,'Austin','TX')`,
    )
    const requestedAt = '2026-11-01T12:00:00.000Z'
    const primary = {
      id: crypto.randomUUID(),
      primary: true,
      city: 'Austin',
      state: 'TX',
      area: '',
      requestedAt,
      status: 'available' as const,
      pricing: {
        locationId: 1,
        city: 'Austin',
        state: 'TX',
        market: null,
        target: 'Austin, TX',
        matchPrecision: 'city_state' as const,
        lookedUpAt: requestedAt,
        source: 'four_week' as const,
        ranges: [{ label: 'Static', text: '$500+', low: '500' }],
      },
    }
    const additional = {
      id: crypto.randomUUID(),
      primary: false,
      city: 'Dallas',
      state: 'TX',
      area: '',
      requestedAt,
      status: 'unpriced' as const,
    }
    const input = {
      nutshellLeadId: 400,
      intake: { version: 1 as const, budget: { text: '$0', low: '0' } },
      inquiries: [primary, additional],
    }
    const synced = await upsertNutshellLead(input)
    expect(synced).toHaveProperty('intake', null)
    const creation = { ...input, platformCreatedAt: new Date(requestedAt) }
    expect(await upsertNutshellLead(creation)).toMatchObject({
      id: synced.id,
      intake: input.intake,
    })
    const verified = {
      state: 'verified' as const,
      noteId: 1,
      contentHash: 'hash',
      checkedAt: requestedAt,
    }
    await upsertNutshellLead({ nutshellLeadId: 400, noteDelivery: verified })
    const retry = {
      ...creation,
      platformCreatedAt: new Date(),
      intake: { version: 1 as const },
      inquiries: [additional, primary],
      noteDelivery: { ...verified, state: 'attempting' as const },
    }
    const replay = await upsertNutshellLead(retry)
    expect(replay).toMatchObject({
      platformCreatedAt: creation.platformCreatedAt,
      intake: input.intake,
      noteDelivery: verified,
    })
    const changed = {
      ...creation,
      inquiries: [{ ...primary, city: 'Houston' }],
    }
    await expect(upsertNutshellLead(changed)).rejects.toThrow()
    const reused = {
      ...creation,
      nutshellLeadId: 401,
      inquiries: [{ ...additional, id: crypto.randomUUID() }, primary],
    }
    await expect(upsertNutshellLead(reused)).rejects.toThrow()
    expect(
      (
        await pool.query(
          'SELECT id FROM nutshell_leads WHERE nutshell_lead_id=401',
        )
      ).rows,
    ).toEqual([])
    expect(
      (
        await pool.query(
          'SELECT location_id FROM lead_market_inquiries WHERE id=$1',
          [primary.id],
        )
      ).rows,
    ).toEqual([{ location_id: 1 }])
    await pool.query('DELETE FROM billboard_locations WHERE id=1')
    expect(
      (
        await pool.query(
          `SELECT lead_id,location_id,inquiry FROM lead_market_inquiries ORDER BY inquiry->>'city'`,
        )
      ).rows,
    ).toEqual(
      input.inquiries.map((inquiry) => ({
        lead_id: synced.id,
        location_id: null,
        inquiry,
      })),
    )
    // Another call retained the same catalog quote before deletion, but the
    // rep submitted it afterwards. Even concurrent retries must save it once.
    const inquiry = { ...primary, id: crypto.randomUUID() }
    const late = { ...creation, nutshellLeadId: 402, inquiries: [inquiry] }
    const [first, second] = await Promise.all([
      upsertNutshellLead(late),
      upsertNutshellLead(late),
    ])
    expect(second.id).toBe(first.id)
    expect(
      (
        await pool.query(
          'SELECT location_id,inquiry FROM lead_market_inquiries WHERE lead_id=$1',
          [first.id],
        )
      ).rows,
    ).toEqual([{ location_id: null, inquiry }])
  },
)
