import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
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

const enabled = process.env.BILLBOARD_TRACKING_TEST === '1'
let directory: string
let pool: Pool
let db: ReturnType<typeof drizzle>
let started = false
const session = vi.hoisted(() => ({ role: 'admin' }))
const tasks = vi.hoisted<Array<() => Promise<unknown>>>(() => [])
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
    await pool.query(`TRUNCATE nutshell_leads, web_leads, lead_tracking_history, lead_tracking_inbox, lead_tracking_state, lead_notifications, nutshell_webhook_inbox CASCADE;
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
  'drains more than five due events nightly and leaves future work pending',
  async () => {
    await pool.query(`INSERT INTO lead_tracking_inbox (key, lead_id, next_attempt_at)
      SELECT id::text, 999, now() FROM generate_series(1, 6) id
      UNION ALL SELECT 'later', 999, now() + interval '1 hour'`)
    expect(await processLeadTracking()).toEqual({
      processed: 6,
      failed: 0,
      pending: 1,
    })
  },
)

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
    expect(await processLeadTracking()).toMatchObject({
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
    expect(await processLeadTracking()).toMatchObject({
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

    lead.rev = 'other-pipeline'
    lead.stageset.id = 8
    await refreshTrackedLead(101)
    expect((await readTrackedLead(101)).current?.snapshot.isComplete).toBe(
      false,
    )

    fetcher.mockResolvedValueOnce(
      Response.json({ error: { message: 'Unavailable' } }),
    )
    await expect(refreshTrackedLead(101)).rejects.toThrow()
    expect((await readTrackedLead(101)).history).toHaveLength(5)
  },
)

it.skipIf(!enabled).each([
  [undefined, 'missing'],
  [null, 'missing'],
  [[], 'missing'],
  ['not-an-array', 'invalid'],
  [[null], 'invalid'],
] as const)('reports CRM Assignee emails %j as %s', async (emails, issue) => {
  await pool.query(
    'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (42, now())',
  )
  vi.stubGlobal('fetch', async () =>
    Response.json({
      result: {
        id: 42,
        rev: 'one',
        status: 10,
        milestone: { id: 19, name: 'Complete' },
        stageset: { id: 7, name: 'Sales' },
        sources: [],
        assignee: { id: 7, entityType: 'Users', emails },
      },
    }),
  )
  await refreshTrackedLead(42)
  expect((await readTrackedLead(42)).current?.snapshot).toMatchObject({
    assigneeId: 'Users:7',
    assigneeEmail: null,
    assigneeEmailIssue: issue,
  })
})

it.skipIf(!enabled)(
  'records outcomes by verified ID despite incomplete assignee data and rejects another lead',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (42, now())',
    )
    const lead = {
      id: 42,
      rev: 'one',
      status: 10,
      milestone: { id: 19, name: 'Complete' },
      stageset: { id: 7, name: 'Sales' },
      sources: [],
      value: { amount: 1200, currency: 'USD' },
    }
    const respond = (assignee?: unknown) =>
      vi.stubGlobal('fetch', async () =>
        Response.json({ result: { ...lead, assignee } }),
      )
    respond({ id: 7, entityType: 'Users', emails: ['valid@example.test', ''] })
    await refreshTrackedLead(42)
    expect((await readTrackedLead(42)).current?.snapshot).toMatchObject({
      status: 'won',
      isComplete: true,
      value: '1200',
      assigneeId: 'Users:7',
      assigneeEmail: null,
      assigneeEmailIssue: 'invalid',
    })
    lead.status = 12
    respond({
      id: 8,
      entityType: 'Users',
      emails: ['a@example.test', 'b@example.test'],
    })
    await refreshTrackedLead(42)
    expect((await readTrackedLead(42)).current?.snapshot).toMatchObject({
      status: 'cancelled',
      assigneeId: 'Users:8',
      assigneeEmail: null,
      assigneeEmailIssue: 'ambiguous',
    })
    lead.status = 11
    respond()
    await refreshTrackedLead(42)
    expect((await readTrackedLead(42)).current?.snapshot).toMatchObject({
      status: 'lost',
      assigneeId: null,
      assigneeEmail: null,
    })
    lead.id = 43
    respond(null)
    await expect(refreshTrackedLead(42)).rejects.toThrow('identity mismatch')
    expect(
      (await readTrackedLead(42)).history.map((row) => row.current.status),
    ).toEqual(['won', 'cancelled', 'lost'])
  },
)

it.skipIf(!enabled)(
  'records value-only corrections, including currency, missing and zero without duplicate changes',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (42, now())',
    )
    const lead = {
      id: 42,
      rev: 'a',
      status: 10,
      milestone: null,
      stageset: null,
      assignee: null,
      sources: [],
    }
    for (const value of [
      null,
      { amount: '0', currency: 'USD' },
      { amount: '0.00', currency: 'USD' },
      { amount: '0', currency: 'CAD' },
      { amount: '9999999999999999.99', currency: 'CAD' },
      { amount: '9999999999999999.98', currency: null },
      { amount: null, currency: 'CAD' },
      null,
    ]) {
      vi.stubGlobal('fetch', async () =>
        Response.json({ result: { ...lead, value } }),
      )
      await refreshTrackedLead(42)
    }
    const { history } = await readTrackedLead(42)
    expect(
      history.map(({ kind, current }) => [
        kind,
        current.value,
        current.currency,
      ]),
    ).toEqual([
      ['baseline', null, null],
      ['value', '0', 'USD'],
      ['value', '0', 'CAD'],
      ['value', '9999999999999999.99', 'CAD'],
      ['value', '9999999999999999.98', null],
      ['value', null, 'CAD'],
      ['value', null, null],
    ])
  },
)

const created = '2026-01-01T00:00:00Z'
const deadline = '2026-01-02T00:00:00Z'
async function report(cutoff: string, days = 1) {
  return (
    await pool.query(readFileSync('scripts/lead-insights.sql', 'utf8'), [
      created,
      deadline,
      cutoff,
      days,
    ])
  ).rows
}

it.skipIf(!enabled)(
  'observes live work before older backfill jobs and keeps late wins out of conversions',
  async () => {
    await pool.query(`INSERT INTO web_leads (lead_id, created_at, event_id, source_ids, initial_assignee, assignment_event_id)
      VALUES (710, '${created}', '50-events', '{35}', '2-users', '51-events');
      INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) VALUES (711, now());
      INSERT INTO lead_tracking_inbox (key, lead_id, next_attempt_at) VALUES
        ('backfill:pilot:710', 710, now() - interval '1 hour'), ('live', 711, now())`)
    vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
      const { leadId } = JSON.parse(String(options.body)).params
      return Response.json({
        result: {
          id: leadId,
          rev: 'first',
          status: 10,
          milestone: { id: 19, name: 'Complete' },
          stageset: { id: 7, name: 'Sales' },
          assignee: null,
          sources: [{ id: 35 }],
        },
      })
    })
    expect(await processLeadTracking()).toMatchObject({
      processed: 2,
      failed: 0,
    })
    const live = await readTrackedLead(711)
    const historical = await readTrackedLead(710)
    expect(live.history[0].id).toBeLessThan(historical.history[0].id)
    expect(await report(new Date().toISOString())).toMatchObject([
      {
        lead_id: 710,
        created_at: new Date(created),
        target: 'baseline_qualified',
        first_conversion_at: null,
        denominator: 0,
      },
    ])
  },
)

it.skipIf(!enabled)(
  'includes a late web lead only from its exact enrollment cutoff',
  async () => {
    await pool.query(
      `INSERT INTO web_leads (lead_id, created_at, enrolled_at, event_id, source_ids, initial_assignee, assignment_event_id)
    VALUES (710, $1, $2, '50-events', '{35}', '2-users', '51-events')`,
      [created, deadline],
    )
    expect(await report('2026-01-01T23:59:59.999Z')).toEqual([])
    expect(await report(deadline)).toMatchObject([
      {
        lead_id: 710,
        created_at: new Date(created),
        web_enrolled_at: new Date(deadline),
        target: 'unavailable',
      },
    ])
  },
)

async function observe(
  id: number,
  at: string,
  status: number,
  stage: number,
  amount: string | null = null,
  currency = 'USD',
  pipeline = 7,
  budget?: string | number | { amount: string; currency: string },
) {
  vi.setSystemTime(new Date(at))
  try {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        result: {
          id,
          rev: at,
          status,
          milestone: { id: stage, name: 'Stage' },
          stageset: { id: pipeline, name: 'Pipeline' },
          assignee: null,
          description: 'private',
          sources: [],
          customFields: { Budget: budget, Other: 'private' },
          value: amount === null ? null : { amount, currency },
        },
      }),
    )
    await refreshTrackedLead(id)
  } finally {
    vi.useRealTimers()
  }
}

it.skipIf(!enabled)(
  'retains unchanged coverage across later refreshes without inventing history or bridging gaps',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) SELECT id,$1 FROM generate_series(1,3) id',
      [created],
    )
    const cutoff = '2026-01-04T00:00:00Z'
    for (const id of [1, 2, 3]) {
      await observe(id, created, 0, 18)
      await observe(id, id === 2 ? '2026-01-02T00:00:01Z' : deadline, 0, 18)
      await observe(id, '2026-01-03T00:00:00Z', 0, 18)
      if (id !== 3) await observe(id, cutoff, 0, 18)
      await observe(id, '2026-01-04T01:00:00Z', id === 1 ? 10 : 0, 19, '1200')
    }
    expect(await report(cutoff, 3)).toMatchObject([
      {
        target: 'negative',
        last_observed_at: new Date(cutoff),
        qualified: false,
        latest_amount: null,
        denominator: 1,
      },
      { target: 'coverage_gap' },
      { target: 'coverage_gap' },
    ])
    expect((await readTrackedLead(1)).history.map((row) => row.kind)).toEqual([
      'baseline',
      'stage',
      'status',
    ])
  },
)

it.skipIf(!enabled)(
  'compares only exact requested cities with matching four-week prices',
  async () => {
    const budget = {
      low: '200',
      currency: 'USD',
      scope: 'market',
      period: 'four_week',
    }
    for (const lead of [1, 2, 3, 4]) {
      const id = crypto.randomUUID()
      const inquiry = {
        id,
        primary: true,
        city: lead === 3 ? 'Aurora' : 'Denver',
        state: 'CO',
        area: '',
        status: 'available',
        pricing: {
          city: 'Denver',
          state: 'CO',
          matchPrecision: lead === 2 ? 'broader' : 'city_state',
          source: 'four_week',
          ranges: [
            {
              period: 'four_week',
              currency: 'USD',
              low: lead === 4 ? '201' : '200',
            },
          ],
        },
      }
      await pool.query(
        `WITH added AS (INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at,intake) VALUES ($1,$2,$3) RETURNING id)
    INSERT INTO lead_market_inquiries(id,lead_id,inquiry) SELECT $4,id,$5 FROM added`,
        [lead, created, { version: 1, budget }, id, inquiry],
      )
    }
    expect((await report(deadline)).map((row) => row.budget_fit)).toEqual([
      true,
      null,
      null,
      false,
    ])
  },
)

it.skipIf(!enabled)(
  'keeps later Nutshell budgets out of creation features and contract values',
  async () => {
    await pool.query(
      `INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at,intake) VALUES (101,$1,$2)`,
      [created, { version: 1, rateEstimate: { text: '$900' } }],
    )
    await observe(101, created, 0, 1)
    const later = '2026-01-01T02:00:00Z'
    await observe(101, later, 0, 1, null, 'USD', 7, {
      amount: '2000.50',
      currency: 'EUR',
    })
    await observe(101, deadline, 0, 1, null, 'USD', 7, 0)
    expect((await report(created))[0]).toMatchObject({
      nutshell_budget: null,
      budget_signal_source: 'ballpark',
      budget_signal: { text: '$900' },
    })
    expect((await report(later))[0]).toMatchObject({
      nutshell_budget: { low: '2000.50', currency: 'EUR' },
      budget_signal_source: 'nutshell',
      latest_amount: null,
    })
    const [row] = await report(deadline)
    expect(row).toMatchObject({
      nutshell_budget: { low: '0' },
      latest_amount: null,
      budget_fit: null,
    })
    expect(row.intake).not.toHaveProperty('budget')
    expect(JSON.stringify(row)).not.toContain('private')
  },
)

it.skipIf(!enabled)(
  'reports one contract across inquiries and simultaneous changes, as of cutoff',
  async () => {
    await pool.query(
      `INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at,intake,call_transcript)
    VALUES (101,$1,$2,'private'), (102,$1,null,null), (103,$3,null,null)`,
      [
        created,
        {
          version: 1,
          budget: {
            text: '200',
            low: '200',
            high: '200',
            period: 'four_week',
            currency: 'USD',
            scope: 'campaign',
          },
        },
        deadline,
      ],
    )
    for (const [index, city] of ['A', 'B', 'A'].entries()) {
      const id = crypto.randomUUID()
      await pool.query(
        `INSERT INTO lead_market_inquiries(id,lead_id,inquiry) SELECT $1,id,$2 FROM nutshell_leads WHERE nutshell_lead_id=101`,
        [
          id,
          {
            id,
            primary: index === 0,
            city,
            state: 'CA',
            area: '',
            requestedAt: created,
            status: index ? 'unpriced' : 'available',
            pricing: index
              ? undefined
              : {
                  locationId: null,
                  city,
                  state: 'CA',
                  market: null,
                  target: city,
                  lookedUpAt: created,
                  source: 'default',
                  ranges: [
                    {
                      label: 'Default',
                      text: '100',
                      low: '100',
                      currency: 'USD',
                      period: 'four_week',
                    },
                  ],
                },
          },
        ],
      )
    }
    await observe(101, created, 1, 18)
    await observe(101, deadline, 10, 19, '16200')
    const correction = '2026-01-02T01:00:00Z'
    await observe(101, correction, 10, 19, '17000')
    await observe(101, '2026-01-02T02:00:00Z', 0, 19)
    await observe(101, '2026-01-02T03:00:00Z', 10, 19, '17000')
    const rows = await report(deadline)
    expect(JSON.stringify(rows)).not.toContain('private')
    expect(rows).toMatchObject([
      {
        lead_id: 101,
        channel: 'call',
        original_budget: { low: '200' },
        won_amount: '16200',
        market_count: 3,
        priced_count: 1,
        budget_fit: null,
        first_conversion_at: new Date(deadline),
        first_amount: '16200',
        first_currency: 'USD',
        latest_amount: '16200',
        qualified: true,
        current_won_total: '16200',
        target: 'positive',
        denominator: 1,
        excluded: 1,
      },
      {
        lead_id: 102,
        market_count: 0,
        intake: null,
        status: 'unknown',
        qualified: null,
        target: 'unavailable',
      },
    ])
    expect(rows[0].inquiries[0].pricing.source).toBe('default')
    expect(rows[0].inquiries[0].marketLeadCount).toBe(1)
    expect((await report(created))[0]).toMatchObject({
      status: 'pending',
      target: 'immature',
      first_amount: null,
    })
    expect((await report(correction))[0]).toMatchObject({
      latest_amount: '17000',
      current_won_total: '17000',
      first_amount: '16200',
    })
    expect((await report('2026-01-02T02:00:00Z'))[0]).toMatchObject({
      qualified: false,
      current_won_total: null,
      first_amount: '16200',
    })
    expect((await report('2026-01-02T03:00:00Z'))[0]).toMatchObject({
      qualified: true,
      current_won_total: '17000',
      first_amount: '16200',
    })
  },
)

it.skipIf(!enabled)(
  'separates baseline, missing coverage, observed negatives and both orders of qualification by currency',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) SELECT id,$1 FROM generate_series(1,6) id',
      [created],
    )
    await observe(1, created, 10, 19, '1.10')
    await observe(2, created, 10, 19, '100', 'USD', 8)
    await observe(3, created, 0, 19)
    await observe(4, created, 11, 18)
    await observe(5, created, 12, 18)
    await observe(6, created, 10, 18)
    await observe(2, '2026-01-01T23:59:59Z', 10, 19, '1.20')
    await observe(3, deadline, 10, 19)
    await observe(4, deadline, 11, 18)
    await observe(6, deadline, 10, 18, '10', 'CAD')
    await observe(6, '2026-01-02T00:00:01Z', 10, 19, '0', 'CAD')
    expect(await report('2026-01-02T00:00:01Z')).toMatchObject([
      {
        target: 'baseline_qualified',
        first_conversion_at: null,
        current_won_total: '2.30',
      },
      { target: 'positive', first_amount: '1.20', current_won_total: '2.30' },
      {
        target: 'positive',
        qualified: true,
        latest_amount: null,
        latest_currency: null,
      },
      { target: 'negative', status: 'lost' },
      { target: 'coverage_gap', status: 'cancelled' },
      {
        target: 'negative',
        qualified: true,
        latest_currency: 'CAD',
        current_won_total: '0',
      },
    ])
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
    expect(tasks).toHaveLength(0)
    await processCron(retry())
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

    lead.rev = 'reopened'
    lead.status = 0
    await reconcile(reconciliation())
    await processCron(retry())
    expect((await (await history()).json()).current.snapshot.status).toBe(
      'open',
    )
    expect((await (await history()).json()).history).toHaveLength(4)
    await webhook(event())
    await processCron(retry())
    expect((await (await history()).json()).history).toHaveLength(4)
  },
)

it
  .skipIf(!enabled)
  .each([
    'assignee_email_ambiguous',
    'company_join_missing',
    'display_name_missing',
    'unsafe_lead_url',
    'account_links_missing',
  ])(
  'enrolls a verified web lead once while notification is pending: %s',
  async (reason) => {
    const { processLeadNotifications } =
      await import('./lead-notifications/processor')
    vi.stubEnv('NUTSHELL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('LEAD_NOTIFICATIONS_LAUNCH_CUTOFF', '2025-01-01T00:00:00Z')
    vi.stubEnv('LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST', 'first@example.test')
    const id = '506-leads'
    await pool.query(
      `INSERT INTO nutshell_webhook_inbox (event_id,lead_id) VALUES ('510-events','506-leads')`,
    )
    const lead = {
      leads: [
        {
          id,
          name: reason === 'display_name_missing' ? ' ' : 'Example',
          createdTime: { timestamp: 1800000000 },
          htmlUrl:
            reason === 'unsafe_lead_url'
              ? undefined
              : 'https://app.nutshell.com/lead/506',
          links: {
            sources: ['35-sources'],
            accounts:
              reason === 'account_links_missing'
                ? undefined
                : reason === 'company_join_missing'
                  ? ['20-accounts']
                  : [],
          },
        },
      ],
    }
    const emails = ['first@example.test']
    if (reason === 'assignee_email_ambiguous')
      emails.push('second@example.test')
    const history = {
      meta: {},
      events: [
        {
          id: '510-events',
          createdTime: 1800000000,
          payloadType: 'leads',
          action: 'create',
          links: { payloads: [id] },
        },
        {
          id: '511-events',
          createdTime: 1800000001,
          payloadType: 'assignments',
          action: 'create',
          links: { payloads: ['202-assignments'] },
        },
      ],
      payloads: [
        {
          id: '202-assignments',
          type: 'assignments',
          links: {
            assigneeEntity: '302-users',
            assignmentEntity: id,
            replacedEntityAssignment: null,
          },
        },
      ],
      assigneeEntity: [{ id: '302-users', type: 'users', emails }],
    }
    const run = () =>
      processLeadNotifications({
        leadIds: [id],
        fetcher: async (url) =>
          Response.json(String(url).includes('/events?') ? history : lead),
      })
    await run()
    expect(
      (
        await pool.query(
          `SELECT status,last_reason FROM nutshell_webhook_inbox WHERE lead_id='506-leads'`,
        )
      ).rows,
    ).toEqual([{ status: 'pending', last_reason: reason }])
    expect(
      (
        await pool.query(
          `SELECT id FROM lead_notifications WHERE id='506-leads'`,
        )
      ).rowCount,
    ).toBe(0)
    expect(
      (
        await pool.query(
          `SELECT initial_assignee,assignment_event_id FROM web_leads WHERE lead_id=506`,
        )
      ).rows,
    ).toEqual([
      { initial_assignee: '302-users', assignment_event_id: '511-events' },
    ])
    emails.length = 1
    lead.leads[0].name = 'Example'
    lead.leads[0].htmlUrl = 'https://app.nutshell.com/lead/506'
    lead.leads[0].links.accounts = []
    await pool.query(
      `UPDATE nutshell_webhook_inbox SET next_attempt_at=now() WHERE lead_id='506-leads'`,
    )
    await run()
    expect(
      (
        await pool.query(
          `SELECT id FROM lead_notifications WHERE id='506-leads'`,
        )
      ).rowCount,
    ).toBe(1)
    expect(
      (
        await pool.query(
          'SELECT lead_id FROM lead_tracking_inbox WHERE lead_id=506',
        )
      ).rowCount,
    ).toBe(1)
  },
)

it.skipIf(!enabled)(
  'tracks verified web notifications after cleanup without enrolling unrelated leads',
  async () => {
    const hydration = await import('./lead-notifications/hydrate')
    const { POST: webhook } = await import('../app/api/webhooks/nutshell/route')
    const { deleteExpiredNotifications } =
      await import('./lead-notifications/store')
    vi.stubEnv('NUTSHELL_WEBHOOK_SECRET', 's'.repeat(32))
    vi.stubEnv('NUTSHELL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('LEAD_NOTIFICATIONS_LAUNCH_CUTOFF', '2025-01-01T00:00:00Z')
    vi.stubEnv('LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST', 'rep@example.test')
    const hydrate = vi
      .spyOn(hydration, 'hydrateLead')
      .mockImplementation(async (id) =>
        id === '505-leads'
          ? {
              status: 'eligible',
              sourceIds: [115],
              companyName: 'Company',
              leadCreatedAt: new Date(created),
              leadUrl: 'https://app.nutshell.com/lead/505',
              assigneeEmail: 'rep@example.test',
              assigneeId: '2-users',
              assignmentEventId: '1-events',
            }
          : { status: 'excluded', reason: 'source_or_cutoff' },
      )
    const send = (action: string, event: number) =>
      webhook(
        new Request(
          `http://localhost/api/webhooks/nutshell?token=${'s'.repeat(32)}`,
          {
            method: 'POST',
            body: JSON.stringify({
              events: [
                {
                  id: `${event}-events`,
                  payloadType: 'leads',
                  action,
                  links: { payloads: ['505-leads', '999-leads'] },
                },
              ],
            }),
          },
        ),
      )
    try {
      await send('create', 5001)
      await Promise.all(tasks.map((task) => task()))
      await pool.query(
        `UPDATE web_leads SET enrolled_at='2026-01-01T00:05:00Z' WHERE lead_id=505`,
      )
      await pool.query(
        `UPDATE lead_notifications SET cleared_at=now()-interval '8 days'`,
      )
      expect(await deleteExpiredNotifications()).toBe(1)
      const customFields = {
        "ADV's Budget": '$700 per month',
        Budget: '100',
        'Rate Estimate': '$950',
        'Target Market(s) - City/State/Area': 'Denver, CO',
        'Notes:': 'private',
      }
      const outcome = { id: 7, description: 'Price above budget' }
      vi.stubGlobal('fetch', async () =>
        Response.json({
          result: {
            id: 505,
            rev: 'a',
            status: 12,
            outcome,
            milestone: null,
            stageset: null,
            assignee: null,
            sources: [{ id: 35 }],
            customFields,
            value: { amount: 6000, currency: 'USD' },
          },
        }),
      )
      vi.setSystemTime(new Date('2026-01-01T01:00:00Z'))
      expect(await processLeadTracking()).toMatchObject({
        processed: 1,
        failed: 0,
      })
      customFields['Rate Estimate'] = '$990'
      expect(await (await send('update', 5002)).json()).toMatchObject({
        trackingAccepted: 1,
      })
      expect(await (await send('update', 5002)).json()).toMatchObject({
        trackingAccepted: 0,
      })
      await processLeadTracking()
      outcome.id = 8
      outcome.description = 'No response'
      vi.setSystemTime(new Date('2026-01-01T02:00:00Z'))
      await refreshTrackedLead(505)
      await refreshTrackedLead(505)
      const { history } = await readTrackedLead(505)
      expect(history.map((row) => row.kind)).toEqual([
        'baseline',
        'value',
        'details',
      ])
      expect(history[0].triggerEventId).toBe('5001-events')
      expect(history[1].triggerEventId).toBe('5002-events')
      expect(history[2].previous?.outcome).toEqual({
        id: 7,
        description: 'Price above budget',
      })
      expect(JSON.stringify(history)).not.toContain('private')
      expect(history[0].current).toMatchObject({
        budget: { low: '700' },
        rateEstimate: { low: '950' },
        value: '6000',
      })
      expect(await report(deadline)).toMatchObject([
        {
          lead_id: 505,
          channel: 'web',
          web_source_ids: [115],
          source_ids: [35],
          initial_assignee: '2-users',
          outcome,
          campaign: { market: 'Denver, CO' },
          intake: null,
          nutshell_budget: { low: '700' },
          nutshell_rate_estimate: { low: '990' },
          latest_amount: '6000',
          won_amount: null,
        },
      ])
      expect(
        (
          await pool.query(
            'SELECT * FROM nutshell_leads WHERE nutshell_lead_id=505',
          )
        ).rowCount,
      ).toBe(0)
    } finally {
      hydrate.mockRestore()
      vi.useRealTimers()
    }
  },
)

it.skipIf(!enabled)(
  'failed recovery leads do not starve later stale leads',
  async () => {
    await pool.query(
      'INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) SELECT id, now() FROM generate_series(601,606) id',
    )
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
    expect(await processLeadTracking()).toMatchObject({
      processed: 1,
      failed: 5,
    })
    expect((await readTrackedLead(606)).current?.snapshot.status).toBe('won')
    expect((await readTrackedLead(601)).current?.snapshot.status).toBe('open')
  },
)
