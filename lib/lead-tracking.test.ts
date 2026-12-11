import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import {
  refreshTrackedLead,
  readTrackedLead,
  processLeadTracking,
} from './lead-tracking'
import { POST as reconcile } from '../app/api/nutshell/reconcile-leads/route'
import { GET as processCron } from '../app/api/cron/process-lead-tracking/route'
import { GET as read } from '../app/api/nutshell/lead-tracking/[id]/route'

// Public tracking write/read contract against disposable PostgreSQL. No live APIs.
const enabled = process.env.BILLBOARD_TRACKING_TEST === '1'
let directory: string
let pool: Pool
let db: ReturnType<typeof drizzle>
let started = false
const session = vi.hoisted(() => ({ role: 'admin' }))
const tasks = vi.hoisted(() => [] as (() => Promise<unknown>)[])
vi.mock('@/db', () => ({ getDb: async () => db }))
vi.mock('@/lib/auth', () => ({ getSession: async () => session }))
vi.mock('next/server', () => ({
  after: (task: () => Promise<unknown>) => tasks.push(task),
}))

beforeAll(async () => {
  if (!enabled) return
  const root = resolve('.amp/in/orb-backup')
  mkdirSync(root, { recursive: true })
  directory = mkdtempSync(`${root}/tracking-pg-`)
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
      "-h 127.0.0.1 -p 54341 -k ''",
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  pool = new Pool({
    host: '127.0.0.1',
    port: 54341,
    user: 'postgres',
    database: 'postgres',
  })
  db = drizzle(pool)
  await pool.query('CREATE EXTENSION vector')
  for (const migration of readMigrationFiles({ migrationsFolder: 'drizzle' }))
    for (const sql of migration.sql) await pool.query(sql)
  vi.stubEnv('NUTSHELL_LEAD_TRACKING_ENABLED', 'true')
  vi.stubEnv('NUTSHELL_COMPLETE_PIPELINE_ID', '7')
  vi.stubEnv('NUTSHELL_COMPLETE_STAGE_ID', '19')
  vi.stubEnv('NUTSHELL_API_KEY', 'synthetic')
}, 30000)

beforeEach(async () => {
  tasks.length = 0
  if (enabled)
    await pool.query(`TRUNCATE nutshell_leads, lead_tracking_history, lead_tracking_inbox, lead_tracking_state;
    INSERT INTO nutshell_leads (nutshell_lead_id) VALUES (999)`)
})

afterAll(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
      stdio: 'pipe',
    })
})

it.skipIf(!enabled)(
  'ignores leads without a platform creation record before reading Nutshell',
  async () => {
    await pool.query(`INSERT INTO lead_tracking_state (lead_id, version, snapshot, synced_at)
      VALUES (999, 'legacy', '{"rev":"legacy","description":null,"stageId":null,"stageName":null,"pipelineId":null,"pipelineName":null,"status":"won","isComplete":false,"completePipelineId":7,"completeStageId":19,"assigneeId":null,"assigneeEmail":null,"value":null,"currency":null,"sourceIds":[],"createdAt":null,"closedAt":null}', now() - interval '2 hours');
      INSERT INTO lead_tracking_inbox (key, lead_id) VALUES ('legacy-999', 999)`)
    const fetcher = vi.fn(() => {
      throw new Error('Unrelated lead must not be fetched')
    })
    vi.stubGlobal('fetch', fetcher)
    await refreshTrackedLead(999)
    expect(await readTrackedLead(999)).toEqual({ current: null, history: [] })
    expect(await processLeadTracking(true)).toMatchObject({
      processed: 1,
      pending: 0,
    })
    expect(fetcher).not.toHaveBeenCalled()
  },
)

it.skipIf(!enabled)(
  'schedules a newly created platform lead even when its creation webhook was missed',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (404, now())',
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, options) => {
        const request = JSON.parse(options.body)
        expect(request.method).toBe('getLead')
        expect(request.params.leadId).toBe(404)
        return Response.json({
          result: {
            id: 404,
            rev: 'first',
            status: 0,
            milestone: null,
            stageset: null,
            assignee: null,
            sources: [],
          },
        })
      }),
    )
    expect(await processLeadTracking(true)).toMatchObject({
      processed: 0,
      pending: 1,
    })
    expect(await processLeadTracking(true)).toMatchObject({
      processed: 1,
      failed: 0,
    })
    const result = await readTrackedLead(404)
    expect(result.current?.snapshot).toMatchObject({
      status: 'open',
      value: null,
      currency: null,
    })
    expect(result.history).toHaveLength(1)
    expect(result.history[0]).toMatchObject({
      kind: 'baseline',
      previous: null,
      current: { value: null, currency: null },
    })
    await refreshTrackedLead(404)
    expect((await readTrackedLead(404)).history).toHaveLength(1)
    expect(await readTrackedLead(999)).toEqual({ current: null, history: [] })
  },
)

