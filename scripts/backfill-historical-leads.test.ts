import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import * as files from 'node:fs/promises'
import { resolve } from 'node:path'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { GET } from '../app/api/cron/backfill-historical-leads/route'
import { backfillHistoricalLeads } from './backfill-historical-leads'

const enabled = process.env.BILLBOARD_TRACKING_TEST === '1'
const test = it.skipIf(!enabled)
const scope = {
  environment: 'test',
  accountId: 'synthetic',
  assigneeId: 'Users:21',
  operator: 'tester',
}
const start = '2026-09-01T00:00:00Z'
const end = '2026-12-29T00:00:00Z'
const created = Date.parse(start) / 1000
let root: string
let pool: Pool
let started = false
let args: string[]
let manifest: string
vi.mock(import('node:fs/promises'), async (original) => ({
  ...(await original()),
}))
vi.mock('@/db', () => ({
  getPgPool: async () => pool,
  getDb: async () => drizzle(pool),
}))

beforeAll(async () => {
  if (!enabled) return
  const parent = resolve('.amp/in/orb-backup')
  mkdirSync(parent, { recursive: true })
  root = mkdtempSync(`${parent}/historical-`)
  const realpath = files.realpath
  vi.spyOn(files, 'realpath').mockImplementation(async (path) => {
    const directory = await realpath(path)
    return directory.startsWith(`${root}/`)
      ? directory.slice(root.length)
      : directory
  })
  const directory = `${root}/pg`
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
      `${root}/log`,
      '-o',
      "-h 127.0.0.1 -p 54347 -k ''",
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  pool = new Pool({
    host: '127.0.0.1',
    port: 54347,
    user: 'postgres',
    database: 'postgres',
  })
  await pool.query('CREATE EXTENSION vector')
  for (const migration of readMigrationFiles({ migrationsFolder: 'drizzle' }))
    for (const sql of migration.sql) await pool.query(sql)
  vi.stubEnv('HISTORICAL_LEADS_ENVIRONMENT', 'test')
  vi.stubEnv('NUTSHELL_CAPTURE_ACCOUNT_ID', 'synthetic')
  vi.stubEnv('NUTSHELL_API_KEY', 'synthetic')
  vi.stubEnv('NUTSHELL_INTEGRATION_EMAIL', 'integration@example.test')
  vi.stubEnv('NUTSHELL_LEAD_TRACKING_ENABLED', 'true')
  vi.stubEnv('NUTSHELL_EMAIL_CAPTURE_ENABLED', 'true')
  vi.stubEnv('NUTSHELL_COMPLETE_PIPELINE_ID', '7')
  vi.stubEnv('NUTSHELL_COMPLETE_STAGE_ID', '19')
  vi.stubEnv(
    'LEAD_CAPTURE_ENCRYPTION_KEY',
    Buffer.alloc(32, 3).toString('base64'),
  )
}, 30000)

afterAll(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', `${root}/pg`, '-m', 'fast', '-w', 'stop'], {
      stdio: 'pipe',
    })
})

function syntheticCrm(
  ids: number[],
  account = 'synthetic',
  count = ids.length,
) {
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    const meta = { instanceId: account }
    if (url.pathname === '/rest/leads')
      return Response.json({
        meta: { ...meta, count, total: 25982 },
        leads: ids.map((id) => ({ id: `${id}-leads` })),
      })
    if (url.pathname === '/api/v1/json') {
      const { method, params } = JSON.parse(String(init.body))
      if (method === 'findTimeline') return Response.json({ result: [] })
      expect(method).toBe('getLead')
      const id = params.leadId
      return Response.json({
        result: {
          id,
          rev: 'one',
          status: 10,
          milestone: { id: 19, name: 'Complete' },
          stageset: { id: 7, name: 'Sales' },
          createdTime: id === 4 ? end : '2026-09-01T00:00:00+0000',
          assignee: { entityType: 'Users', id: id === 3 ? 22 : 21 },
          sources: [{ id: 35 }],
        },
      })
    }
    const lead =
      url.searchParams.get('entity_id') ?? url.pathname.split('/').at(-1)
    const eventBase = Number.parseInt(String(lead), 10) * 10
    if (url.pathname === '/rest/events')
      return Response.json({
        meta,
        events: [
          {
            id: `${eventBase}-events`,
            createdTime: created,
            payloadType: 'leads',
            action: 'create',
            links: { payloads: [lead] },
          },
          {
            id: `${eventBase + 1}-events`,
            createdTime: created,
            payloadType: 'assignments',
            action: 'create',
            links: { payloads: [`${eventBase + 2}-assignments`] },
          },
        ],
        payloads: [
          {
            id: `${eventBase + 2}-assignments`,
            type: 'assignments',
            links: {
              assignmentEntity: lead,
              assigneeEntity: '13-users',
              replacedEntityAssignment: null,
            },
          },
        ],
      })
    if (!url.pathname.startsWith('/rest/leads/'))
      throw new Error('Unexpected request')
    return Response.json({
      meta,
      leads: [
        {
          id: lead,
          name: 'Sensitive customer',
          createdTime: { timestamp: created },
          links: { sources: ['35-sources'] },
        },
      ],
    })
  })
}

const reviewedExclusions = [101, 102, 103, 104, 105, 106]
const teamScope = {
  assigneeId: undefined,
  assigneeIds: ['Users:21', 'Users:22'],
  excludedLeadIds: reviewedExclusions,
}

function writeScope(overrides: Record<string, unknown> = {}) {
  writeFileSync(args[1], JSON.stringify({ ...scope, ...overrides }), {
    mode: 0o600,
  })
}

beforeEach(async () => {
  if (!enabled) return
  await pool.query(
    'TRUNCATE historical_lead_runs, web_leads, nutshell_leads, lead_records, lead_tracking_history, lead_tracking_inbox, lead_tracking_state, lead_notifications, nutshell_webhook_inbox, lead_discovery_state, rate_limit_buckets CASCADE',
  )
  const directory = mkdtempSync(`${root}/run-`)
  manifest = `${directory}/manifest`
  args = ['--scope', `${directory}/scope`, '--manifest', manifest]
  writeScope()
  syntheticCrm([1])
})

test('one web preview freezes September 1 through December 28 UTC without batch settings or a file audit', async () => {
  writeScope({ start: undefined, end: undefined, limit: undefined })
  vi.stubEnv('HISTORICAL_LEADS_STATE_DIR', undefined)
  const times = [
    '2026-08-31T23:59:59Z',
    '2026-09-01T00:00:00Z',
    '2026-12-28T23:59:59Z',
    '2026-12-29T00:00:00Z',
  ]
  syntheticCrm([10, 11, 12, 13])
  const provider = fetch
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    const response = await provider(input, init)
    const data = await response.json()
    if (url.pathname === '/rest/leads')
      expect(url.searchParams.get('filter[createdTime]')).toBe(
        '2026-09-01T00:00:00Z TO 2026-12-29T00:00:00Z',
      )
    else if (data.result) data.result.createdTime = times[data.result.id - 10]
    else {
      const id = parseInt(
        url.searchParams.get('entity_id') ?? url.pathname.split('/').at(-1)!,
      )
      const timestamp = Date.parse(times[id - 10]) / 1000
      if (data.events)
        for (const event of data.events) event.createdTime = timestamp
      else data.leads[0].createdTime.timestamp = timestamp
    }
    return Response.json(data)
  })
  const { digest, runId } = await backfillHistoricalLeads(args)
  expect(JSON.parse(readFileSync(manifest, 'utf8')).selectedLeadIds).toEqual([
    11, 12,
  ])
  await expect(files.stat(`${manifest}.audit`)).rejects.toMatchObject({
    code: 'ENOENT',
  })
  await backfillHistoricalLeads([...args, '--approve', digest])
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
  await cron()
  expect(
    (await backfillHistoricalLeads(['--report', runId])).enrolledLeadIds,
  ).toEqual([11, 12])
})

test('web preview distinguishes existing calls from unproven cached leads without enrolling either', async () => {
  writeScope({ start: undefined, end: undefined, limit: undefined })
  syntheticCrm([1, 2, 5])
  await pool.query(
    `INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES (2,null),(5,'2026-09-01')`,
  )
  changeCrmResponse('/api/v1/json', (data) => {
    if (data.result.id !== 1) data.result.sources = []
  })
  const { report } = await backfillHistoricalLeads(args)
  expect(report).toMatchObject({
    selected: 1,
    verifiedWeb: 1,
    verifiedCall: 0,
    channels: { call: { alreadyEnrolled: 1, held: 1 } },
  })
})

function changeCrmResponse(
  path: string,
  change: (data: Awaited<ReturnType<Response['json']>>) => void,
) {
  const provider = fetch
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const response = await provider(input, init)
    if (new URL(input).pathname !== path) return response
    const data = await response.json()
    change(data)
    return Response.json(data)
  })
}

function handoffCrm(
  ids: number[],
  overrides: Map<
    number,
    {
      replacement?: string
      deletion?: string
      wrongOwner?: boolean
      lateDeletion?: boolean
      deleteReplacement?: boolean
    }
  >,
) {
  syntheticCrm(ids)
  changeCrmResponse('/rest/events', (data) => {
    const root = data.payloads[0]
    const leadId = parseInt(root.links.assignmentEntity)
    const scenario = overrides.get(leadId) ?? {}
    const replacementId = `${leadId}9-assignments`
    const creation = data.events.find(
      (event: { action: string; payloadType: string }) =>
        event.action === 'create' && event.payloadType === 'assignments',
    )
    data.payloads.push({
      ...root,
      id: replacementId,
      links: {
        ...root.links,
        assigneeEntity: scenario.wrongOwner ? '22-users' : '21-users',
        replacedEntityAssignment: root.id,
      },
    })
    data.events.unshift(
      {
        ...creation,
        action: 'delete',
        id: scenario.deletion ?? `${leadId}3-events`,
        createdTime: created + (scenario.lateDeletion ? 61 : 60),
        links: {
          payloads: [scenario.deleteReplacement ? replacementId : root.id],
        },
      },
      {
        ...creation,
        id: scenario.replacement ?? `${leadId}4-events`,
        createdTime: created + 60,
        links: { payloads: [replacementId] },
      },
    )
  })
}

test.each(['deletion', 'replacement'] as const)(
  'rejects a shared %s event in the preview',
  async (kind) => {
    handoffCrm(
      [1, 2],
      new Map([
        [1, { [kind]: '99-events' }],
        [2, { [kind]: '99-events' }],
      ]),
    )
    await expect(backfillHistoricalLeads(args)).rejects.toThrow(
      'identity_mismatch',
    )
    await expect(files.stat(manifest)).rejects.toMatchObject({ code: 'ENOENT' })
  },
)

