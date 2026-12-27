import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

const enabled = process.env.BILLBOARD_TRACKING_TEST === '1'
const test = it.skipIf(!enabled)
const entry = './backfill-historical-leads'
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
vi.mock('@/db', () => ({
  getPgPool: async () => pool,
  getDb: async () => drizzle(pool),
}))

beforeAll(async () => {
  if (!enabled) return
  const parent = resolve('.amp/in/orb-backup')
  mkdirSync(parent, { recursive: true })
  root = mkdtempSync(`${parent}/historical-`)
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
      `-h '' -k ${root}`,
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  pool = new Pool({ host: root, user: 'postgres', database: 'postgres' })
  await pool.query('CREATE EXTENSION vector')
  for (const migration of readMigrationFiles({ migrationsFolder: 'drizzle' }))
    for (const sql of migration.sql) await pool.query(sql)
  vi.stubEnv('HISTORICAL_LEADS_ENVIRONMENT', 'test')
  vi.stubEnv('NUTSHELL_CAPTURE_ACCOUNT_ID', 'synthetic')
  vi.stubEnv('NUTSHELL_API_KEY', 'synthetic')
  vi.stubEnv('NUTSHELL_INTEGRATION_EMAIL', 'integration@example.test')
}, 30000)

afterAll(async () => {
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
      expect(method).toBe('getLead')
      const id = params.leadId
      return Response.json({
        result: {
          id,
          createdTime: id === 4 ? scope.end : scope.start,
          assignee: { entityType: 'Users', id: id === 3 ? 22 : 21 },
          sources: [{ id: 35 }],
        },
      })
    }
    const lead =
      url.searchParams.get('entity_id') ?? url.pathname.split('/').at(-1)
    if (url.pathname === '/rest/events')
      return Response.json({
        meta,
        events: [
          {
            id: '10-events',
            createdTime: created,
            payloadType: 'leads',
            action: 'create',
            links: { payloads: [lead] },
          },
          {
            id: '11-events',
            createdTime: created,
            payloadType: 'assignments',
            action: 'create',
            links: { payloads: ['12-assignments'] },
          },
        ],
        payloads: [
          {
            id: '12-assignments',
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

beforeEach(async () => {
  if (!enabled) return
  await pool.query(
    'TRUNCATE web_leads, nutshell_leads, lead_tracking_inbox, lead_tracking_state, lead_notifications, nutshell_webhook_inbox CASCADE',
  )
  const directory = mkdtempSync(`${root}/run-`)
  manifest = `${directory}/manifest`
  writeFileSync(`${directory}/scope`, JSON.stringify(scope))
  args = ['--scope', `${directory}/scope`, '--manifest', manifest]
  syntheticCrm([1, 2, 3, 4])
})

test('preview reconciles the whole window but selects only the current rep, start inclusive and end exclusive', async () => {
  const { backfillHistoricalLeads } = await import(entry)
  const preview = await backfillHistoricalLeads(args)
  expect(preview.report).toMatchObject({
    previewed: 2,
    verifiedWeb: 2,
    selected: 1,
    newlyEnrolled: 0,
  })
  expect(statSync(manifest).mode & 0o777).toBe(0o600)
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
  const { backfillHistoricalLeads } = await import(entry)
  const { digest } = await backfillHistoricalLeads(args)
  const apply = [...args, '--apply', '--approve', digest]
  await expect(
    backfillHistoricalLeads([...args, '--apply', '--approve', '0'.repeat(64)]),
  ).rejects.toThrow()
  writeFileSync(args[1], JSON.stringify({ ...scope, limit: 2 }))
  await expect(backfillHistoricalLeads(apply)).rejects.toThrow()
  writeFileSync(args[1], JSON.stringify(scope))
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

test('enrolls once without notifying, preserves first assignment and reconciles pending work on replay', async () => {
  const { backfillHistoricalLeads } = await import(entry)
  await pool.query(
    `INSERT INTO nutshell_webhook_inbox (event_id,lead_id,origin,status) VALUES ('cleared:v1','1-leads','cleanup','processed')`,
  )
  const { digest, runId } = await backfillHistoricalLeads(args)
  const apply = [...args, '--apply', '--approve', digest]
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
})
