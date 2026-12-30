import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { NextRequest } from 'next/server'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { GET as cleanup } from '@/app/api/cron/clear-openai-logs/route'
import { nutshellLeads } from '@/db/schema'
import {
  recordMissedAttempt,
  recordRejectedAttempt,
} from './call-attempt-outcomes'
import { serverConfig } from './config'
import { createServerConfig } from './config-core'
import { processLeadNotifications } from './lead-notifications/processor'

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

it('schedules live finalization and health checks without a historical transcript sweep', () => {
  expect(deployment.crons).toEqual([
    { path: '/api/cron/finalize-transcriptions', schedule: '* * * * *' },
    { path: '/api/cron/deliver-transcripts', schedule: '* * * * *' },
    { path: '/api/cron/capture-emails', schedule: '55 5 * * *' },
    { path: '/api/cron/backfill-historical-leads', schedule: '30 5 * * *' },
    { path: '/api/cron/process-lead-tracking', schedule: '45 5 * * *' },
    { path: '/api/cron/process-lead-notifications', schedule: '*/5 * * * *' },
    { path: '/api/cron/clear-openai-logs', schedule: '0 0 * * *' },
    { path: '/api/cron/transcription-health', schedule: '*/5 * * * *' },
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
  'counts rejects and missed calls using UTC across PostgreSQL session zones',
  async () => {
    const client = await pool.connect()
    const production = serverConfig.runtime.isProductionDeployment
    serverConfig.runtime.isProductionDeployment = true
    dbMocks.getDb.mockResolvedValue(drizzle(client))
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-05T18:00:00Z'))
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL TIME ZONE 'Asia/Tokyo'`)
      await client.query(`INSERT INTO "User" (id, email, taskrouter_worker_sid)
        VALUES ('rep', 'rep@example.test', 'worker')`)
      const reject = () => recordRejectedAttempt({ userId: 'rep' })
      const missed = () =>
        recordMissedAttempt({ workerSid: 'worker', reservationSid: 'attempt' })
      const totals = async () =>
        (
          await client.query(
            `SELECT calls_rejected, calls_missed FROM "User" WHERE id='rep'`,
          )
        ).rows[0]
      await reject()
      await reject()
      await missed()
      expect(await totals()).toEqual({ calls_rejected: 1, calls_missed: 0 })

      await client.query(`SET LOCAL TIME ZONE 'America/Chicago'`)
      await client.query(
        `UPDATE "User" SET last_reject_at = (now() AT TIME ZONE 'UTC') - interval '4 seconds' WHERE id='rep'`,
      )
      await missed()
      await reject()
      expect(await totals()).toEqual({ calls_rejected: 2, calls_missed: 0 })
      await client.query(
        `UPDATE "User" SET last_reject_at = (now() AT TIME ZONE 'UTC') - interval '16 seconds' WHERE id='rep'`,
      )
      await missed()
      expect(await totals()).toEqual({ calls_rejected: 2, calls_missed: 1 })
    } finally {
      vi.useRealTimers()
      serverConfig.runtime.isProductionDeployment = production
      dbMocks.getDb.mockResolvedValue(database)
      await client.query('ROLLBACK')
      client.release()
    }
  },
)

it.runIf(enabled)(
  'daily cleanup removes only week-old clears and prevents late redelivery',
  async () => {
    vi.stubEnv('CRON_SECRET', 'local-test')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'))
    try {
      await pool.query(`INSERT INTO lead_notifications
      (id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at,created_at,cleared_at)
      SELECT id,'301-users','test@example.test','101-events','Example','https://example.test',
        '2026-11-01','2026-11-01',cleared::timestamptz FROM (VALUES
        ('1-leads','2026-12-05T23:59:59.999Z'),('2-leads','2026-12-06T00:00:00Z'),
        ('3-leads','2026-12-12T00:00:00Z'),('4-leads',NULL)) AS fixtures(id,cleared)`)
      const run = () =>
        cleanup(
          new NextRequest('https://example.test/api/cron/clear-openai-logs', {
            headers: { authorization: 'Bearer local-test' },
          }),
        )
      expect(await (await run()).json()).toMatchObject({
        deletedNotifications: 1,
      })
      expect(await (await run()).json()).toMatchObject({
        deletedNotifications: 0,
      })
      expect(
        (await pool.query('SELECT id FROM lead_notifications ORDER BY id'))
          .rows,
      ).toEqual([{ id: '2-leads' }, { id: '3-leads' }, { id: '4-leads' }])

      await pool.query(
        `INSERT INTO nutshell_webhook_inbox (event_id,lead_id) VALUES ('999-events','1-leads')`,
      )
      const fetcher = vi.fn<typeof fetch>()
      const config = createServerConfig({
        NUTSHELL_NOTIFICATIONS_ENABLED: 'true',
        LEAD_NOTIFICATIONS_LAUNCH_CUTOFF: '2026-10-01T00:00:00Z',
        LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: 'test@example.test',
        NUTSHELL_API_KEY: 'local-test',
      })
      await processLeadNotifications({ config, fetcher })
      expect(fetcher).not.toHaveBeenCalled()
      expect(
        (
          await pool.query(
            `SELECT status FROM nutshell_webhook_inbox WHERE event_id='999-events'`,
          )
        ).rows,
      ).toEqual([{ status: 'processed' }])
    } finally {
      vi.useRealTimers()
      vi.unstubAllEnvs()
    }
  },
)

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