test.each(['replacement', 'notification'])(
  'cron rejects a conflicting %s for a handoff outside the current batch',
  async (conflict) => {
    const ids = Array.from({ length: 26 }, (_, i) => i + 10)
    const nextBatchLead = ids[25]
    const reservedEvent = '999-events'
    const changes: Parameters<typeof handoffCrm>[1] = new Map([
      [nextBatchLead, { deletion: reservedEvent }],
    ])
    handoffCrm(ids, changes)
    const { digest } = await backfillHistoricalLeads(args)
    await backfillHistoricalLeads(approvedArgs(digest))
    if (conflict === 'replacement')
      changes.set(ids[0], { replacement: reservedEvent })
    else
      await pool.query(
        `INSERT INTO lead_notifications(id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at)
    VALUES ('1-leads','13-users','rep@example.test',$1,'Private','https://example.test','2026-09-01')`,
        [reservedEvent],
      )
    await expect(tick()).rejects.toThrow('cron failed')
    expect((await readAudit()).failures.at(-1).reason).toBe('identity_mismatch')
    expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
  },
)

test('a handoff held for a conflicting notice still owns its events during cron', async () => {
  const held = 1,
    changed = 2,
    unrelated = 5
  const reservedEvent = '999-events'
  const changes: Parameters<typeof handoffCrm>[1] = new Map([
    [held, { deletion: reservedEvent }],
  ])
  handoffCrm([held, changed, unrelated], changes)
  await insertConflictingNotice()
  const { digest, report } = await backfillHistoricalLeads(args)
  expect(report.reasons.notice_conflict).toBe(1)
  changes.set(changed, { replacement: reservedEvent })
  await expect(enrollOrReport(approvedArgs(digest))).rejects.toThrow(
    'cron failed',
  )
  expect((await readAudit()).failures.at(-1).reason).toBe('identity_mismatch')
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
})

test.each(['held', 'enrolled', 'create-only'])(
  'a later preview cannot reuse a %s handoff event as an initial assignment',
  async (scenario) => {
    handoffCrm([1], new Map([[1, { replacement: '21-events' }]]))
    if (scenario === 'held') await insertConflictingNotice()
    if (scenario === 'create-only')
      changeCrmResponse('/rest/events', (data) => {
        data.events = data.events.filter(
          (event: { action: string }) => event.action !== 'delete',
        )
      })
    const { digest } = await backfillHistoricalLeads(args)
    const result = await enrollOrReport(approvedArgs(digest))
    expect(result.enrolledLeadIds).toEqual(scenario === 'held' ? [] : [1])
    if (scenario === 'held')
      expect(result.report.reasons.notice_conflict).toBe(1)
    syntheticCrm([2])
    await expect(
      backfillHistoricalLeads([...args.slice(0, 3), `${manifest}.next`]),
    ).rejects.toThrow('identity_mismatch')
  },
)

test('a stored conflict outside the current backfill does not block preview, approval or cron', async () => {
  handoffCrm([1], new Map([[1, { replacement: '99-events' }]]))
  await insertConflictingNotice()
  const prior = await backfillHistoricalLeads(args)
  expect(prior.report.reasons.notice_conflict).toBe(1)
  await backfillHistoricalLeads(approvedArgs(prior.digest))
  await pool.query(`INSERT INTO lead_notifications(id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at)
    VALUES ('2-leads','13-users','rep@example.test','99-events','Private','https://example.test','2026-09-01')`)

  const unrelated = 5
  syntheticCrm([unrelated])
  const next = [...args.slice(0, 3), `${manifest}.next`]
  const { digest, runId } = await backfillHistoricalLeads(next)
  await backfillHistoricalLeads(approvedArgs(digest, next))
  expect((await cron()).ok).toBe(true)
  const result = await backfillHistoricalLeads(['--report', runId])
  expect(result.enrolledLeadIds).toEqual([unrelated])
})

test('rejects a handoff event already stored on another lead’s notification', async () => {
  handoffCrm([2], new Map([[2, { deletion: '11-events' }]]))
  await pool.query(`INSERT INTO lead_notifications(id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at)
    VALUES ('1-leads','13-users','rep@example.test','11-events','Private','https://example.test','2026-09-01')`)
  await expect(backfillHistoricalLeads(args)).rejects.toThrow(
    'identity_mismatch',
  )
})

test('single-rep handoffs still require a same-second replacement', async () => {
  handoffCrm([1], new Map())
  changeCrmResponse('/rest/events', (data) => {
    data.events[1].createdTime++
  })
  expect((await backfillHistoricalLeads(args)).report).toMatchObject({
    selected: 0,
    held: 1,
  })
})

test('a team handoff allows one second after deletion and freezes both times', async () => {
  const cases = { valid: 1, late: 2, changed: 5 }
  writeScope(teamScope)
  handoffCrm([...Object.values(cases), ...reviewedExclusions], new Map())
  const delay = new Map([
    [cases.valid, 1],
    [cases.late, 2],
    [cases.changed, 1],
  ])
  changeCrmResponse('/rest/events', (data) => {
    const id = parseInt(data.payloads[0].links.assignmentEntity)
    data.events[1].createdTime += delay.get(id) ?? 0
  })
  const { digest, report } = await backfillHistoricalLeads(args)
  expect(report).toMatchObject({ verifiedWeb: 2, held: 1 })
  delay.set(cases.changed, 0)
  expect((await enrollOrReport(approvedArgs(digest))).enrolledLeadIds).toEqual([
    cases.valid,
  ])
})

test('historical handoffs require a paired deletion and preserve the original assignment across cron', async () => {
  const cases = {
    valid: 1,
    late: 2,
    wrongOwner: 5,
    deletedReplacement: 6,
    changed: 7,
  }
  const changes: Parameters<typeof handoffCrm>[1] = new Map()
  changes.set(cases.late, { lateDeletion: true })
  changes.set(cases.wrongOwner, { wrongOwner: true })
  changes.set(cases.deletedReplacement, { deleteReplacement: true })
  handoffCrm(Object.values(cases), changes)
  const { digest } = await backfillHistoricalLeads(args)
  expect(JSON.parse(readFileSync(manifest, 'utf8')).selectedLeadIds).toEqual([
    cases.valid,
    cases.changed,
  ])
  changes.set(cases.changed, { replacement: '75-events' })
  expect((await enrollOrReport(approvedArgs(digest))).enrolledLeadIds).toEqual([
    cases.valid,
  ])
  expect(
    (
      await pool.query(
        'SELECT lead_id, initial_assignee, assignment_event_id FROM web_leads',
      )
    ).rows,
  ).toEqual([
    {
      lead_id: 1,
      initial_assignee: '13-users',
      assignment_event_id: '11-events',
    },
  ])
  expect((await pool.query('SELECT FROM lead_notifications')).rowCount).toBe(0)
})

function approvedArgs(digest: string, options = args) {
  return [...options, '--approve', digest]
}

async function scheduleDaily(ids: number[]) {
  syntheticCrm(ids)
  writeScope()
  const { digest, report, runId } = await backfillHistoricalLeads(args)
  expect(report.selected).toBe(ids.length)
  const approve = approvedArgs(digest)
  expect(await backfillHistoricalLeads(approve)).toMatchObject({
    report: { newlyEnrolled: 0, schedule: 'scheduled' },
  })
  return { approve, digest, runId }
}

async function cron(secret = 'test-secret') {
  vi.stubEnv('CRON_SECRET', 'test-secret')
  return GET(
    new Request('https://example.test/api/cron/backfill-historical-leads', {
      headers: { authorization: `Bearer ${secret}` },
    }),
  )
}

async function tick() {
  const response = await cron()
  if (!response.ok) throw new Error('cron failed')
  const { rows } = await pool.query('SELECT run_id FROM historical_lead_runs')
  return backfillHistoricalLeads(['--report', rows[0].run_id])
}

async function enrollOrReport(options: string[]) {
  const { rows } = await pool.query('SELECT run_id FROM historical_lead_runs')
  if (rows.length) return backfillHistoricalLeads(['--report', rows[0].run_id])
  await backfillHistoricalLeads(options)
  return tick()
}

async function readAudit() {
  return (await pool.query('SELECT audit FROM historical_lead_runs')).rows[0]
    .audit
}

test('only an authenticated tick can claim a database approval, once across concurrent invocations without operator files', async () => {
  expect(await (await cron()).json()).toEqual({ status: 'idle' })
  const { runId, digest } = await scheduleDaily([1, 2])
  await expect(files.stat(`${manifest}.audit`)).rejects.toMatchObject({
    code: 'ENOENT',
  })
  await files.unlink(manifest)
  await files.unlink(args[1])
  vi.stubEnv('HISTORICAL_LEADS_STATE_DIR', undefined)
  expect((await cron('wrong')).status).toBe(401)
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
  const responses = await Promise.all([cron(), cron()])
  expect(await Promise.all(responses.map((r) => r.json()))).toEqual(
    expect.arrayContaining([{ status: 'idle' }, { status: 'completed' }]),
  )
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(2)
  const provider = vi
    .fn()
    .mockRejectedValue(new Error('report must not contact the provider'))
  vi.stubGlobal('fetch', provider)
  const report = await backfillHistoricalLeads(['--report', runId])
  expect(report).toMatchObject({
    runId,
    digest,
    enrolledLeadIds: [1, 2],
    report: {
      schedule: 'completed',
      newlyEnrolled: 2,
      pending: 2,
      observed: 0,
      sourceVersions: 0,
    },
  })
  expect(await backfillHistoricalLeads(['--report', runId])).toEqual(report)
  expect(provider).not.toHaveBeenCalled()
})

test('a database pause during provider checks prevents the pending enrollment and job from committing', async () => {
  await scheduleDaily([1])
  const provider = fetch
  vi.stubGlobal('fetch', async (...request: Parameters<typeof fetch>) => {
    await pool.query(
      "UPDATE historical_lead_runs SET status='paused' WHERE status='scheduled'",
    )
    return provider(...request)
  })
  await cron()
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
  expect((await pool.query('SELECT FROM lead_tracking_inbox')).rowCount).toBe(0)
  expect(
    (await pool.query('SELECT status FROM historical_lead_runs')).rows,
  ).toEqual([{ status: 'paused' }])
})

function setupTeamExclusions(excludedLeadIds: readonly number[] | undefined) {
  syntheticCrm([...reviewedExclusions, 3])
  writeScope({ ...teamScope, excludedLeadIds })
}