it.skipIf(!enabled)(
  'tracks Complete and Won independently, preserving baseline and reopening without invented dates',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (101, now())',
    )
    const lead = {
      id: 101,
      rev: 'initial',
      description: 'Synthetic advertiser',
      status: 1,
      milestone: { id: 18, name: 'Proposal' },
      stageset: { id: 7, name: 'Sales' },
      assignee: { id: 3, entityType: 'Users', emails: ['first@example.test'] },
      value: { amount: 1250.5, currency: 'USD' },
      createdTime: '2026-11-01T12:00:00+0000',
      sources: [{ id: 35 }],
    }
    const fetcher = vi
      .fn()
      .mockImplementation(async () => Response.json({ result: lead }))
    vi.stubGlobal('fetch', fetcher)
    await refreshTrackedLead(101)
    let result = await readTrackedLead(101)
    expect(result.current?.snapshot).toMatchObject({
      status: 'pending',
      isComplete: false,
      stageId: 18,
      pipelineId: 7,
    })
    expect(result.history).toHaveLength(1)
    expect(result.history[0]).toMatchObject({
      kind: 'baseline',
      occurredAt: null,
      previous: null,
    })

    lead.rev = 'complete'
    lead.milestone = { id: 19, name: 'Complete' }
    await refreshTrackedLead(101)
    lead.rev = 'won'
    lead.status = 10
    await refreshTrackedLead(101)
    await refreshTrackedLead(101)
    result = await readTrackedLead(101)
    expect(result.history.map((entry: { kind: string }) => entry.kind)).toEqual(
      ['baseline', 'stage', 'status'],
    )
    expect(result.history[1].current).toMatchObject({
      isComplete: true,
      status: 'pending',
    })
    expect(result.history[2]).toMatchObject({
      occurredAt: null,
      previous: { status: 'pending' },
      current: {
        status: 'won',
        value: '1250.5',
        assigneeEmail: 'first@example.test',
      },
    })

    lead.rev = 'reopened'
    lead.status = 0
    lead.assignee.emails = ['second@example.test']
    lead.value.amount = 0
    await refreshTrackedLead(101)
    result = await readTrackedLead(101)
    expect(result.current?.snapshot).toMatchObject({
      status: 'open',
      isComplete: true,
      value: '0',
    })
    expect(result.history).toHaveLength(4)
    expect(result.history[2].current.assigneeEmail).toBe('first@example.test')

    // Same stage name/ID in a different pipeline must not count as Complete.
    lead.rev = 'other-pipeline'
    lead.stageset.id = 8
    await refreshTrackedLead(101)
    expect((await readTrackedLead(101)).current?.snapshot.isComplete).toBe(
      false,
    )

    // Invalid API responses must never turn a known opportunity into an open lead.
    fetcher.mockResolvedValueOnce(
      Response.json({ error: { message: 'Unavailable' } }),
    )
    await expect(refreshTrackedLead(101)).rejects.toThrow()
    expect((await readTrackedLead(101)).history).toHaveLength(5)
  },
)

it.skipIf(!enabled)(
  'rejects a stale in-flight fetch instead of undoing a newer win',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (202, now())',
    )
    const lead = {
      id: 202,
      rev: 'a',
      status: 0,
      milestone: { id: 18, name: 'Proposal' },
      stageset: { id: 7, name: 'Sales' },
      assignee: null,
      value: null,
      sources: [],
    }
    const fetcher = vi.fn().mockResolvedValue(Response.json({ result: lead }))
    vi.stubGlobal('fetch', fetcher)
    await refreshTrackedLead(202)
    let release!: (response: Response) => void
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    fetcher.mockImplementationOnce(() => {
      entered()
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    })
    const stale = refreshTrackedLead(202)
    const rejected = expect(stale).rejects.toThrow('superseded')
    await waiting
    fetcher.mockResolvedValueOnce(
      Response.json({ result: { ...lead, rev: 'won', status: 10 } }),
    )
    await refreshTrackedLead(202)
    release(
      Response.json({
        result: {
          ...lead,
          rev: 'stale-complete',
          milestone: { id: 19, name: 'Complete' },
        },
      }),
    )
    await rejected
    const result = await readTrackedLead(202)
    expect(result.current?.snapshot).toMatchObject({
      status: 'won',
      isComplete: false,
    })
    expect(result.history).toHaveLength(2)
  },
)

