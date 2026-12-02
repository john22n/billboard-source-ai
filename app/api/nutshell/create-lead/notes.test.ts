import {
  afterAll,
  beforeAll,
  beforeEach,
  afterEach,
  expect,
  it,
  vi,
} from 'vitest'
import { NextRequest } from 'next/server'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'

const enabled = process.env.BILLBOARD_ATTACHMENT_TEST === '1'
const test = it.skipIf(!enabled)
let pool: Pool
let directory: string
let started = false
vi.mock('@/db', () => ({ getDb: async () => drizzle(pool) }))
const actor = vi.hoisted(() => ({ id: 'rep' }))

vi.mock('@/lib/auth', () => ({
  getSession: async () => ({
    userId: actor.id,
    email: 'rep@example.test',
    sessionStartedAt: 123,
  }),
}))
vi.mock('@/lib/config', () => ({
  serverConfig: {
    nutshell: { requireApiKey: () => 'test-only' },
    auth: { jwtSecret: 'test-secret-that-is-long-enough-for-hs256-signing' },
  },
  isMissingConfig: () => false,
  configErrorResponseBody: () => ({}),
}))
import { POST } from './route'
import { POST as recover } from '../recover-note/route'

beforeAll(async () => {
  if (!enabled) return
  const root = resolve('.amp/in/orb-backup')
  mkdirSync(root, { recursive: true })
  directory = mkdtempSync(`${root}/note-delivery-pg-`)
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
      `-h '' -k ${directory}`,
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  pool = new Pool({ host: directory, user: 'postgres', database: 'postgres' })
  await pool.query('CREATE EXTENSION vector')
  for (const migration of readMigrationFiles({ migrationsFolder: 'drizzle' }))
    for (const sql of migration.sql) await pool.query(sql)
  await pool.query(
    `INSERT INTO "User" (id, email) VALUES ('rep','rep@example.test')`,
  )
}, 30000)

beforeEach(async () => {
  if (enabled) await pool.query('TRUNCATE nutshell_leads')
})

afterAll(async () => {
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
      stdio: 'pipe',
    })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  actor.id = 'rep'
})

test('reports a rejected transcript note separately from successful lead creation', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'newNote')
        return Response.json({ error: { message: 'Rejected' } })
      const results: Record<string, unknown> = {
        findUsers: [{ id: 1, emails: ['rep@example.test'] }],
        searchUniversal: { accounts: [{ id: 2, name: 'Alpine Dental' }] },
        newContact: { id: 3 },
        newSource: { id: 4 },
        newLead: { id: 42 },
        getLead: { id: 42, notes: [] },
      }
      return Response.json({ result: results[method] ?? [] })
    }),
  )
  const response = await POST(
    new NextRequest('http://localhost/api/nutshell/create-lead', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Rep',
        entityName: 'Alpine Dental',
        phone: '3035550100',
        email: 'client@example.test',
        transcript: 'Caller: I need a board near Denver.',
      }),
    }),
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    success: true,
    leadId: 42,
    noteDelivery: { state: 'rejected', noteId: null },
    noteRecovery: {
      leadId: 42,
      text: expect.stringContaining('--- CALL TRANSCRIPT ---'),
    },
  })
})

test.each([
  'success',
  'lost-response',
  'rejected',
  'invisible',
  'changed-text',
] as const)(
  'reconciles %s against the existing lead without duplicating uncertain writes',
  async (failure) => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let notes: { id: number; note: string }[] = []
    let creations = 0
    let leads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const { method, params } = JSON.parse(init.body)
        if (method === 'newNote') {
          creations++
          if (creations === 1 && failure === 'rejected')
            return Response.json({ error: { message: 'Rejected' } })
          notes =
            failure === 'invisible'
              ? []
              : [
                  {
                    id: 77,
                    note:
                      failure === 'changed-text'
                        ? 'Different text'
                        : params.note,
                  },
                ]
          if (
            creations === 1 &&
            ['lost-response', 'invisible'].includes(failure)
          )
            throw new Error('Response lost after write')
          return Response.json({ result: { id: 77 } })
        }
        if (method === 'newLead') leads++
        const results: Record<string, unknown> = {
          findUsers: [{ id: 1, emails: ['rep@example.test'] }],
          searchUniversal: { accounts: [{ id: 2, name: 'Alpine Dental' }] },
          newContact: { id: 3 },
          newSource: { id: 4 },
          newLead: { id: 42 },
          getLead: { id: 42, notes },
          findStagesets: [],
          searchByEmail: { contacts: [] },
        }
        expect(method in results).toBe(true)
        return Response.json({ result: results[method] })
      }),
    )
    const created = await POST(
      new NextRequest('http://localhost/api/nutshell/create-lead', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Rep',
          entityName: 'Alpine Dental',
          phone: '3035550100',
          email: 'client@example.test',
          transcript: 'Caller: $4,000 if available.',
        }),
      }),
    )
    const { noteRecovery, noteDelivery } = await created.json()
    expect(noteDelivery.state).toBe(
      failure === 'success'
        ? 'verified'
        : failure === 'rejected'
          ? 'rejected'
          : 'unknown',
    )
    const original = noteRecovery ?? { leadId: 42, text: notes[0].note }
    const request = (body = original) =>
      new Request('http://localhost/api/nutshell/recover-note', {
        method: 'POST',
        body: JSON.stringify(body),
      })
    expect(
      (await recover(request({ ...original, text: 'Changed transcript' })))
        .status,
    ).toBe(403)
    expect((await recover(request({ ...original, leadId: 43 }))).status).toBe(
      403,
    )
    actor.id = 'another-rep'
    expect((await recover(request())).status).toBe(403)
    actor.id = 'rep'
    const responses = await Promise.all([
      recover(request()),
      recover(request()),
    ])
    const expectedState =
      failure === 'invisible' || failure === 'changed-text'
        ? 'unknown'
        : 'verified'
    const results = await Promise.all(
      responses.map((response) => response.json()),
    )
    expect(
      results.some((result) => result.noteDelivery?.state === expectedState),
    ).toBe(true)
    expect(await (await recover(request())).json()).toMatchObject({
      leadId: 42,
      noteDelivery: {
        state: expectedState,
        noteId: failure === 'invisible' ? null : 77,
      },
    })
    expect(leads).toBe(1)
    expect(creations).toBe(failure === 'rejected' ? 2 : 1)
  },
)