test.each([
  ['missing', undefined],
  ['too few', reviewedExclusions.slice(1)],
  ['duplicate', [...reviewedExclusions.slice(1), reviewedExclusions[1]]],
  ['unmatched', [...reviewedExclusions.slice(1), 999]],
  ['extra', [...reviewedExclusions, 3]],
  ['non-web', reviewedExclusions],
] as const)(
  'rejects team approval with %s exclusions',
  async (scenario, excludedLeadIds) => {
    setupTeamExclusions(excludedLeadIds)
    if (scenario === 'non-web')
      changeCrmResponse('/api/v1/json', (data) => {
        if (data.result.id === reviewedExclusions[0])
          data.result.sources = [{ id: 111 }]
      })
    const { digest } = await backfillHistoricalLeads(args)
    await expect(backfillHistoricalLeads(approvedArgs(digest))).rejects.toThrow(
      'approval_mismatch',
    )
    expect(
      (await pool.query('SELECT FROM historical_lead_runs')).rowCount,
    ).toBe(0)
  },
)

test('cron pauses a stored team run when its six exclusions differ from the preview despite a matching digest', async () => {
  setupTeamExclusions(reviewedExclusions)
  const { digest } = await backfillHistoricalLeads(args)
  await backfillHistoricalLeads(approvedArgs(digest))
  const saved = JSON.parse(readFileSync(manifest, 'utf8'))
  saved.scope.excludedLeadIds[0] = 999
  await pool.query(
    `UPDATE historical_lead_runs SET manifest=$1,
      audit=jsonb_set(audit,'{approval}',to_jsonb(encode(sha256(convert_to($1,'UTF8')),'hex')))`,
    [JSON.stringify(saved)],
  )
  expect((await cron()).ok).toBe(false)
  expect(
    (await pool.query('SELECT status FROM historical_lead_runs')).rows,
  ).toEqual([{ status: 'paused' }])
  expect((await pool.query('SELECT FROM tracking_candidates')).rowCount).toBe(0)
  expect((await pool.query('SELECT FROM lead_tracking_inbox')).rowCount).toBe(0)
})

test('reviewed exclusions stay out of team enrollment even with unreadable history', async () => {
  setupTeamExclusions(reviewedExclusions)
  changeCrmResponse('/rest/events', (data) => {
    if (data.events[0].links.payloads[0] !== '3-leads') data.events = null
  })
  const { digest, report } = await backfillHistoricalLeads(args)
  expect(report).toMatchObject({
    previewed: 7,
    selected: 1,
    excluded: 6,
    reasons: { reviewed_exclusion: 6 },
  })
  expect((await enrollOrReport(approvedArgs(digest))).enrolledLeadIds).toEqual([
    3,
  ])
})

test.each([
  ['preflight', 1],
  ['final verification', 2],
] as const)(
  'holds a transfer observed during %s even if throttled before ownership reverts',
  async (_, transferCheck) => {
    const transferred = 1
    const unchanged = 3
    const ids = [transferred, unchanged, ...reviewedExclusions]
    syntheticCrm(ids)
    writeScope(teamScope)
    const { digest } = await backfillHistoricalLeads(args)
    await backfillHistoricalLeads(approvedArgs(digest))
    let checks = 0
    changeCrmResponse('/api/v1/json', (data) => {
      if (data.result.id === transferred && ++checks === transferCheck)
        data.result.assignee.id = 22
    })
    const provider = fetch
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
      checks >= transferCheck && new URL(input).pathname === '/rest/events'
        ? new Response(null, { status: 429 })
        : provider(input, init),
    )
    await cron()
    const audit = await readAudit()
    expect(audit.failures).toMatchObject([{ reason: 'provider_throttled' }])
    syntheticCrm(ids)
    await pool.query(
      `UPDATE rate_limit_buckets SET reset_at=now()-interval '1 second'`,
    )
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400000)
    try {
      expect(await tick()).toMatchObject({
        enrolledLeadIds: [unchanged],
        report: { schedule: 'completed', held: 1, newlyEnrolled: 1 },
      })
      expect(audit.results).toMatchObject([
        { leadId: transferred, status: 'changed', reason: 'evidence_changed' },
        { leadId: unchanged, status: 'failed' },
      ])
    } finally {
      clock.mockRestore()
    }
  },
)

test('team approval freezes current owners and shares 75 daily slots across reps', async () => {
  const transferredLead = 1
  const outsideRoster = 2
  const outsideWindow = 4
  const deferred = 78
  const ids = Array.from({ length: 78 }, (_, i) => i + 1)
  writeScope(teamScope)
  syntheticCrm([...ids, ...reviewedExclusions])
  let transferred = false
  changeCrmResponse('/api/v1/json', (data) => {
    if (data.result.id === outsideRoster) data.result.assignee.id = 23
    if (transferred && data.result.id === transferredLead)
      data.result.assignee.id = 22
  })
  const { digest, report } = await backfillHistoricalLeads(args)
  expect(report).toMatchObject({
    selected: 76,
    byAssignee: {
      'Users:21': { verifiedWeb: 75 },
      'Users:22': { verifiedWeb: 1 },
    },
  })
  transferred = true
  await backfillHistoricalLeads(approvedArgs(digest))
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  try {
    const first = await tick()
    expect(first.report).toMatchObject({
      held: 1,
      newlyEnrolled: 74,
      unfinished: 1,
    })
    expect(first.enrolledLeadIds).toEqual(
      ids.filter(
        (id) =>
          ![transferredLead, outsideRoster, outsideWindow, deferred].includes(
            id,
          ),
      ),
    )
    expect((await tick()).report.newlyEnrolled).toBe(74)
    clock.mockReturnValue(Date.now() + 86400000)
    expect((await tick()).report).toMatchObject({
      schedule: 'completed',
      held: 1,
      newlyEnrolled: 75,
    })
  } finally {
    clock.mockRestore()
  }
})

test('one approval freezes the full list, runs once per UTC day and stops after the final partial batch', async () => {
  const ids = Array.from({ length: 27 }, (_, index) => index + 10)
  const { approve } = await scheduleDaily(ids)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    syntheticCrm([...ids, 37])
    expect(await tick()).toMatchObject({
      enrolledLeadIds: ids.slice(0, 25),
      report: { unfinished: 2 },
    })
    await expect(backfillHistoricalLeads(approve)).rejects.toThrow()
    expect((await tick()).report.newlyEnrolled).toBe(25)
    clock.mockReturnValue(now + 2 * 86400000)
    syntheticCrm([...ids.slice(0, 26), 37])
    expect(await tick()).toMatchObject({
      enrolledLeadIds: ids.slice(0, 26),
      report: { schedule: 'completed', held: 1, unfinished: 0 },
    })
    clock.mockReturnValue(now + 3 * 86400000)
    const provider = vi
      .fn()
      .mockRejectedValue(new Error('no more provider calls'))
    vi.stubGlobal('fetch', provider)
    expect((await tick()).report.newlyEnrolled).toBe(26)
    expect(provider).not.toHaveBeenCalled()
    expect(
      (await pool.query('SELECT count(*)::int AS n FROM lead_tracking_inbox'))
        .rows,
    ).toEqual([{ n: 26 }])
  } finally {
    clock.mockRestore()
  }
})

test('daily enrollment stops at the exclusive 30-day cutoff even with untouched candidates', async () => {
  const { approve } = await scheduleDaily([1, 2])
  const approved = (
    await pool.query('SELECT approved_at FROM historical_lead_runs')
  ).rows[0].approved_at.getTime()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(approved + 30 * 86400000)
  try {
    expect((await tick()).report).toMatchObject({
      schedule: 'expired',
      unfinished: 2,
    })
    await expect(backfillHistoricalLeads(approve)).rejects.toThrow()
    expect((await pool.query('SELECT FROM tracking_candidates')).rowCount).toBe(
      0,
    )
  } finally {
    clock.mockRestore()
  }
})

test('daily runs require a fresh explicit schedule approval and reject manual mode, changed scope and manifest edits', async () => {
  const { digest } = await backfillHistoricalLeads(args)
  const approve = approvedArgs(digest)
  for (const option of ['--daily', '--schedule', '--apply'])
    await expect(
      backfillHistoricalLeads([...approve, option]),
    ).rejects.toThrow()
  await expect(
    backfillHistoricalLeads(approvedArgs('0'.repeat(64))),
  ).rejects.toThrow()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400001)
  try {
    await expect(backfillHistoricalLeads(approve)).rejects.toThrow(
      'approval_expired',
    )
  } finally {
    clock.mockRestore()
  }
  writeScope({ assigneeId: 'Users:22' })
  await expect(backfillHistoricalLeads(approve)).rejects.toThrow(
    'approval_mismatch',
  )
  writeScope()
  writeFileSync(manifest, readFileSync(manifest, 'utf8') + ' ')
  await expect(backfillHistoricalLeads(approve)).rejects.toThrow(
    'approval_mismatch',
  )
  expect((await pool.query('SELECT FROM tracking_candidates')).rowCount).toBe(0)
})

test('an unexpected write pauses subsequent daily runs without losing an earlier commit', async () => {
  await scheduleDaily([1, 2])
  await withFailedQueueWrite(2, async () => {
    expect((await tick()).report).toMatchObject({
      schedule: 'paused',
      newlyEnrolled: 1,
      failed: 1,
    })
  })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400000)
  try {
    expect((await tick()).report).toMatchObject({
      schedule: 'paused',
    })
    expect((await pool.query('SELECT lead_id FROM web_leads')).rows).toEqual([
      { lead_id: 1 },
    ])
  } finally {
    clock.mockRestore()
  }
})

test('a throttle defers the frozen batch until the next day without consuming a replacement', async () => {
  await scheduleDaily([1, 2])
  vi.stubGlobal('fetch', async () => new Response(null, { status: 429 }))
  await expect(tick()).rejects.toThrow()
  await pool.query(
    `UPDATE rate_limit_buckets SET reset_at=now()-interval '1 second'`,
  )
  syntheticCrm([1, 2, 5])
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 86400000)
  try {
    expect(await tick()).toMatchObject({
      enrolledLeadIds: [1, 2],
      report: { schedule: 'completed' },
    })
  } finally {
    clock.mockRestore()
  }
})

test('refuses a group-readable scope even in a private directory', async () => {
  chmodSync(args[1], 0o640)
  await expect(backfillHistoricalLeads(args)).rejects.toThrow(
    'restricted_file_required',
  )
})

