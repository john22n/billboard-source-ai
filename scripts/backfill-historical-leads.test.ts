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
  limit: 1,
  start: '2026-01-01T00:00:00Z',
  end: '2026-01-02T00:00:00Z',
  operator: 'tester',
}
const created = Date.parse(scope.start) / 1000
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
  total = ids.length,
) {
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    const meta = { instanceId: account, total }
    if (url.pathname === '/rest/leads')
      return Response.json({
        meta,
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
          createdTime: id === 4 ? scope.end : '2026-01-01T00:00:00+0000',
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
  vi.stubEnv('HISTORICAL_LEADS_STATE_DIR', directory)
  manifest = `${directory}/manifest`
  args = ['--scope', `${directory}/scope`, '--manifest', manifest]
  writeScope()
  syntheticCrm([1, 2, 3, 4])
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
  const provider = fetch
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const response = await provider(input, init)
    if (!input.endsWith('/json')) return response
    const data = await response.json()
    if (data.result.id !== 1) data.result.sources = []
    return Response.json(data)
  })
  const { report } = await backfillHistoricalLeads(args)
  expect(report).toMatchObject({
    selected: 1,
    verifiedWeb: 1,
    verifiedCall: 0,
    channels: { call: { alreadyEnrolled: 1, held: 1 } },
  })
})

function approvedArgs(digest: string, options = args) {
  return [...options, '--apply', '--approve', digest]
}

async function scheduleDaily(ids: number[]) {
  syntheticCrm(ids)
  writeScope({ daily: true, limit: 25 })
  const { digest, report } = await backfillHistoricalLeads(args)
  expect(report.selected).toBe(ids.length)
  const approve = [...args, '--schedule', '--approve', digest]
  expect(await backfillHistoricalLeads(approve)).toMatchObject({
    report: { newlyEnrolled: 0, schedule: 'scheduled' },
  })
  return { approve }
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
  const { rows } = await pool.query(
    'SELECT status, audit, manifest FROM historical_lead_runs',
  )
  const { status, audit, manifest } = rows[0]
  const latest = new Map<number, string>()
  for (const result of audit.results) latest.set(result.leadId, result.status)
  const ids = (state: string) =>
    [...latest].filter(([, value]) => value === state).map(([id]) => id)
  const enrolledLeadIds = ids('enrolled')
  return {
    enrolledLeadIds,
    report: {
      schedule: status,
      newlyEnrolled: enrolledLeadIds.length,
      held: ids('changed').length,
      failed: ids('failed').length,
      unfinished:
        JSON.parse(manifest).selectedLeadIds.length -
        enrolledLeadIds.length -
        ids('changed').length,
    },
  }
}