it.skipIf(!enabled)(
  'reconciles missing webhooks and handles duplicate change deliveries through protected endpoints',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (303, now())',
    )
    const { POST: webhook } = await import('../app/api/webhooks/nutshell/route')
    vi.stubEnv('CRON_SECRET', 'synthetic-cron')
    vi.stubEnv('NUTSHELL_WEBHOOK_SECRET', 's'.repeat(32))
    vi.stubEnv('NUTSHELL_NOTIFICATIONS_ENABLED', 'false')
    const lead = {
      id: 303,
      rev: 'a',
      status: 0,
      milestone: { id: 18, name: 'Proposal' },
      stageset: { id: 7, name: 'Sales' },
      assignee: null,
      value: null,
      sources: [{ id: 115 }],
    }
    const fetcher = vi
      .fn()
      .mockImplementation(async (_url: string, options: RequestInit) => {
        const body = JSON.parse(String(options.body))
        expect(body.method).toBe('getLead')
        expect(body.params.leadId).toBe(303)
        return Response.json({ result: lead })
      })
    vi.stubGlobal('fetch', fetcher)
    const reconciliation = () =>
      new Request('http://localhost/api/nutshell/reconcile-leads', {
        method: 'POST',
        body: JSON.stringify({ page: 1 }),
      })
    const retry = () =>
      new Request('http://localhost/api/cron/process-lead-tracking', {
        headers: { authorization: 'Bearer synthetic-cron' },
      })
    const history = () =>
      read(new Request('http://localhost/api/nutshell/lead-tracking/303'), {
        params: Promise.resolve({ id: '303' }),
      })
    session.role = 'user'
    expect((await reconcile(reconciliation())).status).toBe(403)
    expect((await history()).status).toBe(403)
    expect(fetcher).not.toHaveBeenCalled()
    session.role = 'admin'
    expect(await (await reconcile(reconciliation())).json()).toEqual({
      queued: 1,
      nextPage: null,
    })
    expect(await (await processCron(retry())).json()).toMatchObject({
      processed: 1,
      failed: 0,
    })
    expect((await (await history()).json()).history).toHaveLength(1)

    lead.rev = 'booked'
    lead.status = 10
    lead.milestone = { id: 19, name: 'Complete' }
    const event = () =>
      new Request(
        `http://localhost/api/webhooks/nutshell?token=${'s'.repeat(32)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            events: [
              {
                id: '3031-events',
                payloadType: 'leads',
                action: 'update',
                createdTime: 1796212800,
                links: { payloads: ['303-leads', '999-leads'] },
              },
            ],
          }),
        },
      )
    expect(await (await webhook(event())).json()).toMatchObject({
      trackingAccepted: 1,
    })
    expect(await (await webhook(event())).json()).toMatchObject({
      trackingAccepted: 0,
    })
    expect((await processCron(new Request(retry().url))).status).toBe(401)
    expect((await (await history()).json()).history).toHaveLength(1)
    // Flush the webhook's post-response work, not a scheduled recovery call.
    for (const task of tasks) await task()
    const result = await (await history()).json()
    expect(result.current.snapshot).toMatchObject({
      isComplete: true,
      status: 'won',
    })
    expect(result.history).toHaveLength(3)
    expect(result.history[2]).toMatchObject({
      occurredAt: null,
      triggerEventId: '3031-events',
      triggerEventAt: '2026-12-02T12:00:00.000Z',
    })

    // Reopening with no delivered webhook is recovered by reconciliation.
    lead.rev = 'reopened'
    lead.status = 0
    await reconcile(reconciliation())
    await processCron(retry())
    expect((await (await history()).json()).current.snapshot.status).toBe(
      'open',
    )
    expect((await (await history()).json()).history).toHaveLength(4)
    // Replayed webhook after reopening cannot replay its embedded old state.
    await webhook(event())
    await processCron(retry())
    expect((await (await history()).json()).history).toHaveLength(4)
  },
)

it.skipIf(!enabled)(
  'failed recovery leads do not starve later stale leads',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) SELECT id, now() FROM generate_series(601,606) id',
    )
    // Disposable fixture: six equally old leads exceed one five-lead recovery batch.
    await pool.query(
      'TRUNCATE lead_tracking_history, lead_tracking_inbox, lead_tracking_state',
    )
    let unavailable = false
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, options: RequestInit) => {
        const { params } = JSON.parse(String(options.body))
        if (unavailable && params.leadId < 606)
          return Response.json({ error: { code: 503 } })
        return Response.json({
          result: {
            id: params.leadId,
            rev: unavailable ? 'won' : 'initial',
            status: unavailable ? 10 : 0,
            milestone: { id: 19, name: 'Complete' },
            stageset: { id: 7, name: 'Sales' },
            assignee: null,
            value: null,
            sources: [],
          },
        })
      }),
    )
    for (let leadId = 601; leadId <= 606; leadId++)
      await refreshTrackedLead(leadId)
    await pool.query(
      "UPDATE lead_tracking_state SET synced_at = now() - interval '2 hours'",
    )
    unavailable = true
    await processLeadTracking(true)
    expect(await processLeadTracking(true)).toMatchObject({
      processed: 0,
      failed: 5,
    })
    await processLeadTracking(true)
    expect((await readTrackedLead(606)).current?.snapshot.status).toBe('won')
    expect((await readTrackedLead(601)).current?.snapshot.status).toBe('open')
  },
)