test('refuses checkout storage through an ancestor symlink', async () => {
  const checkout = mkdtempSync(resolve('.amp/in/orb-backup/checkout-'))
  mkdirSync(`${checkout}/private`, { mode: 0o700 })
  symlinkSync(checkout, `${manifest}.link`)
  await expect(
    backfillHistoricalLeads([
      ...args.slice(0, 3),
      `${manifest}.link/private/manifest`,
    ]),
  ).rejects.toThrow('outside_checkout_required')
})

test.each(['both', 'REST only'] as const)(
  'holds a web candidate when a nonqualifying source is added (%s)',
  async (origin) => {
    const { digest } = await backfillHistoricalLeads(args)
    const provider = fetch
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await provider(input, init)
      if (origin === 'both' && input.endsWith('/json')) {
        const data = await response.json()
        data.result.sources.push({ id: 99 })
        return Response.json(data)
      }
      if (input.endsWith('/1-leads')) {
        const data = await response.json()
        data.leads[0].links.sources.push('99-sources')
        return Response.json(data)
      }
      return response
    })
    expect((await enrollOrReport(approvedArgs(digest))).report).toMatchObject({
      held: 1,
      newlyEnrolled: 0,
      reasons: { evidence_changed: 1 },
    })
  },
)

test('refuses preview and apply when unrelated evidence belongs to another account', async () => {
  const { digest } = await backfillHistoricalLeads(args)
  await pool.query(
    `INSERT INTO lead_records(nutshell_lead_id,account_id) VALUES (999,'other')`,
  )
  await expect(backfillHistoricalLeads(approvedArgs(digest))).rejects.toThrow(
    'database_account_mismatch',
  )
  await expect(
    backfillHistoricalLeads([...args.slice(0, 3), `${manifest}.new`]),
  ).rejects.toThrow('database_account_mismatch')
  expect(
    (
      await pool.query(
        'SELECT FROM tracking_candidates UNION ALL SELECT FROM lead_tracking_inbox',
      )
    ).rowCount,
  ).toBe(0)
})

async function withFailedQueueWrite(leadId: 1 | 2, run: () => Promise<void>) {
  await pool.query(
    `ALTER TABLE lead_tracking_inbox ADD CONSTRAINT disposable_failure CHECK (lead_id <> ${leadId})`,
  )
  try {
    await run()
  } finally {
    await pool.query(
      'ALTER TABLE lead_tracking_inbox DROP CONSTRAINT disposable_failure',
    )
  }
}

test('holds every missing ID before revalidating the first present lead', async () => {
  syntheticCrm([1, 2])
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  syntheticCrm([1])
  const provider = fetch
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
    new URL(input).pathname === '/api/v1/json'
      ? new Response(null, { status: 500 })
      : provider(input, init),
  )
  await expect(enrollOrReport(apply)).rejects.toThrow('cron failed')
  expect((await readAudit()).failures).toMatchObject([
    { leadId: 1, reason: 'provider_unavailable' },
  ])
  expect((await readAudit()).results).toContainEqual(
    expect.objectContaining({ leadId: 2, status: 'changed' }),
  )
  syntheticCrm([1, 2])
  expect((await tick()).report.schedule).toBe('paused')
  expect((await enrollOrReport(apply)).enrolledLeadIds).toEqual([])
})

test.each([429, 503])(
  'preview %i pauses other manifests until Retry-After',
  async (status) => {
    const { digest } = await backfillHistoricalLeads(args)
    const other = [
      ...args.slice(0, 3),
      `${mkdtempSync(`${root}/other-`)}/manifest`,
    ]
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(null, { status, headers: { 'Retry-After': '120' } }),
    )
    await expect(backfillHistoricalLeads(other)).rejects.toThrow()
    expect((await pool.query('SELECT FROM rate_limit_buckets')).rowCount).toBe(
      0,
    )
    syntheticCrm([1])
    await expect(backfillHistoricalLeads(approvedArgs(digest))).rejects.toThrow(
      'api_cooldown',
    )
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121000)
    try {
      expect((await backfillHistoricalLeads(other)).report.selected).toBe(1)
    } finally {
      clock.mockRestore()
    }
  },
)

test('keeps preflight holds when an earlier enrollment fails and the missing lead returns after the pause', async () => {
  syntheticCrm([1, 2])
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  syntheticCrm([1, 3])
  await withFailedQueueWrite(1, async () => {
    expect((await enrollOrReport(apply)).report.failed).toBe(1)
  })
  syntheticCrm([1, 2])
  const resumed = await tick()
  expect(resumed.enrolledLeadIds).toEqual([])
  expect(resumed.report.schedule).toBe('paused')
  expect(resumed.report.held).toBe(1)
})

test.each(['/rest/leads', '/api/v1/json', '/rest/events'])(
  'records a sanitized preflight throttle at %s and honors Retry-After on the next day',
  async (path) => {
    const { digest } = await backfillHistoricalLeads(args)
    const apply = approvedArgs(digest)
    const provider = fetch
    const before = Date.now()
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
      new URL(input).pathname === path
        ? new Response('private provider message', {
            status: 429,
            headers: { 'Retry-After': '120' },
          })
        : provider(input, init),
    )
    await expect(enrollOrReport(apply)).rejects.toThrow('cron failed')
    const text = JSON.stringify(await readAudit())
    expect(text).not.toContain('private provider message')
    const audit = JSON.parse(text)
    expect(audit).toMatchObject({
      approval: digest,
      approvedAt: expect.any(String),
      failures: [{ reason: 'provider_throttled', at: expect.any(String) }],
    })
    expect(Date.parse(audit.failures[0].retryAt)).toBeGreaterThanOrEqual(
      before + 120000,
    )
    syntheticCrm([1, 2])
    expect((await tick()).enrolledLeadIds).toEqual([])
    await expect(
      backfillHistoricalLeads([...args.slice(0, 3), `${manifest}.other`]),
    ).rejects.toThrow('api_cooldown')
    expect((await pool.query('SELECT FROM tracking_candidates')).rowCount).toBe(
      0,
    )
    expect(
      (await pool.query('SELECT reset_at FROM rate_limit_buckets')).rows,
    ).toEqual([{ reset_at: new Date(audit.failures[0].retryAt) }])
    await pool.query(
      `UPDATE rate_limit_buckets SET reset_at=now()-interval '1 second'`,
    )
    const clock = vi.spyOn(Date, 'now').mockReturnValue(before + 86400000)
    try {
      expect((await tick()).enrolledLeadIds).toEqual([1])
    } finally {
      clock.mockRestore()
    }
  },
)

test('preview reconciles the whole window but selects only the current rep, start inclusive and end exclusive', async () => {
  syntheticCrm([1, 2, 3, 4])
  const preview = await backfillHistoricalLeads(args)
  expect(preview.report).toMatchObject({
    previewed: 2,
    verifiedWeb: 2,
    selected: 2,
    newlyEnrolled: 0,
  })
  expect(statSync(manifest).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(manifest, 'utf8')).selectedLeadIds).toEqual([
    1, 2,
  ])
  expect(readFileSync(manifest, 'utf8')).not.toContain('Sensitive customer')
  expect(
    (
      await pool.query(
        'SELECT FROM web_leads UNION ALL SELECT FROM lead_tracking_inbox',
      )
    ).rowCount,
  ).toBe(0)
})

test('approval binds the batch and cron holds missing leads without substitution', async () => {
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  await expect(
    backfillHistoricalLeads(approvedArgs('0'.repeat(64))),
  ).rejects.toThrow()
  writeScope({ assigneeId: 'Users:22' })
  await expect(backfillHistoricalLeads(apply)).rejects.toThrow()
  writeScope()
  syntheticCrm([2])
  expect((await enrollOrReport(apply)).report).toMatchObject({
    held: 1,
    newlyEnrolled: 0,
  })
  syntheticCrm([1, 2])
  expect((await tick()).report.held).toBe(1)
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
})

test.each([
  ['wrong account', 'source_mismatch'],
  ['duplicate IDs', 'incomplete_enumeration'],
])(
  'cron pauses on %s without enrolling the approved batch',
  async (scenario, reason) => {
    await scheduleDaily([1, 2])
    if (scenario === 'wrong account') syntheticCrm([1, 2], 'wrong')
    else syntheticCrm([1, 1], 'synthetic', 2)
    const response = await cron()
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Historical enrollment unavailable',
    })
    expect((await readAudit()).failures.at(-1)).toMatchObject({ reason })
    expect((await pool.query('SELECT FROM tracking_candidates')).rowCount).toBe(
      0,
    )
    expect((await pool.query('SELECT FROM lead_tracking_inbox')).rowCount).toBe(
      0,
    )
    expect((await tick()).report.schedule).toBe('paused')
  },
)

test.each(['stalled', 'exhausted'])(
  '%s assignment paging on the last candidate blocks the entire approved batch',
  async (scenario) => {
    syntheticCrm([1, 2])
    const { digest } = await backfillHistoricalLeads(args)
    const provider = fetch
    let page = 0
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      if (new URL(input).searchParams.get('entity_id') !== '2-leads')
        return provider(input, init)
      const id = `${1000 - page}-events`
      const createdTime = created + 100 - page++
      const previous = `https://app.nutshell.com/rest/events?entity_id=2-leads&events=assignments&limit=30&max_id=${id}&max_time=${createdTime}`
      return Response.json({
        meta: { instanceId: scope.accountId, previous },
        events:
          scenario === 'stalled'
            ? []
            : [
                {
                  id,
                  createdTime,
                  payloadType: 'comments',
                  action: 'create',
                  links: { payloads: [] },
                },
              ],
      })
    })
    await expect(enrollOrReport(approvedArgs(digest))).rejects.toThrow(
      'cron failed',
    )
    expect((await readAudit()).failures.at(-1)).toMatchObject({
      reason: 'verification_incomplete',
    })
    expect((await pool.query('SELECT FROM tracking_candidates')).rowCount).toBe(
      0,
    )
  },
)

test('holds a lead reassigned while preflighting another candidate without promoting a substitute', async () => {
  syntheticCrm([1, 2])
  const { digest } = await backfillHistoricalLeads(args)
  const provider = fetch
  let reassigned = false
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const response = await provider(input, init)
    if (new URL(input).searchParams.get('entity_id') === '2-leads')
      reassigned = true
    if (!reassigned || !input.endsWith('/json')) return response
    const data = await response.json()
    if (data.result.id === 1) data.result.assignee.id = 22
    return Response.json(data)
  })
  const apply = approvedArgs(digest)
  expect((await enrollOrReport(apply)).enrolledLeadIds).toEqual([2])
  expect((await readAudit()).results[0]).toMatchObject({
    leadId: 1,
    status: 'changed',
    reason: 'outside_scope',
  })
  syntheticCrm([1, 2, 5])
  expect((await tick()).report).toMatchObject({
    held: 1,
    reasons: { outside_scope: 1, initial_assignment: 1 },
    channels: { web: { reasons: { outside_scope: 1, initial_assignment: 1 } } },
  })
  expect(
    (await pool.query('SELECT lead_id FROM tracking_candidates')).rows,
  ).toEqual([{ lead_id: 2 }])
})