test('only an authenticated tick can claim a database approval, once across concurrent invocations without operator files', async () => {
  expect(await (await cron()).json()).toEqual({ status: 'idle' })
  await scheduleDaily([1, 2])
  await files.unlink(manifest)
  await files.unlink(`${manifest}.audit`)
  await files.unlink(args[1])
  vi.stubEnv('HISTORICAL_LEADS_STATE_DIR', undefined)
  expect((await cron('wrong')).status).toBe(401)
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
  const responses = await Promise.all([cron(), cron()])
  expect(await Promise.all(responses.map((r) => r.json()))).toEqual(
    expect.arrayContaining([{ status: 'idle' }, { status: 'completed' }]),
  )
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(2)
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
  writeScope({ daily: true, limit: 25 })
  const { digest } = await backfillHistoricalLeads(args)
  const tick = [...args, '--daily']
  const approve = [...args, '--schedule', '--approve', digest]
  await expect(backfillHistoricalLeads(tick)).rejects.toThrow()
  await expect(backfillHistoricalLeads(approvedArgs(digest))).rejects.toThrow()
  await expect(
    backfillHistoricalLeads([
      ...args,
      '--schedule',
      '--approve',
      '0'.repeat(64),
    ]),
  ).rejects.toThrow()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400001)
  try {
    await expect(backfillHistoricalLeads(approve)).rejects.toThrow(
      'approval_expired',
    )
  } finally {
    clock.mockRestore()
  }
  writeScope({ daily: true, limit: 25, assigneeId: 'Users:22' })
  await expect(backfillHistoricalLeads(approve)).rejects.toThrow(
    'approval_mismatch',
  )
  writeScope({ daily: true, limit: 25 })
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
    expect(
      (await backfillHistoricalLeads(approvedArgs(digest))).report,
    ).toMatchObject({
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
  writeScope({ limit: 2 })
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  syntheticCrm([1])
  const provider = fetch
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
    new URL(input).pathname === '/api/v1/json'
      ? new Response(null, { status: 500 })
      : provider(input, init),
  )
  await expect(backfillHistoricalLeads(apply)).rejects.toThrow()
  expect(
    JSON.parse(readFileSync(`${manifest}.audit`, 'utf8')).failures,
  ).toMatchObject([{ leadId: 1, reason: 'provider_unavailable' }])
  syntheticCrm([1, 2])
  expect((await backfillHistoricalLeads(apply)).enrolledLeadIds).toEqual([1])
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
    syntheticCrm([1, 2])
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

test('keeps preflight holds when an earlier enrollment fails and the missing lead returns before resume', async () => {
  writeScope({ limit: 2 })
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  syntheticCrm([1, 3])
  await withFailedQueueWrite(1, async () => {
    expect((await backfillHistoricalLeads(apply)).report.failed).toBe(1)
  })
  syntheticCrm([1, 2])
  const resumed = await backfillHistoricalLeads(apply)
  expect(resumed.enrolledLeadIds).toEqual([1])
  expect(resumed.report.held).toBe(1)
})

test.each(['/rest/leads', '/api/v1/json', '/rest/events'])(
  'records a sanitized preflight throttle at %s and honors Retry-After on resume',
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
    await expect(backfillHistoricalLeads(apply)).rejects.toThrow()
    const text = readFileSync(`${manifest}.audit`, 'utf8')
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
    await expect(backfillHistoricalLeads(apply)).rejects.toThrow('api_cooldown')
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
    const clock = vi.spyOn(Date, 'now').mockReturnValue(before + 121000)
    try {
      expect((await backfillHistoricalLeads(apply)).enrolledLeadIds).toEqual([
        1,
      ])
    } finally {
      clock.mockRestore()
    }
  },
)

test('preview reconciles the whole window but selects only the current rep, start inclusive and end exclusive', async () => {
  const preview = await backfillHistoricalLeads(args)
  expect(preview.report).toMatchObject({
    previewed: 2,
    verifiedWeb: 2,
    selected: 1,
    newlyEnrolled: 0,
  })
  expect(statSync(manifest).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(manifest, 'utf8')).selectedLeadIds).toEqual([
    1,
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

test('apply binds the approved batch, holds changes and never substitutes a different lead', async () => {
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  await expect(
    backfillHistoricalLeads(approvedArgs('0'.repeat(64))),
  ).rejects.toThrow()
  writeScope({ limit: 2 })
  await expect(backfillHistoricalLeads(apply)).rejects.toThrow()
  writeScope()
  syntheticCrm([1, 2], 'wrong')
  await expect(backfillHistoricalLeads(apply)).rejects.toThrow()
  syntheticCrm([1, 1], 'synthetic', 2)
  await expect(backfillHistoricalLeads(apply)).rejects.toThrow()
  syntheticCrm([2])
  expect((await backfillHistoricalLeads(apply)).report).toMatchObject({
    held: 1,
    newlyEnrolled: 0,
  })
  syntheticCrm([1, 2])
  expect((await backfillHistoricalLeads(apply)).report.held).toBe(1)
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
})

test.each(['stalled', 'exhausted'])(
  '%s assignment paging on the last candidate blocks the entire approved batch',
  async (scenario) => {
    writeScope({ limit: 2 })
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
    await expect(backfillHistoricalLeads(approvedArgs(digest))).rejects.toThrow(
      'verification_incomplete',
    )
    expect((await pool.query('SELECT FROM tracking_candidates')).rowCount).toBe(
      0,
    )
  },
)

test('holds a lead reassigned while preflighting another candidate without promoting a substitute', async () => {
  syntheticCrm([1, 2, 5])
  writeScope({ limit: 2 })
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
  expect((await backfillHistoricalLeads(apply)).enrolledLeadIds).toEqual([2])
  expect(
    JSON.parse(readFileSync(`${manifest}.audit`, 'utf8')).results[0],
  ).toMatchObject({ leadId: 1, status: 'changed', reason: 'outside_scope' })
  syntheticCrm([1, 2, 5])
  expect((await backfillHistoricalLeads(apply)).report).toMatchObject({
    held: 1,
    reasons: { outside_scope: 1, initial_assignment: 2 },
    channels: { web: { reasons: { outside_scope: 1, initial_assignment: 2 } } },
  })
  expect(
    (await pool.query('SELECT lead_id FROM tracking_candidates')).rows,
  ).toEqual([{ lead_id: 2 }])
})

test.each(['preview', 'apply'])(
  'rejects a shared assignment event during %s before enrollment',
  async (phase) => {
    writeScope({ limit: 2 })
    const command =
      phase === 'apply'
        ? approvedArgs((await backfillHistoricalLeads(args)).digest)
        : args
    const provider = fetch
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await provider(input, init)
      if (new URL(input).searchParams.get('entity_id') !== '2-leads')
        return response
      const history = await response.json()
      history.events[1].id = '11-events'
      return Response.json(history)
    })
    await expect(backfillHistoricalLeads(command)).rejects.toThrow(
      'identity_mismatch',
    )
    expect((await pool.query('SELECT FROM tracking_candidates')).rowCount).toBe(
      0,
    )
  },
)

test('repeated reconciliation failures name the affected lead without replacing its committed result', async () => {
  const apply = approvedArgs((await backfillHistoricalLeads(args)).digest)
  await backfillHistoricalLeads(apply)
  await pool.query('DELETE FROM lead_tracking_inbox WHERE lead_id=1')
  for (let pass = 0; pass < 2; pass++) {
    await expect(backfillHistoricalLeads(apply)).rejects.toThrow(
      'committed_job_missing',
    )
    const audit = JSON.parse(readFileSync(`${manifest}.audit`, 'utf8'))
    expect(audit.failures.at(-1)).toMatchObject({
      leadId: 1,
      reason: 'committed_job_missing',
    })
    expect(audit.results.at(-1)).toMatchObject({
      leadId: 1,
      status: 'enrolled',
    })
  }
})

test('apply and replay preserve matching active and cleared notices and an enrolled control', async () => {
  syntheticCrm([1, 2, 5])
  writeScope({ limit: 2 })
  await pool.query(`INSERT INTO lead_notifications(id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at,cleared_at)
    VALUES ('1-leads','13-users','rep@example.test','11-events','Private','https://example.test','2026-01-01',null),
           ('2-leads','13-users','rep@example.test','21-events','Private','https://example.test','2026-01-01',now());
    INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at,email_capture) VALUES (5,'2026-01-01','{"state":"idle","attempts":0,"nextAttemptAt":"2099-01-01T00:00:00Z"}');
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
      (await backfillHistoricalLeads(approvedArgs(digest))).enrolledLeadIds,
    ).toEqual([1, 2])
    expect(await controls()).toEqual(before)
  }
})

test('enrolls once without notifying, preserves first assignment and reconciles pending work on replay', async () => {
  await pool.query(
    `INSERT INTO nutshell_webhook_inbox (event_id,lead_id,origin,status) VALUES ('cleared:v1','1-leads','cleanup','processed')`,
  )
  const { digest, runId } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await backfillHistoricalLeads(apply)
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
      created_at: new Date(scope.start),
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
  expect((await backfillHistoricalLeads(apply)).report).toMatchObject({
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
  expect((await backfillHistoricalLeads(apply)).report).toMatchObject({
    scanned: 1,
    pending: 0,
    captureGaps: 1,
  })
})

async function previewVerifiedCall() {
  await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,nutshell_created_at,platform_created_at) VALUES
    (1,'2026-01-01',null),(2,'2026-01-01',null),(5,'2026-01-01','2026-01-01')`)
  syntheticCrm([1, 2, 5])
  const evidence = JSON.stringify([
    {
      accountId: scope.accountId,
      leadId: 1,
      createdAt: scope.start,
      eventId: 'receipt-a',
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

test('holds a call if the reviewed cached creation time disappears', async () => {
  const apply = await previewVerifiedCall()
  await pool.query(
    'UPDATE nutshell_leads SET nutshell_created_at=NULL WHERE nutshell_lead_id=1',
  )
  expect(await backfillHistoricalLeads(apply)).toMatchObject({
    enrolledLeadIds: [],
    report: { held: 1, reasons: { evidence_changed: 1 } },
  })
  expect((await pool.query('SELECT FROM lead_tracking_inbox')).rowCount).toBe(0)
})

test.each([null, '2026-01-01 00:00:00.000001'])(
  'a cached timestamp changed to %s at transaction entry stays held after restoration',
  async (timestamp) => {
    const apply = await previewVerifiedCall()
    pool.once('acquire', (client) => {
      const query = client.query
      client.query = new Proxy(query, {
        apply(target, receiver, params) {
          if (params[0] === 'BEGIN ISOLATION LEVEL SERIALIZABLE') {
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
      enrolledLeadIds: [],
      report: {
        held: 1,
        failed: 0,
        unfinished: 0,
        reasons: { evidence_changed: 1 },
      },
    }
    expect(await backfillHistoricalLeads(apply)).toMatchObject(held)
    await pool.query(
      "UPDATE nutshell_leads SET nutshell_created_at='2026-01-01' WHERE nutshell_lead_id=1",
    )
    expect(await backfillHistoricalLeads(apply)).toMatchObject(held)
    expect((await pool.query('SELECT FROM lead_tracking_inbox')).rowCount).toBe(
      0,
    )
  },
)

test('only independently evidenced platform creation can promote a cached call, ahead of web', async () => {
  const result = await backfillHistoricalLeads(await previewVerifiedCall())
  expect(result.enrolledLeadIds).toEqual([1])
  expect(
    (
      await pool.query(
        'SELECT nutshell_lead_id FROM nutshell_leads WHERE platform_created_at IS NOT NULL ORDER BY 1',
      )
    ).rows,
  ).toEqual([{ nutshell_lead_id: 1 }, { nutshell_lead_id: 5 }])
  expect((await pool.query('SELECT FROM web_leads')).rowCount).toBe(0)
})

async function insertConflictingNotice() {
  await pool.query(`INSERT INTO lead_notifications(id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at)
    VALUES ('1-leads','9-users','rep@example.test','22-events','Private','https://example.test','2026-01-01')`)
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
  const result = await backfillHistoricalLeads(approvedArgs(digest))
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

test('resumes after a failed queue write without undoing the committed lead or taking a live lease', async () => {
  writeScope({ limit: 2 })
  await pool.query(
    `INSERT INTO lead_tracking_inbox(key,lead_id,lease_token,next_attempt_at) VALUES('live',999,'active',now()+interval '1 hour')`,
  )
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  await withFailedQueueWrite(2, async () => {
    expect((await backfillHistoricalLeads(apply)).report).toMatchObject({
      newlyEnrolled: 1,
      failed: 1,
      unfinished: 1,
      reasons: { constraint_violation: 1 },
    })
    const audit = readFileSync(`${manifest}.audit`, 'utf8')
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
  expect((await backfillHistoricalLeads(apply)).report).toMatchObject({
    newlyEnrolled: 2,
    failed: 0,
    unfinished: 0,
  })
  expect(
    (
      await pool.query(
        'SELECT lead_id, lease_token FROM lead_tracking_inbox ORDER BY 1',
      )
    ).rows,
  ).toEqual([
    { lead_id: 1, lease_token: null },
    { lead_id: 2, lease_token: null },
    { lead_id: 999, lease_token: 'active' },
  ])
})

test('requires the private source count if the provider omits its total and refuses a stale approval', async () => {
  const provider = fetch
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
    new URL(input).pathname === '/rest/leads'
      ? Response.json({
          meta: { instanceId: 'synthetic' },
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

test('cached inventory resolves the rep only in the configured account and cannot authorize enrollment', async () => {
  await pool.query(
    `INSERT INTO nutshell_leads(nutshell_lead_id,nutshell_created_at) VALUES (1,'2026-01-01'),(3,'2026-01-01')`,
  )
  writeScope({ inventory: 'withoutCreator' })
  syntheticCrm([1, 3], 'other')
  await expect(backfillHistoricalLeads(args)).rejects.toThrow()
  syntheticCrm([1, 3])
  const { digest, report } = await backfillHistoricalLeads(args)
  expect(report).toMatchObject({
    sourceCount: 2,
    previewed: 1,
    held: 1,
    selected: 0,
  })
  await expect(backfillHistoricalLeads(approvedArgs(digest))).rejects.toThrow()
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

test('reconciles a cancellation between commit and audit while live work competes', async () => {
  const { processLeadTracking } = await import('../lib/lead-tracking')
  const { processEmailCaptureBatch } = await import('../lib/lead-email-capture')
  await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES (99,'2026-01-01');
    INSERT INTO web_leads(lead_id,created_at,event_id,source_ids,initial_assignee,assignment_event_id)
    VALUES (98,'2026-01-01','control','{35}','13-users','981-events');
    INSERT INTO lead_notifications(id,assignee_id,assignee_email,assignment_event_id,company_name,lead_url,lead_created_at)
    VALUES ('98-leads','13-users','rep@example.test','981-events','Private','https://example.test','2026-01-01')`)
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
  writeScope({ limit: 2 })
  const { digest } = await backfillHistoricalLeads(args)
  const apply = approvedArgs(digest)
  const controller = new AbortController()
  const rename = files.rename
  const interrupted = vi
    .spyOn(files, 'rename')
    .mockImplementation(async (from, to) => {
      if (
        to === `${manifest}.audit` &&
        JSON.parse(readFileSync(from, 'utf8')).results.length
      ) {
        controller.abort()
        return
      }
      await rename(from, to)
    })
  try {
    await backfillHistoricalLeads(apply, controller.signal)
  } finally {
    interrupted.mockRestore()
  }
  expect(controller.signal.aborted).toBe(true)
  expect(await readEvidenceSnapshot([98, 99])).toEqual(before)
  expect(JSON.parse(readFileSync(`${manifest}.audit`, 'utf8')).results).toEqual(
    [],
  )
  expect(
    (
      await pool.query(
        'SELECT lead_id FROM tracking_candidates ORDER BY lead_id',
      )
    ).rows,
  ).toEqual([{ lead_id: 1 }, { lead_id: 98 }, { lead_id: 99 }])
  await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES (5,'2026-01-01');
    INSERT INTO lead_tracking_inbox(key,lead_id) VALUES ('live',5)`)
  expect(await processLeadTracking()).toMatchObject({ processed: 2, failed: 0 })
  expect(await processEmailCaptureBatch()).toMatchObject({
    processed: 2,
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
    const result = await backfillHistoricalLeads(apply)
    expect(await readEvidenceSnapshot([98, 99])).toEqual(before)
    expect(await readEvidenceSnapshot([5])).toEqual(processedLive)
    expect(result.enrolledLeadIds).toEqual([1, 2])
    expect(result.report).toMatchObject({
      sourceVersions: 2,
      emailVersions: 1,
      attachmentVersions: 1,
      observed: pass + 1,
    })
    expect(await processLeadTracking()).toMatchObject({
      processed: 1 - pass,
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

test('publishes an apply pause even if private cooldown storage fails', async () => {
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
    await expect(backfillHistoricalLeads(approvedArgs(digest))).rejects.toThrow(
      'disk_full',
    )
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
    await backfillHistoricalLeads(approvedArgs(digest))
    await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES (5,'2026-01-01');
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
  writeScope({ limit: 2 })
  const { digest } = await backfillHistoricalLeads(args)
  await backfillHistoricalLeads(approvedArgs(digest))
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
  await backfillHistoricalLeads(apply)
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
  expect((await backfillHistoricalLeads(apply)).report).toMatchObject({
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
    await pool.query(`INSERT INTO nutshell_leads(nutshell_lead_id,platform_created_at) VALUES (5,'2026-01-01');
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
  await backfillHistoricalLeads(apply)
  emailProvider(false)
  await processEmailCapture(2)
  expect((await backfillHistoricalLeads(apply)).report.captureGaps).toBe(0)
  await pool.query(
    `INSERT INTO lead_capture_runs(lead_id,scope,manifest,started_at) SELECT lead_id,scope,manifest,clock_timestamp() FROM lead_capture_runs`,
  )
  expect((await backfillHistoricalLeads(apply)).report).toMatchObject({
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
  await backfillHistoricalLeads(apply)
  expect(await processLeadTracking()).toMatchObject({ processed: 1, failed: 0 })
  emailProvider()
  await expect(processEmailCapture(1)).rejects.toThrow()
  expect((await backfillHistoricalLeads(apply)).report).toMatchObject({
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
  const window = [scope.start, scope.end]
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
      created_at: new Date(scope.start),
      first_conversion_at: null,
      target: 'baseline_qualified',
      denominator: 0,
    },
  ])
  const before = (await backfillHistoricalLeads(apply)).report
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
  const after = (await backfillHistoricalLeads(apply)).report
  expect((await backfillHistoricalLeads(apply)).report).toEqual(after)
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