test.each([
  ['preview', 'same owner', 2, scope],
  ['cron', 'same owner', 2, scope],
  ['preview', 'different owners', 3, teamScope],
  ['cron', 'different owners', 3, teamScope],
] as const)(
  'rejects a shared assignment event during %s before enrollment (%s)',
  async (phase, _owners, secondLead, selection) => {
    writeScope(selection)
    const excluded =
      'excludedLeadIds' in selection ? selection.excludedLeadIds : []
    syntheticCrm([1, secondLead, ...excluded])
    const command =
      phase === 'cron'
        ? approvedArgs((await backfillHistoricalLeads(args)).digest)
        : args
    changeCrmResponse('/rest/events', (history) => {
      if (history.events[0].links.payloads[0] === `${secondLead}-leads`)
        history.events[1].id = '11-events'
    })
    await expect(
      phase === 'cron'
        ? enrollOrReport(command)
        : backfillHistoricalLeads(command),
    ).rejects.toThrow(phase === 'cron' ? 'cron failed' : 'identity_mismatch')
    if (phase === 'cron')
      expect((await readAudit()).failures.at(-1)).toMatchObject({
        reason: 'identity_mismatch',
      })
    expect((await pool.query('SELECT FROM tracking_candidates')).rowCount).toBe(
      0,
    )
  },
)

test('cron and reports preserve matching active and cleared notices and an enrolled control', async () => {
  syntheticCrm([1, 2, 5])
  await pool.query(`INSERT INTO lead_notifications(id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at,cleared_at)
    VALUES ('1-leads','13-users','rep@example.test','11-events','Private','https://example.test','2026-09-01',null),
           ('2-leads','13-users','rep@example.test','21-events','Private','https://example.test','2026-09-01',now());
    INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at,email_capture) VALUES (5,'2026-09-01','{"state":"idle","attempts":0,"nextAttemptAt":"2099-01-01T00:00:00Z"}');
    INSERT INTO lead_records(nutshell_lead_id,account_id) VALUES (5,'synthetic')`)
  const controls = async () =>
    (
      await pool.query(`SELECT row_to_json(n) AS notice, row_to_json(l) AS control, row_to_json(r) AS evidence
    FROM lead_notifications n CROSS JOIN nutshell_leads l CROSS JOIN lead_records r ORDER BY n.id`)
    ).rows
  const before = await controls()
  const { digest } = await backfillHistoricalLeads(args)
  for (let pass = 0; pass < 2; pass++) {
    expect(
      (await enrollOrReport(approvedArgs(digest))).enrolledLeadIds,
    ).toEqual([1, 2])
    expect(await controls()).toEqual(before)
  }
})

test('enrolls once without notifying, preserves first assignment and reports pending work from the database', async () => {
  await pool.query(
    `INSERT INTO nutshell_webhook_inbox (event_id,lead_id,origin,status) VALUES ('cleared:v1','1-leads','cleanup','processed')`,
  )
  const { digest, runId } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await enrollOrReport(apply)
    expect(result.enrolledLeadIds).toEqual([1])
    expect(result.report).toMatchObject({
      newlyEnrolled: 1,
      pending: 1,
      observed: 0,
      scanned: 0,
      messages: 0,
      sourceVersions: 0,
      attachments: 0,
      captureGaps: 0,
    })
  }
  expect(
    (await pool.query('SELECT key FROM lead_tracking_inbox')).rows,
  ).toEqual([{ key: `backfill:${runId}:1` }])
  expect(
    (
      await pool.query(
        'SELECT lead_id,created_at,initial_assignee,assignment_event_id FROM web_leads',
      )
    ).rows,
  ).toEqual([
    {
      lead_id: 1,
      created_at: new Date(start),
      initial_assignee: '13-users',
      assignment_event_id: '11-events',
    },
  ])
  expect((await pool.query('SELECT FROM lead_notifications')).rowCount).toBe(0)
  expect(
    (await pool.query('SELECT FROM nutshell_webhook_inbox')).rowCount,
  ).toBe(1)
  const { processLeadTracking } = await import('../lib/lead-tracking')
  const { processEmailCapture } = await import('../lib/lead-email-capture')
  expect(await processLeadTracking()).toMatchObject({ processed: 1, failed: 0 })
  expect(await processEmailCapture(1)).toMatchObject({ capturedEmails: 0 })
  expect((await enrollOrReport(apply)).report).toMatchObject({
    observed: 1,
    scanned: 1,
    pending: 0,
    newlyEnrolled: 1,
  })
  expect(
    (await pool.query('SELECT kind FROM lead_tracking_history')).rows,
  ).toEqual([{ kind: 'baseline' }])
  await pool.query(
    `UPDATE web_leads SET email_capture_request_id='refresh' WHERE lead_id=1`,
  )
  vi.stubGlobal('fetch', async () => new Response(null, { status: 500 }))
  await expect(processEmailCapture(1)).rejects.toThrow()
  expect((await enrollOrReport(apply)).report).toMatchObject({
    scanned: 1,
    pending: 0,
    captureGaps: 1,
  })
})

test('team recovery accepts reviewed calls through December 4 within ten seconds only', async () => {
  const lateInsert = 11
  const atCutoff = 12
  const unreviewed = 10
  const eligible = Array.from({ length: 24 }, (_, i) => i + 13)
  const reviewed = [...eligible, lateInsert, atCutoff]
  const ids = [...reviewed, unreviewed]
  syntheticCrm([...ids, ...reviewedExclusions])
  changeCrmResponse('/api/v1/json', (data) => {
    if (reviewedExclusions.includes(data.result.id)) return
    data.result.assignee.emails = ['team@example.test']
    data.result.sources = [{ id: 111, name: 'Call (GPP2)' }]
    data.result.createdTime =
      data.result.id === atCutoff
        ? '2026-12-05T00:00:00Z'
        : '2026-12-04T12:00:00Z'
  })
  await pool.query(
    `INSERT INTO "User"(id,email) VALUES ('team-rep','team@example.test')`,
  )
  await pool.query(
    `INSERT INTO nutshell_leads(nutshell_lead_id,created_by_user_id,assignee_email,nutshell_created_at,created_at)
    SELECT i,'team-rep','team@example.test',t+interval '4 seconds',t+CASE WHEN i=$2 THEN interval '10.001 seconds' ELSE interval '10 seconds' END
    FROM unnest($1::int[]) i, LATERAL (SELECT CASE WHEN i=$3 THEN timestamp '2026-12-05' ELSE timestamp '2026-12-04 12:00' END AS t) times`,
    [ids, lateInsert, atCutoff],
  )
  writeScope({ ...teamScope, legacyCallIds: reviewed })
  const { digest, report } = await backfillHistoricalLeads(args)
  expect(report).toMatchObject({ verifiedCall: 24, held: 3 })
  expect((await enrollOrReport(approvedArgs(digest))).enrolledLeadIds).toEqual(
    eligible,
  )
})

test('only reviewed legacy calls with matching ownership and near-creation evidence enroll at the original CRM time', async () => {
  const cases = {
    valid: 10,
    unreviewed: 11,
    cachedAfterInsert: 12,
    noCreator: 13,
    wrongOwner: 14,
    mixedSources: 15,
    cutoff: 16,
    beforeCreation: 17,
    lateInsert: 18,
    reassigned: 19,
  }
  const ids = Object.values(cases)
  syntheticCrm(ids)
  changeCrmResponse('/api/v1/json', (data) => {
    const lead = data.result
    lead.assignee.emails = [
      lead.id === cases.wrongOwner ? 'other@example.test' : 'rep@example.test',
    ]
    lead.sources = [{ id: 111, name: 'Call (GPP2)' }]
    if (lead.id === cases.mixedSources) lead.sources.push({ id: 112 })
    if (lead.id === cases.cutoff) lead.createdTime = '2026-12-04T00:00:00Z'
  })
  await pool.query(
    `INSERT INTO "User"(id,email) VALUES ('legacy-rep','rep@example.test')`,
  )
  await pool.query(
    `
    INSERT INTO nutshell_leads(nutshell_lead_id,created_by_user_id,assignee_email,nutshell_created_at,created_at)
    SELECT i::int, CASE WHEN scenario<>'noCreator' THEN 'legacy-rep' END,'rep@example.test',
      t + CASE scenario WHEN 'cachedAfterInsert' THEN interval '3.001 seconds' WHEN 'beforeCreation' THEN interval '-1 second' ELSE interval '2 seconds' END,
      t + CASE scenario WHEN 'lateInsert' THEN interval '4 seconds' ELSE interval '3 seconds' END
    FROM jsonb_each_text($1) cases(scenario,i), LATERAL (SELECT CASE WHEN scenario='cutoff' THEN timestamp '2026-12-04' ELSE timestamp '2026-09-01' END AS t) times`,
    [cases],
  )
  writeScope({ legacyCallIds: ids.filter((id) => id !== cases.unreviewed) })
  const { digest } = await backfillHistoricalLeads(args)
  expect(JSON.parse(readFileSync(manifest, 'utf8')).selectedLeadIds).toEqual([
    cases.valid,
    cases.reassigned,
  ])
  await pool.query(
    `UPDATE nutshell_leads SET assignee_email='changed@example.test' WHERE nutshell_lead_id=$1`,
    [cases.reassigned],
  )
  expect((await enrollOrReport(approvedArgs(digest))).enrolledLeadIds).toEqual([
    cases.valid,
  ])
  expect(
    (
      await pool.query(
        `SELECT platform_created_at,nutshell_created_at AT TIME ZONE 'UTC' AS cached FROM nutshell_leads WHERE platform_created_at IS NOT NULL`,
      )
    ).rows,
  ).toEqual([
    {
      platform_created_at: new Date(start),
      cached: new Date('2026-09-01T00:00:02Z'),
    },
  ])
})

async function previewVerifiedCall() {
  await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,nutshell_created_at,platform_created_at) VALUES
    (1,'2026-09-01',null),(2,'2026-09-01',null),(5,'2026-09-01','2026-09-01')`)
  syntheticCrm([1, 2, 5])
  const evidence = JSON.stringify([
    {
      accountId: scope.accountId,
      leadId: 1,
      createdAt: start,
      eventId: 'receipt-a',
      event: 'BillboardSourceAI.createLead.success',
    },
    {
      accountId: scope.accountId,
      leadId: 2,
      createdAt: '2026-09-01T00:00:01Z',
      eventId: 'receipt-b',
      event: 'BillboardSourceAI.createLead.success',
    },
  ])
  writeFileSync(`${manifest}.receipts`, evidence, { mode: 0o600 })
  const { createHash } = await import('node:crypto')
  vi.stubEnv(
    'HISTORICAL_LEADS_RECEIPTS_SHA256',
    createHash('sha256').update(evidence).digest('hex'),
  )
  const options = [...args, '--receipts', `${manifest}.receipts`]
  const { digest, report } = await backfillHistoricalLeads(options)
  expect(report).toMatchObject({
    verifiedCall: 1,
    alreadyEnrolled: 1,
    verifiedWeb: 1,
  })
  return approvedArgs(digest, options)
}

test.each([null, '2026-09-02'])(
  'holds a call if its reviewed creation time changes to %s before cron',
  async (timestamp) => {
    const apply = await previewVerifiedCall()
    await pool.query(
      'UPDATE nutshell_leads SET nutshell_created_at=$1 WHERE nutshell_lead_id=1',
      [timestamp],
    )
    expect(await enrollOrReport(apply)).toMatchObject({
      enrolledLeadIds: [2],
      report: { held: 1, reasons: { evidence_changed: 1 } },
    })
    expect(
      (await pool.query('SELECT lead_id FROM lead_tracking_inbox')).rows,
    ).toEqual([{ lead_id: 2 }])
  },
)

test.each([null, '2026-09-01 00:00:00.000001'])(
  'a cached timestamp changed to %s at transaction entry stays held after restoration',
  async (timestamp) => {
    const apply = await previewVerifiedCall()
    await backfillHistoricalLeads(apply)
    let transactions = 0
    pool.once('acquire', (client) => {
      const query = client.query
      client.query = new Proxy(query, {
        apply(target, receiver, params) {
          if (
            params[0] === 'BEGIN ISOLATION LEVEL SERIALIZABLE' &&
            ++transactions === 2
          ) {
            client.query = query
            return client
              .query(
                'UPDATE nutshell_leads SET nutshell_created_at=$1 WHERE nutshell_lead_id=1',
                [timestamp],
              )
              .then(() => Reflect.apply(target, receiver, params))
          }
          return Reflect.apply(target, receiver, params)
        },
      })
    })
    const held = {
      enrolledLeadIds: [2],
      report: {
        held: 1,
        failed: 0,
        unfinished: 0,
        reasons: { evidence_changed: 1 },
      },
    }
    expect(await tick()).toMatchObject(held)
    expect(transactions).toBe(2)
    await pool.query(
      "UPDATE nutshell_leads SET nutshell_created_at='2026-09-01' WHERE nutshell_lead_id=1",
    )
    expect(await tick()).toMatchObject(held)
    expect((await pool.query('SELECT FROM lead_tracking_inbox')).rowCount).toBe(
      1,
    )
  },
)

test('a mismatched call receipt leaves web eligibility intact while a valid call receipt takes precedence over its web source', async () => {
  const result = await enrollOrReport(await previewVerifiedCall())
  expect(result.enrolledLeadIds).toEqual([2, 1])
  expect(
    (await readAudit()).results.map(
      (result: { leadId: number }) => result.leadId,
    ),
  ).toEqual([2, 1])
  expect(
    (
      await pool.query(
        'SELECT nutshell_lead_id FROM nutshell_leads WHERE platform_created_at IS NOT NULL ORDER BY 1',
      )
    ).rows,
  ).toEqual([{ nutshell_lead_id: 1 }, { nutshell_lead_id: 5 }])
  expect((await pool.query('SELECT lead_id FROM web_leads')).rows).toEqual([
    { lead_id: 2 },
  ])
})

async function insertConflictingNotice() {
  await pool.query(`INSERT INTO lead_notifications(id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at)
    VALUES ('1-leads','9-users','rep@example.test','22-events','Private','https://example.test','2026-09-01')`)
}

test('holds a web lead when a conflicting notice arrives during final assignment hydration', async () => {
  const { digest } = await backfillHistoricalLeads(args)
  const provider = fetch
  let histories = 0
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    if (new URL(input).pathname === '/rest/events' && ++histories === 2)
      await insertConflictingNotice()
    return provider(input, init)
  })
  const result = await enrollOrReport(approvedArgs(digest))
  expect(result.report).toMatchObject({
    held: 1,
    newlyEnrolled: 0,
    reasons: { notice_conflict: 1 },
  })
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
  expect((await pool.query('SELECT FROM lead_tracking_inbox')).rowCount).toBe(0)
  expect(
    (await pool.query('SELECT assignee_id FROM lead_notifications')).rows,
  ).toEqual([{ assignee_id: '9-users' }])
})

test('retained notices do not replace assignment verification, and cooldown blocks preview', async () => {
  syntheticCrm([1, 2])
  await insertConflictingNotice()
  const { report } = await backfillHistoricalLeads(args)
  expect(report).toMatchObject({ held: 1, verifiedWeb: 1 })
  await pool.query(
    `INSERT INTO lead_discovery_state(cutoff,upper_bound,window_start,api_cooldown_until) VALUES(now(),now(),now(),now()+interval '5 minutes')`,
  )
  await expect(
    backfillHistoricalLeads([...args.slice(0, 3), `${manifest}.new`]),
  ).rejects.toThrow()
})

test('pauses after a failed queue write without undoing the committed lead or taking a live lease', async () => {
  syntheticCrm([1, 2])
  await pool.query(
    `INSERT INTO lead_tracking_inbox(key,lead_id,lease_token,next_attempt_at) VALUES('live',999,'active',now()+interval '1 hour')`,
  )
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  await withFailedQueueWrite(2, async () => {
    expect((await enrollOrReport(apply)).report).toMatchObject({
      newlyEnrolled: 1,
      failed: 1,
      unfinished: 1,
      reasons: { constraint_violation: 1 },
    })
    const audit = JSON.stringify(await readAudit())
    expect(JSON.parse(audit).results[1]).toMatchObject({
      leadId: 2,
      status: 'failed',
      reason: 'constraint_violation',
    })
    expect(audit).not.toContain('disposable_failure')
    expect((await pool.query('SELECT lead_id FROM web_leads')).rows).toEqual([
      { lead_id: 1 },
    ])
  })
  expect((await tick()).report).toMatchObject({
    schedule: 'paused',
    newlyEnrolled: 1,
    failed: 1,
    unfinished: 1,
  })
  expect(
    (
      await pool.query(
        'SELECT lead_id, lease_token FROM lead_tracking_inbox ORDER BY 1',
      )
    ).rows,
  ).toEqual([
    { lead_id: 1, lease_token: null },
    { lead_id: 999, lease_token: 'active' },
  ])
})

test('rejects filtered counts above the window limit', async () => {
  syntheticCrm([1], 'synthetic', 10001)
  await expect(backfillHistoricalLeads(args)).rejects.toMatchObject({
    issues: [
      expect.objectContaining({ path: ['meta', 'count'], maximum: 10000 }),
    ],
  })
})

test('rejects a short result even if the returned IDs match the private count', async () => {
  writeScope({ expectedSourceCount: 1 })
  syntheticCrm([1], 'synthetic', 2)
  await expect(backfillHistoricalLeads(args)).rejects.toThrow('source_mismatch')
  writeScope()
  await expect(backfillHistoricalLeads(args)).rejects.toThrow(
    'incomplete_enumeration',
  )
})

test('requires the private source count if only the account total is available and refuses a stale approval', async () => {
  const provider = fetch
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
    new URL(input).pathname === '/rest/leads'
      ? Response.json({
          meta: { instanceId: 'synthetic', total: 25982 },
          leads: [{ id: '3-leads' }],
        })
      : provider(input, init),
  )
  await expect(backfillHistoricalLeads(args)).rejects.toThrow()
  writeScope({ assigneeId: 'Users:22', expectedSourceCount: 1 })
  const { digest, report } = await backfillHistoricalLeads(args)
  expect(report.verifiedWeb).toBe(1)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400001)
  try {
    await expect(backfillHistoricalLeads(approvedArgs(digest))).rejects.toThrow(
      'approval_expired',
    )
  } finally {
    clock.mockRestore()
  }
})

const pdf = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n',
)

function emailProvider(throttled = true) {
  const provider = fetch
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = String(input)
    if (
      url.endsWith('/json') &&
      JSON.parse(String(init.body)).method === 'findTimeline'
    ) {
      const leadId = Number(JSON.parse(String(init.body)).params.query.id)
      if (leadId !== 1)
        return Response.json({
          result: [{ id: 300 + leadId, entityType: 'Emails', leads: [leadId] }],
        })
      if (throttled) {
        throttled = false
        return new Response(null, { status: 429 })
      }
      return Response.json({
        result: [
          { id: 301, entityType: 'Emails', leads: [1] },
          { id: 302, entityType: 'Emails', leads: [1, 9] },
        ],
      })
    }
    if (url.endsWith('/files/10-files'))
      return new Response(pdf, {
        headers: { 'content-type': 'application/pdf' },
      })
    const emailId = url.match(/\/(\d+-emails)$/)?.[1]
    if (!emailId) return provider(input, init)
    const names =
      emailId === '301-emails' ? ['proposal.pdf', 'archive.zip'] : []
    const files = names.map((filename, index) => ({
      id: `${10 + index}-files`,
      filename,
      mimetype: index ? 'application/zip' : 'application/pdf',
      href: `${url}/files/${10 + index}-files`,
      rev: 'one',
      createdTime: created,
      modifiedTime: created,
      deletedTime: null,
      isAvailable: true,
      links: { parent: { id: emailId } },
    }))
    return Response.json({
      meta: { instanceId: scope.accountId },
      files,
      emails: [
        {
          id: emailId,
          rev: 'one',
          subject: 'Private',
          body: 'Private message',
          bodyHtml: null,
          failedToSend: false,
          isAutomatedReply: false,
          createdTime: created,
          modifiedTime: created,
          sentTime: created,
          deletedTime: null,
          links: {
            from: ['rep@example.test'],
            to: ['buyer@example.test'],
            cc: [],
            bcc: [],
            files: files.map((file) => file.id),
          },
        },
      ],
    })
  })
}

test('database reports preserve historical and live worker evidence without replaying terminal enrollment', async () => {
  const { processLeadTracking } = await import('../lib/lead-tracking')
  const { processEmailCaptureBatch } = await import('../lib/lead-email-capture')
  await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES (99,'2026-09-01');
    INSERT INTO web_leads(lead_id,created_at,event_id,source_ids,initial_assignee,assignment_event_id)
    VALUES (98,'2026-09-01','control','{35}','13-users','981-events');
    INSERT INTO lead_notifications(id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at)
    VALUES ('98-leads','13-users','rep@example.test','981-events','Private','https://example.test','2026-09-01')`)
  syntheticCrm([1, 2, 98, 99])
  emailProvider(false)
  expect(await processLeadTracking()).toMatchObject({ processed: 2, failed: 0 })
  expect(await processEmailCaptureBatch()).toMatchObject({
    processed: 2,
    failed: 0,
  })
  const readEvidenceSnapshot = async (ids: number[]) =>
    (
      await pool.query(
        `SELECT t.lead_id, row_to_json(l) AS cached, row_to_json(w) AS web,
      row_to_json(n) AS notice, row_to_json(s) AS checkpoint, row_to_json(r) AS record,
      (SELECT json_agg(h ORDER BY h.id) FROM lead_tracking_history h WHERE h.lead_id=t.lead_id) AS history,
      (SELECT json_agg(c ORDER BY c.id) FROM lead_capture_runs c WHERE c.lead_id=r.id) AS runs,
      (SELECT json_agg(v ORDER BY v.id) FROM lead_email_versions v WHERE v.lead_id=r.id) AS versions
      FROM tracking_candidates t JOIN lead_tracking_state s USING(lead_id)
      JOIN lead_records r ON r.nutshell_lead_id=t.lead_id
      LEFT JOIN web_leads w ON w.lead_id=t.lead_id
      LEFT JOIN nutshell_leads l ON l.nutshell_lead_id=t.lead_id
      LEFT JOIN lead_notifications n ON n.id=t.lead_id::text || '-leads'
      WHERE t.lead_id=ANY($1) ORDER BY t.lead_id`,
        [ids],
      )
    ).rows
  const before = await readEvidenceSnapshot([98, 99])
  expect(before).toMatchObject(
    [98, 99].map((lead_id) => ({
      lead_id,
      history: [{ kind: 'baseline' }],
      versions: [{ content_state: 'captured' }],
    })),
  )
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  expect((await enrollOrReport(apply)).enrolledLeadIds).toEqual([1, 2])
  expect(await readEvidenceSnapshot([98, 99])).toEqual(before)
  expect(
    (
      await pool.query(
        'SELECT lead_id FROM tracking_candidates ORDER BY lead_id',
      )
    ).rows,
  ).toEqual([1, 2, 98, 99].map((lead_id) => ({ lead_id })))
  await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES (5,'2026-09-01');
    INSERT INTO lead_tracking_inbox(key,lead_id) VALUES ('live',5)`)
  expect(await processLeadTracking()).toMatchObject({ processed: 3, failed: 0 })
  expect(await processEmailCaptureBatch()).toMatchObject({
    processed: 3,
    failed: 0,
  })
  const processedLive = await readEvidenceSnapshot([5])
  expect(processedLive).toMatchObject([
    {
      cached: { email_capture: { paginationComplete: true } },
      versions: [{ content_state: 'captured' }],
    },
  ])
  for (let pass = 0; pass < 2; pass++) {
    const result = await enrollOrReport(apply)
    expect(await readEvidenceSnapshot([98, 99])).toEqual(before)
    expect(await readEvidenceSnapshot([5])).toEqual(processedLive)
    expect(result.enrolledLeadIds).toEqual([1, 2])
    expect(result.report).toMatchObject({
      sourceVersions: 3,
      emailVersions: 2,
      attachmentVersions: 1,
      observed: 2,
    })
    expect(await processLeadTracking()).toMatchObject({
      processed: 0,
      failed: 0,
    })
  }
  expect(
    (
      await pool.query(
        `SELECT lead_id FROM lead_tracking_history WHERE kind='baseline' ORDER BY lead_id`,
      )
    ).rows,
  ).toEqual([1, 2, 5, 98, 99].map((lead_id) => ({ lead_id })))
  expect((await pool.query('SELECT id FROM lead_notifications')).rows).toEqual([
    { id: '98-leads' },
  ])
})

test('cron publishes a database cooldown without using private file storage', async () => {
  const { digest } = await backfillHistoricalLeads(args)
  const rename = files.rename
  const storage = vi
    .spyOn(files, 'rename')
    .mockImplementation(async (from, to) => {
      if (String(to).endsWith('.cooldown')) throw new Error('disk_full')
      await rename(from, to)
    })
  vi.stubGlobal('fetch', async () => new Response(null, { status: 429 }))
  try {
    await expect(enrollOrReport(approvedArgs(digest))).rejects.toThrow(
      'cron failed',
    )
    expect(storage).not.toHaveBeenCalled()
    expect((await readAudit()).failures.at(-1)).toMatchObject({
      reason: 'provider_throttled',
    })
    expect(
      (
        await pool.query(
          'SELECT FROM rate_limit_buckets WHERE reset_at > now()',
        )
      ).rowCount,
    ).toBe(1)
  } finally {
    storage.mockRestore()
  }
})

const workerStages = ['outcome', 'contact', 'timeline', 'email', 'pdf'] as const
type WorkerStage = (typeof workerStages)[number]

async function expectWorkerFailure(stage: WorkerStage) {
  const { processLeadTracking } = await import('../lib/lead-tracking')
  const { processEmailCaptureBatch } = await import('../lib/lead-email-capture')
  const worker =
    stage === 'outcome' ? processLeadTracking : processEmailCaptureBatch
  expect(await worker()).toMatchObject({ failed: 1 })
  return { processLeadTracking, processEmailCaptureBatch }
}

test.each(['outcome', 'email'] as const)(
  'a live %s throttle defers historical jobs but allows a fresh webhook on a backfilled lead',
  async (stage) => {
    const { digest } = await backfillHistoricalLeads(args)
    await enrollOrReport(approvedArgs(digest))
    await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES (5,'2026-09-01');
      INSERT INTO lead_tracking_inbox(key,lead_id) VALUES ('live',5)`)
    vi.stubGlobal('fetch', async () => new Response(null, { status: 429 }))
    const { processLeadTracking, processEmailCaptureBatch } =
      await expectWorkerFailure(stage)
    syntheticCrm([1, 5])
    await pool.query(
      `UPDATE web_leads SET email_capture_request_id='fresh' WHERE lead_id=1`,
    )
    await processEmailCaptureBatch()
    expect(
      (
        await pool.query(
          'SELECT email_capture_request_id, email_capture FROM web_leads WHERE lead_id=1',
        )
      ).rows[0],
    ).toMatchObject({
      email_capture_request_id: null,
      email_capture: { paginationComplete: true },
    })
    expect(await processLeadTracking()).toMatchObject({
      processed: stage === 'email' ? 1 : 0,
    })
  },
)

async function enrollWorkerPair() {
  syntheticCrm([1, 2])
  const { digest } = await backfillHistoricalLeads(args)
  await enrollOrReport(approvedArgs(digest))
  emailProvider(false)
  return fetch
}

async function expectHistoricalPause(stage: WorkerStage) {
  const { processLeadTracking, processEmailCaptureBatch } =
    await expectWorkerFailure(stage)
  syntheticCrm([1, 2])
  expect(await processLeadTracking()).toMatchObject({
    processed: 0,
    pending: 2,
  })
  expect(await processEmailCaptureBatch()).toMatchObject({ state: 'idle' })
  return { processLeadTracking, processEmailCaptureBatch }
}

test('stops the historical batch when the throttle deadline cannot be stored', async () => {
  const { processEmailCaptureBatch } = await import('../lib/lead-email-capture')
  await enrollWorkerPair()
  await pool.query(
    'ALTER TABLE rate_limit_buckets ADD CONSTRAINT disposable_failure CHECK (false)',
  )
  try {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 429 }))
    expect(await processEmailCaptureBatch()).toMatchObject({
      processed: 1,
      failed: 1,
    })
    expect(
      (
        await pool.query(
          'SELECT FROM web_leads WHERE lead_id=2 AND email_capture IS NULL',
        )
      ).rowCount,
    ).toBe(1)
  } finally {
    await pool.query(
      'ALTER TABLE rate_limit_buckets DROP CONSTRAINT disposable_failure',
    )
  }
})

test('a fresh webhook takes priority even when its batch pauses after selection', async () => {
  const { processEmailCaptureBatch } = await import('../lib/lead-email-capture')
  const provider = await enrollWorkerPair()
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    if (input.endsWith('/1-leads')) {
      await pool.query(
        `UPDATE web_leads SET email_capture_request_id='fresh' WHERE lead_id=2`,
      )
      return new Response(null, { status: 429 })
    }
    return provider(input, init)
  })
  expect(await processEmailCaptureBatch()).toMatchObject({
    processed: 2,
    failed: 1,
  })
  expect(
    (await pool.query('SELECT email_id FROM lead_email_versions')).rows,
  ).toEqual([{ email_id: '302-emails' }])
})

test('live timeline scans skip untyped rows and retain the next valid email', async () => {
  const { processEmailCapture } = await import('../lib/lead-email-capture')
  const provider = await enrollWorkerPair()
  await pool.query(
    `UPDATE web_leads SET email_capture_request_id='live' WHERE lead_id=2`,
  )
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    if (input.endsWith('/json'))
      return Response.json({
        result: [{}, { id: 302, entityType: 'Emails', leads: [2] }],
      })
    return provider(input, init)
  })
  expect(await processEmailCapture(2)).toMatchObject({ capturedEmails: 1 })
})

test('a throttled live PDF preserves later messages and pauses historical scans', async () => {
  const { processEmailCaptureBatch } = await import('../lib/lead-email-capture')
  const provider = await enrollWorkerPair()
  await pool.query(
    `UPDATE web_leads SET email_capture_request_id='live' WHERE lead_id=1`,
  )
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    if (input.endsWith('/files/10-files'))
      return new Response(null, { status: 429 })
    if (input.endsWith('/json'))
      return Response.json({
        result: [301, 303].map((id) => ({
          id,
          entityType: 'Emails',
          leads: [1],
        })),
      })
    return provider(input, init)
  })
  expect(await processEmailCaptureBatch()).toMatchObject({
    failed: 0,
    partial: 1,
    processed: 1,
  })
  expect(
    (
      await pool.query(
        'SELECT email_id FROM lead_email_versions ORDER BY email_id',
      )
    ).rows,
  ).toEqual([{ email_id: '301-emails' }, { email_id: '303-emails' }])
  expect(
    (
      await pool.query(
        `SELECT state FROM lead_document_attachments WHERE file_id='10-files'`,
      )
    ).rows,
  ).toEqual([{ state: 'inaccessible' }])
  expect(await processEmailCaptureBatch()).toMatchObject({ state: 'idle' })
})

test('retains two PDF versions for one attachment occurrence', async () => {
  const { processEmailCapture } = await import('../lib/lead-email-capture')
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  await enrollOrReport(apply)
  emailProvider(false)
  await processEmailCapture(1)
  const provider = fetch
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
    input.endsWith('/files/10-files')
      ? new Response('%PDF-1.4\nrevised\n%%EOF', {
          headers: { 'content-type': 'application/pdf' },
        })
      : provider(input, init),
  )
  await pool.query(
    `UPDATE web_leads SET email_capture=jsonb_set(email_capture,'{nextAttemptAt}','"2020-01-01T00:00:00Z"')`,
  )
  await processEmailCapture(1)
  expect((await enrollOrReport(apply)).report).toMatchObject({
    attachmentVersions: 2,
    attachments: 1,
    sourceVersions: 3,
  })
})

test.each(['parent', 'href'])(
  'pauses on a historical file %s mismatch without losing the captured body',
  async (field) => {
    const provider = await enrollWorkerPair()
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await provider(input, init)
      if (!input.endsWith('/301-emails')) return response
      const detail = await response.json()
      if (field === 'parent') detail.files[0].links.parent.id = '999-emails'
      else
        detail.files[0].href = detail.files[0].href.replace(
          '301-emails',
          '999-emails',
        )
      return Response.json(detail)
    })
    await expectHistoricalPause('pdf')
    expect(
      (
        await pool.query(
          'SELECT email_id,content_state FROM lead_email_versions',
        )
      ).rows,
    ).toEqual([{ email_id: '301-emails', content_state: 'captured' }])
    expect(
      (await pool.query('SELECT FROM lead_document_attachments')).rowCount,
    ).toBe(0)
  },
)

test.each(['payload', 'row', 'network', 'rpc'])(
  'a second timeline page %s failure pauses historical work at the last checkpoint',
  async (failure) => {
    const provider = await enrollWorkerPair()
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      if (!input.endsWith('/json')) return provider(input, init)
      const { params } = JSON.parse(String(init.body))
      if (params.query.id !== 1) return provider(input, init)
      if (params.page === 1)
        return Response.json({
          result: Array.from({ length: 100 }, (_, index) => ({
            id: index + 301,
            entityType: 'Emails',
            leads: [1],
          })),
        })
      if (failure === 'network') throw new Error('connection lost')
      if (failure === 'rpc')
        return Response.json({ error: { code: 500 }, result: [] })
      return Response.json({
        result: failure === 'row' ? [{ entityType: 'Emails' }] : null,
      })
    })
    await expectHistoricalPause('timeline')
    const { rows } = await pool.query(
      'SELECT email_capture FROM web_leads ORDER BY lead_id',
    )
    expect(rows[0].email_capture.scan.nextPage).toBe(2)
    expect(rows[0].email_capture.scan.pending).toHaveLength(100)
    expect(rows[1].email_capture).toBeNull()
  },
)

test('publishes the historical pause even when the failed listing cannot be recorded', async () => {
  const provider = await enrollWorkerPair()
  await pool.query(
    `ALTER TABLE lead_capture_runs ADD CONSTRAINT disposable_manifest_failure CHECK (NOT manifest @> '[{"state":"listing_failed"}]')`,
  )
  try {
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
      input.endsWith('/301-emails')
        ? new Response(null, { status: 429 })
        : provider(input, init),
    )
    await expectHistoricalPause('email')
    expect(
      (
        await pool.query(
          'SELECT FROM web_leads WHERE lead_id=2 AND email_capture IS NULL',
        )
      ).rowCount,
    ).toBe(1)
  } finally {
    await pool.query(
      'ALTER TABLE lead_capture_runs DROP CONSTRAINT disposable_manifest_failure',
    )
  }
})

test.each(['outcome', 'contact', 'email'] as const)(
  'a mismatched historical %s identity pauses both workers before the next lead',
  async (stage) => {
    const provider = await enrollWorkerPair()
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await provider(input, init)
      if (stage === 'outcome' && input.endsWith('/json')) {
        const { result } = await response.json()
        return Response.json({ result: { ...result, id: 99 } })
      }
      if (input.endsWith(stage === 'contact' ? '-leads' : '-emails'))
        return Response.json({
          ...(await response.json()),
          meta: { instanceId: 'wrong' },
        })
      return response
    })
    await expectHistoricalPause(stage)
  },
)

test.each(workerStages)(
  'a throttled %s request pauses both historical workers across batches',
  async (stage) => {
    const provider = await enrollWorkerPair()
    const before = Date.now()
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const request = input.endsWith('/json')
        ? JSON.parse(String(init.body)).method === 'getLead'
          ? 'outcome'
          : 'timeline'
        : input.endsWith('-leads')
          ? 'contact'
          : input.endsWith('-emails')
            ? 'email'
            : 'pdf'
      if (stage === request)
        return new Response(null, {
          status: stage === 'contact' ? 503 : 429,
          headers: { 'Retry-After': '300' },
        })
      return provider(input, init)
    })
    const { processLeadTracking, processEmailCaptureBatch } =
      await expectHistoricalPause(stage)
    await expect(
      backfillHistoricalLeads([...args.slice(0, 3), `${manifest}.new`]),
    ).rejects.toThrow('api_cooldown')
    expect(
      (
        await pool.query(
          'SELECT lead_id FROM web_leads WHERE lead_id=2 AND email_capture IS NULL',
        )
      ).rowCount,
    ).toBe(1)
    const deadline = (
      await pool.query('SELECT reset_at FROM rate_limit_buckets')
    ).rows[0].reset_at
    expect(deadline.getTime()).toBeGreaterThanOrEqual(before + 300000)
    await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES (5,'2026-09-01');
      INSERT INTO lead_tracking_inbox(key,lead_id) VALUES ('live',5)`)
    expect(await processLeadTracking()).toMatchObject({
      processed: 1,
      pending: 2,
    })
    expect(await processEmailCaptureBatch()).toMatchObject({
      processed: 1,
      failed: 0,
    })
    await pool.query(
      `UPDATE rate_limit_buckets SET reset_at=now()-interval '1 second'`,
    )
    expect((await processLeadTracking()).processed).toBeGreaterThan(0)
  },
)

test('an unfinished capture with a completed item remains a gap until finalized', async () => {
  const { processEmailCapture } = await import('../lib/lead-email-capture')
  syntheticCrm([2])
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  await enrollOrReport(apply)
  emailProvider(false)
  await processEmailCapture(2)
  expect((await enrollOrReport(apply)).report.captureGaps).toBe(0)
  await pool.query(
    `INSERT INTO lead_capture_runs(lead_id,scope,manifest,started_at) SELECT lead_id,scope,manifest,clock_timestamp() FROM lead_capture_runs`,
  )
  expect((await enrollOrReport(apply)).report).toMatchObject({
    captureGaps: 1,
    verifiedBodies: 1,
  })
})

test('replays a throttled historical scan and distinguishes retained originals from account-wide attribution', async () => {
  const { processLeadTracking } = await import('../lib/lead-tracking')
  const { processEmailCapture } = await import('../lib/lead-email-capture')
  const { createAttachmentCapture } =
    await import('../lib/lead-attachment-capture')
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  await enrollOrReport(apply)
  expect(await processLeadTracking()).toMatchObject({ processed: 1, failed: 0 })
  emailProvider()
  await expect(processEmailCapture(1)).rejects.toThrow()
  expect((await enrollOrReport(apply)).report).toMatchObject({
    pending: 1,
    scanned: 0,
    captureGaps: 1,
  })
  await pool.query(
    `UPDATE rate_limit_buckets SET reset_at=now()-interval '1 second';
    UPDATE web_leads SET email_capture=jsonb_set(email_capture,'{nextAttemptAt}','"2020-01-01T00:00:00Z"') WHERE lead_id=1`,
  )
  await processEmailCapture(1)
  const reader = createAttachmentCapture({
    pool,
    accountId: scope.accountId,
    credentials: 'synthetic',
    encryptionKey: Buffer.alloc(32, 3),
    allowedLeadIds: [1, 9],
  })
  const trace = await reader.read(1)
  expect(trace.emails).toHaveLength(1)
  expect(await reader.emailOriginal(1, trace.emails[0].id)).toMatchObject({
    body: 'Private message',
  })
  expect(
    await reader.original(
      1,
      trace.attachments.find((a) => a.documentId)!.documentId!,
    ),
  ).toEqual(pdf)
  const window = [start, end]
  expect(
    (
      await pool.query(
        readFileSync('scripts/lead-trace-completeness.sql', 'utf8'),
        window,
      )
    ).rows[0],
  ).toMatchObject({
    leads: 1,
    email_uncertain: 1,
    attachment_gap: 1,
    email_incomplete: 1,
  })
  expect(
    (
      await pool.query(readFileSync('scripts/lead-insights.sql', 'utf8'), [
        ...window,
        new Date(Date.now() + 1000),
        1,
      ])
    ).rows,
  ).toMatchObject([
    {
      created_at: new Date(start),
      first_conversion_at: null,
      target: 'baseline_qualified',
      denominator: 0,
    },
  ])
  const before = (await enrollOrReport(apply)).report
  await pool.query(
    `INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES(9,'2025-03-01')`,
  )
  await reader.capture({
    leadId: 9,
    emails: [
      {
        emailId: '301-emails',
        decision: 'confirmed',
        reviewer: 'tester',
        reason: 'association review',
        reviewedAt: new Date().toISOString(),
      },
    ],
  })
  const after = (await enrollOrReport(apply)).report
  expect((await enrollOrReport(apply)).report).toEqual(after)
  expect.soft(before).toMatchObject({
    observed: 1,
    scanned: 1,
    pending: 0,
    discoveredMessages: 2,
    messages: 1,
    sourceVersions: 2,
    emailVersions: 1,
    attachmentVersions: 1,
    capturedBodies: 1,
    verifiedBodies: 1,
    attachments: 1,
    unsupportedFiles: 1,
    disputed: 1,
    captureGaps: 2,
  })
  expect(after).toMatchObject({
    sourceVersions: 2,
    emailVersions: 1,
    attachmentVersions: 1,
    capturedBodies: 1,
    verifiedBodies: 0,
    attachments: 0,
    unsupportedFiles: 1,
    disputed: 2,
    captureGaps: 2,
  })
})
