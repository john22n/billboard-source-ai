import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { createAttachmentCapture } from './lead-attachment-capture'

const enabled = process.env.BILLBOARD_ATTACHMENT_TEST === '1'
let directory: string
let pool: Pool
let started = false
const pdf = Buffer.from('%PDF-1.7\nsynthetic contract A\n%%EOF')
const origin = 'https://app.nutshell.com'
const scope = {
  leadId: 101,
  emails: [
    {
      emailId: '201-emails',
      decision: 'confirmed' as const,
      reviewer: 'local-reviewer',
      reason: 'Reviewed this email against the lead',
      reviewedAt: '2026-12-01T10:00:00Z',
    },
  ],
}

function email(fileId = '301-files', emailId = '201-emails') {
  return {
    meta: { instanceId: 'synthetic-account' },
    emails: [{ id: emailId, body: '', links: { files: [fileId] } }],
    files: [
      {
        id: fileId,
        filename: 'contract.pdf',
        mimetype: 'application/pdf',
        createdTime: 1796119200,
        deletedTime: null,
        isAvailable: true,
        href: `${origin}/rest/emails/${emailId}/files/${fileId}`,
        links: { parent: { id: emailId } },
      },
    ],
  }
}

async function importer(allowedLeadIds = [101]) {
  return createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    credentials: 'synthetic-credentials',
    encryptionKey: Buffer.alloc(32, 7),
    allowedLeadIds,
  })
}

async function existingDocument() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.includes('/files/')
        ? new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
        : Response.json(email()),
    ),
  )
  const capture = await importer()
  await capture.capture(scope)
  return (await capture.read(101)).attachments[0]
}

beforeAll(async () => {
  if (!enabled) return
  const root = resolve('.amp/in/orb-backup')
  mkdirSync(root, { recursive: true })
  directory = mkdtempSync(`${root}/attachments-pg-`)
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
      "-h 127.0.0.1 -p 54342 -k ''",
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  pool = new Pool({
    host: '127.0.0.1',
    port: 54342,
    user: 'postgres',
    database: 'postgres',
  })
  await pool.query('CREATE EXTENSION vector')
  for (const migration of readMigrationFiles({ migrationsFolder: 'drizzle' }))
    for (const sql of migration.sql) await pool.query(sql)
  await pool.query(`INSERT INTO nutshell_leads (nutshell_lead_id, platform_created_at) SELECT id, now() FROM generate_series(101,106) id;
    INSERT INTO nutshell_leads (nutshell_lead_id) VALUES (999)`)
}, 30000)

beforeEach(async () => {
  if (enabled) await pool.query('DELETE FROM lead_records')
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'smart', '-w', 'stop'], {
      stdio: 'pipe',
    })
})

it
  .skipIf(!enabled)
  .each(['system:verified-lead-timeline', 'system:platform-lead-timeline'])(
  'refuses manual capture as %s before starting a run',
  async (reviewer) => {
    const capture = await importer()
    const fetcher = vi.fn(async () => Response.json(email()))
    vi.stubGlobal('fetch', fetcher)
    await expect(
      capture.capture({
        leadId: scope.leadId,
        emails: [{ ...scope.emails[0], reviewer }],
      }),
    ).rejects.toThrow(/reserved/i)
    expect(fetcher).not.toHaveBeenCalled()
    expect(
      (await pool.query('SELECT id FROM lead_capture_runs')).rowCount,
    ).toBe(0)
  },
)

it.skipIf(!enabled)(
  'rejects an allowed ID without Tracked Lead eligibility before reading any evidence',
  async () => {
    const capture = await importer([999])
    const fetcher = vi.fn(async () => Response.json(email()))
    vi.stubGlobal('fetch', fetcher)
    await expect(capture.capture({ ...scope, leadId: 999 })).rejects.toThrow(
      'Not eligible for Tracked Lead capture',
    )
    expect(fetcher).not.toHaveBeenCalled()
  },
)

it
  .skipIf(!enabled)
  .each([
    '2026-12-01T10:00:00+0000',
    '2026-12-01T10:00:00-0330',
    '2026-12-01T10:00:00+05:45',
  ])(
  'preserves the original review timestamp %s on retry',
  async (reviewedAt) => {
    const capture = await importer()
    const emails = [{ ...scope.emails[0], decision: 'rejected', reviewedAt }]
    await capture.capture({ leadId: scope.leadId, emails })
    await capture.capture({ leadId: scope.leadId, emails })
    const { runs } = await capture.read(scope.leadId)
    expect(runs.map((run) => run.scope)).toEqual([emails, emails])
  },
)

it
  .skipIf(!enabled)
  .each([
    '2026-12-01T10:00:00+0560',
    '2026-12-01T10:00:00',
    '2026-02-30T10:00:00+0000',
  ])('rejects invalid review timestamp %s', async (reviewedAt) => {
  const capture = await importer()
  await expect(
    capture.capture({
      leadId: scope.leadId,
      emails: [{ ...scope.emails[0], decision: 'rejected', reviewedAt }],
    }),
  ).rejects.toThrow('reviewedAt')
})

it.skipIf(!enabled)(
  'captures an empty-body PDF with source provenance and preserves its first observation on retry',
  async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/301-files')
          ? new Response(pdf, {
              headers: { 'content-type': 'application/pdf' },
            })
          : Response.json(email()),
      ),
    )
    const capture = await importer()
    const run = await capture.capture(scope)
    expect(run.state).toBe('completed')
    const first = await capture.read(101)
    expect(first.attachments).toHaveLength(1)
    expect(first.attachments[0]).toMatchObject({
      emailId: '201-emails',
      fileId: '301-files',
      filename: 'contract.pdf',
      state: 'captured',
      occurredAt: null,
      sourceCreatedAt: '2026-12-01T10:00:00.000Z',
    })
    expect(
      await capture.original(101, first.attachments[0].documentId!),
    ).toEqual(pdf)
    await capture.capture(scope)
    const retry = await capture.read(101)
    expect(retry.attachments).toEqual(first.attachments)
    expect(retry.runs).toHaveLength(2)
    expect(retry.runs[0].scope).toEqual(scope.emails)
    expect(retry.runs[1].manifest).toMatchObject([
      {
        files: [
          {
            attachmentId: first.attachments[0].id,
            versionHash: first.attachments[0].versionHash,
          },
        ],
      },
    ])
    expect(JSON.stringify(retry)).not.toContain('synthetic-credentials')
    expect(JSON.stringify(retry)).not.toContain('href')
  },
)

it.skipIf(!enabled)(
  'keeps separate occurrences for shared bytes and appends changed bytes under the same source identity',
  async () => {
    const capture = await importer([102])
    const request = {
      leadId: 102,
      emails: ['202-emails', '203-emails'].map((emailId) => ({
        ...scope.emails[0],
        emailId,
      })),
    }
    let bytes = pdf
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/files/'))
          return new Response(bytes, {
            headers: { 'content-type': 'application/pdf' },
          })
        const emailId = url.split('/').at(-1)!
        return Response.json(email('302-files', emailId))
      }),
    )
    await capture.capture(request)
    const first = await capture.read(102)
    expect(first.attachments).toHaveLength(2)
    expect(first.documents).toHaveLength(1)
    expect(first.attachments[0].documentId).toBe(
      first.attachments[1].documentId,
    )
    bytes = Buffer.from('%PDF-1.7\nchanged schedule B\n%%EOF')
    await capture.capture({ ...request, emails: request.emails.slice(0, 1) })
    const changed = await capture.read(102)
    expect(changed.attachments).toHaveLength(3)
    expect(changed.documents).toHaveLength(2)
    expect(changed.attachments.slice(0, 2)).toEqual(first.attachments)
    expect(
      await capture.original(102, changed.attachments[2].documentId!),
    ).toEqual(bytes)
    expect(
      await capture.original(102, first.attachments[0].documentId!),
    ).toEqual(pdf)
  },
)

it.skipIf(!enabled)(
  'retains a failed listing and a partial download, then retries without duplicating successful sources',
  async () => {
    const capture = await importer([103])
    const request = {
      leadId: 103,
      emails: ['204-emails', '205-emails'].map((emailId) => ({
        ...scope.emails[0],
        emailId,
      })),
    }
    let attempt = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/205-emails') && attempt === 0)
          return new Response(null, { status: 503 })
        if (url.endsWith('/304-files') && attempt === 0)
          return new Response(pdf, {
            headers: {
              'content-type': 'application/pdf',
              'content-length': '1000',
            },
          })
        if (url.includes('/files/'))
          return new Response(pdf, {
            headers: { 'content-type': 'application/pdf' },
          })
        const emailId = url.split('/').at(-1)!
        return Response.json(
          email(emailId === '204-emails' ? '304-files' : '305-files', emailId),
        )
      }),
    )
    expect((await capture.capture(request)).state).toBe('partial')
    const failed = await capture.read(103)
    expect(failed.documents).toHaveLength(0)
    expect(failed.attachments[0].state).toBe('truncated')
    expect(failed.runs[0].manifest).toMatchObject([
      { emailId: '204-emails', files: [{ state: 'truncated' }] },
      { emailId: '205-emails', state: 'listing_failed' },
    ])
    attempt++
    expect((await capture.capture(request)).state).toBe('completed')
    const recovered = await capture.read(103)
    expect(recovered.attachments).toHaveLength(3)
    expect(recovered.documents).toHaveLength(1)
    expect(recovered.runs[0]).toEqual(failed.runs[0])
    await capture.capture(request)
    expect((await capture.read(103)).attachments).toEqual(recovered.attachments)
  },
)

it.skipIf(!enabled)(
  'finishes capture runs even when the application clock trails PostgreSQL',
  async () => {
    const capture = await importer()
    const request = {
      leadId: 101,
      emails: [{ ...scope.emails[0], decision: 'rejected' as const }],
    }
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2000-01-01T00:00:00Z'))
    try {
      await expect(capture.capture(request)).resolves.toMatchObject({
        state: 'completed',
      })
      await pool.query(`ALTER TABLE lead_capture_runs ADD CONSTRAINT block_manifest
        CHECK (manifest = '[]'::jsonb) NOT VALID`)
      await expect(capture.capture(request)).rejects.toThrow('Capture failed')
      const { rows } =
        await pool.query(`SELECT state, ended_at >= started_at AS ordered
        FROM lead_capture_runs ORDER BY state`)
      expect(rows).toEqual([
        { state: 'completed', ordered: true },
        { state: 'failed', ordered: true },
      ])
    } finally {
      vi.useRealTimers()
      await pool.query(
        'ALTER TABLE lead_capture_runs DROP CONSTRAINT IF EXISTS block_manifest',
      )
    }
  },
)

it.skipIf(!enabled)(
  'records reviewed rejected and uncertain associations without requesting their contents, and denies out-of-scope access',
  async () => {
    const existing = await existingDocument()
    const capture = await importer([104])
    const fetcher = vi.fn(() => {
      throw new Error('Must not fetch unrelated content')
    })
    vi.stubGlobal('fetch', fetcher)
    await capture.capture({
      leadId: 104,
      emails: [
        { ...scope.emails[0], decision: 'rejected' },
        { ...scope.emails[0], emailId: '206-emails', decision: 'uncertain' },
      ],
    })
    const result = await capture.read(104)
    expect(result.attachments).toHaveLength(0)
    expect(result.runs[0].manifest).toMatchObject([
      { state: 'rejected' },
      { state: 'uncertain' },
    ])
    await expect(capture.capture(scope)).rejects.toThrow('Lead access denied')
    await expect(capture.read(101)).rejects.toThrow('Lead access denied')
    await expect(capture.original(101, existing.documentId!)).rejects.toThrow(
      'Lead access denied',
    )
    await expect(capture.original(104, existing.documentId!)).rejects.toThrow(
      'Document unavailable',
    )
    expect(fetcher).not.toHaveBeenCalled()
  },
)

it.skipIf(!enabled)(
  'rejects credential-bearing unsafe URLs and redirects, retaining unsupported and unavailable metadata',
  async () => {
    const capture = await importer([105])
    const request = {
      leadId: 105,
      emails: [{ ...scope.emails[0], emailId: '207-emails' }],
    }
    const detail = email('307-files', '207-emails')
    const file = detail.files[0]
    detail.files = [
      { ...file, href: 'https://evil.example/contract.pdf?token=secret' },
      { ...file, id: '308-files', mimetype: 'application/zip' },
      { ...file, id: '309-files', isAvailable: false },
      {
        ...file,
        id: '310-files',
        href: `${origin}/rest/emails/207-emails/files/310-files`,
      },
    ]
    detail.emails[0].links.files = detail.files.map((f) => f.id)
    const fetcher = vi.fn(async (url: string, options: RequestInit) => {
      expect(new URL(url).origin).toBe(origin)
      expect(options.redirect).toBe('error')
      return url.endsWith('/310-files')
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example/' },
          })
        : Response.json(detail)
    })
    vi.stubGlobal('fetch', fetcher)
    expect((await capture.capture(request)).state).toBe('partial')
    const result = await capture.read(105)
    expect(result.documents).toHaveLength(0)
    expect(result.attachments.map((a) => a.state)).toEqual([
      'quarantined',
      'unsupported',
      'unavailable',
      'inaccessible',
    ])
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(result)).not.toContain('secret')
  },
)

it.skipIf(!enabled)(
  'does not accept missing attachment rows, foreign accounts, or conflicting lead associations as complete',
  async () => {
    await existingDocument()
    const capture = await importer([106])
    let detail = email('311-files', '208-emails')
    detail.files = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(detail)),
    )
    const request = {
      leadId: 106,
      emails: [{ ...scope.emails[0], emailId: '208-emails' }],
    }
    expect((await capture.capture(request)).state).toBe('partial')
    detail = email('311-files', '208-emails')
    detail.meta.instanceId = 'another-account'
    expect((await capture.capture(request)).state).toBe('failed')
    expect((await capture.capture({ ...scope, leadId: 106 })).state).toBe(
      'failed',
    )
    const result = await capture.read(106)
    expect(result.attachments).toHaveLength(0)
    expect(result.runs[2].manifest).toMatchObject([
      { state: 'association_conflict' },
    ])
  },
)

it.skipIf(!enabled).each([
  ['unrelated parent', '302-files', '202-emails', 'completed'],
  ['duplicate match', '301-files', '201-emails', 'partial'],
  ['conflicting parent', '301-files', '202-emails', 'partial'],
  ['unlisted sibling', '302-files', '201-emails', 'partial'],
] as const)(
  'isolates attachment metadata with %s',
  async (_, fileId, parent, state) => {
    const detail = email()
    detail.files.unshift({
      ...email(fileId, parent).files[0],
      filename: 'private-other.pdf',
    })
    const downloads: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      if (!url.includes('/files/')) return Response.json(detail)
      downloads.push(url)
      return new Response(pdf, {
        headers: { 'content-type': 'application/pdf' },
      })
    })
    const capture = await importer()
    expect((await capture.capture(scope)).state).toBe(state)
    const result = await capture.read(101)
    expect(JSON.stringify(result)).not.toContain('private-other.pdf')
    expect(downloads).toEqual(
      state === 'completed' ? [email().files[0].href] : [],
    )
    if (state === 'completed') {
      expect(result.attachments).toHaveLength(1)
      expect(result.runs[0].manifest).toMatchObject([{ ignoredFileCount: 1 }])
    }
  },
)

it.skipIf(!enabled).each([
  { label: 'explicit empty links', links: { files: [] }, state: 'completed' },
  {
    label: 'missing related file rows',
    links: { files: ['301-files'] },
    state: 'partial',
  },
  { label: 'missing file links', links: {}, state: 'partial' },
])(
  'handles an omitted related-files collection with $label',
  async ({ links, state }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [{ id: '201-emails', body: 'Full customer reply.', links }],
        }),
      ),
    )
    const capture = await importer()
    expect((await capture.capture(scope)).state).toBe(state)
    const result = await capture.read(101)
    expect(result.attachments).toHaveLength(0)
    expect(result.emails).toHaveLength(1)
    expect((await capture.emailOriginal(101, result.emails[0].id)).body).toBe(
      'Full customer reply.',
    )
  },
)

it.skipIf(!enabled)(
  'persists source revision and timestamps before downloading, with unknown action time left unknown',
  async () => {
    const capture = await importer()
    const detail = email()
    const revised = {
      ...detail,
      files: [
        { ...detail.files[0], rev: 'revision-2', modifiedTime: 1796122800 },
      ],
    }
    let observed = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.includes('/files/')) return Response.json(revised)
        const during = await capture.read(101)
        expect(during.runs[0].state).toBe('running')
        expect(during.runs[0].manifest).toMatchObject([
          {
            files: [
              {
                sourceRevision: 'revision-2',
                sourceCreatedAt: '2026-12-01T10:00:00.000Z',
                sourceModifiedAt: '2026-12-01T11:00:00.000Z',
                state: 'pending',
              },
            ],
          },
        ])
        observed = true
        return new Response(pdf, {
          headers: { 'content-type': 'application/pdf' },
        })
      }),
    )
    await capture.capture(scope)
    expect(observed).toBe(true)
    const result = await capture.read(101)
    expect(result.attachments[0].occurredAt).toBeNull()
  },
)

it.skipIf(!enabled)(
  'bounds downloads without trusting Content-Length and does not retain non-PDF response bodies',
  async () => {
    const capture = await importer()
    let bytes = Buffer.alloc(10 * 1024 * 1024 + 1, 65)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/files/')
          ? new Response(bytes, {
              headers: { 'content-type': 'application/pdf' },
            })
          : Response.json(email()),
      ),
    )
    expect((await capture.capture(scope)).state).toBe('partial')
    bytes = Buffer.from('<html>not a PDF</html>')
    expect((await capture.capture(scope)).state).toBe('partial')
    const result = await capture.read(101)
    expect(result.documents).toHaveLength(0)
    expect(result.attachments.map((a) => a.state)).toEqual(['quarantined'])
  },
)

it.skipIf(!enabled)(
  'does not mistake a partial HTTP response for a complete original',
  async () => {
    const capture = await importer()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/files/')
          ? new Response(pdf, {
              status: 206,
              headers: { 'content-type': 'application/pdf' },
            })
          : Response.json(email()),
      ),
    )
    expect((await capture.capture(scope)).state).toBe('partial')
    const result = await capture.read(101)
    expect(result.documents).toHaveLength(0)
    expect(result.attachments[0].state).toBe('truncated')
  },
)

it.skipIf(!enabled)(
  'concurrent imports preserve one source version, and originals cannot be decrypted with a different key',
  async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/files/')
          ? new Response(pdf, {
              headers: { 'content-type': 'application/pdf' },
            })
          : Response.json(email()),
      ),
    )
    const capture = await importer()
    await Promise.all([capture.capture(scope), capture.capture(scope)])
    const result = await capture.read(101)
    expect(result.attachments).toHaveLength(1)
    expect(result.documents).toHaveLength(1)
    expect(result.runs.map((r) => r.state)).toEqual(['completed', 'completed'])
    const wrongKey = createAttachmentCapture({
      pool,
      accountId: 'synthetic-account',
      credentials: 'synthetic',
      encryptionKey: Buffer.alloc(32, 8),
      allowedLeadIds: [101],
    })
    await expect(
      wrongKey.original(101, result.documents[0].id),
    ).rejects.toThrow()
  },
)

it.skipIf(!enabled)(
  'preserves the full transcript-bearing note, its source revision, and edits without rewriting earlier content',
  async () => {
    const capture = await importer()
    const text =
      'Goals: local awareness\n\n--- CALL TRANSCRIPT ---\n\nSales Rep: What is your budget?\nCaller: $4,000, if the board is available.\n'
    let note = {
      id: 401,
      rev: '1',
      entityType: 'Notes',
      createdTime: '2026-12-01T10:00:00+0000',
      date: '2026-11-30T09:00:00+0000',
      note: text,
      noteMarkup: text,
      noteHtml: '<p>Original HTML</p>',
      user: { id: 7 },
      originId: 283,
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/v1/json')
          ? Response.json({ result: { id: 101, notes: [note] } })
          : Response.json({
              meta: { instanceId: 'synthetic-account' },
              leads: [{ id: '101-leads' }],
            }),
      ),
    )
    const request = {
      leadId: 101,
      notes: [
        {
          noteId: 401,
          decision: 'confirmed',
          reviewer: 'local-reviewer',
          reason: 'Lead note contains the recorded call transcript',
          reviewedAt: '2026-12-01T12:00:00Z',
          contentKind: 'contains_transcript',
        },
      ],
    }
    expect((await capture.capture(request)).state).toBe('completed')
    const first = await capture.read(101)
    expect(first.notes).toHaveLength(1)
    expect(first.notes[0]).toMatchObject({
      noteId: 401,
      sourceRevision: '1',
      contentKind: 'contains_transcript',
      occurredAt: null,
      sourceCreatedAt: '2026-12-01T10:00:00.000Z',
      sourceLoggedAt: '2026-11-30T09:00:00.000Z',
    })
    expect(await capture.noteOriginal(101, first.notes[0].id)).toEqual({
      note: text,
      noteMarkup: text,
      noteHtml: '<p>Original HTML</p>',
    })
    expect(JSON.stringify(first)).not.toContain('What is your budget?')
    await capture.capture(request)
    expect((await capture.read(101)).notes).toEqual(first.notes)
    note = {
      ...note,
      rev: '2',
      note: `${text}Sales Rep: I will check availability.\n`,
    }
    await capture.capture(request)
    const revised = await capture.read(101)
    expect(revised.notes).toHaveLength(2)
    expect(revised.notes[0]).toEqual(first.notes[0])
    expect((await capture.noteOriginal(101, revised.notes[1].id)).note).toBe(
      note.note,
    )
    expect((await capture.noteOriginal(101, first.notes[0].id)).note).toBe(text)
    await expect(
      (await importer([102])).noteOriginal(101, first.notes[0].id),
    ).rejects.toThrow('Lead access denied')
    await expect(
      capture.noteOriginal(101, '00000000-0000-4000-8000-000000000000'),
    ).rejects.toThrow('Note unavailable')
  },
)

it.skipIf(!enabled)(
  'keeps missing notes visible as gaps and does not label an unclassified note as a transcript',
  async () => {
    const capture = await importer()
    const request = {
      leadId: 101,
      notes: [402, 403].map((noteId) => ({
        noteId,
        decision: 'confirmed',
        reviewer: 'local-reviewer',
        reason: 'Reviewed lead membership',
        reviewedAt: '2026-12-01T12:00:00Z',
      })),
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/v1/json')
          ? Response.json({
              result: {
                id: 101,
                notes: [
                  {
                    id: 402,
                    rev: '1',
                    entityType: 'Notes',
                    note: 'AI summary: prospect may be interested.',
                  },
                ],
              },
            })
          : Response.json({
              meta: { instanceId: 'synthetic-account' },
              leads: [{ id: '101-leads' }],
            }),
      ),
    )
    expect((await capture.capture(request)).state).toBe('partial')
    const result = await capture.read(101)
    expect(result.notes).toHaveLength(1)
    expect(result.notes[0].contentKind).toBe('unknown')
    expect(result.notes[0].sourceCreatedAt).toBeNull()
    expect(result.runs[0].manifest).toMatchObject([
      { noteId: 402, state: 'captured' },
      { noteId: 403, state: 'unavailable' },
    ])
  },
)

it.skipIf(!enabled)(
  'does not fetch unconfirmed notes or accept transcripts from a different account or lead',
  async () => {
    const capture = await importer()
    const source = {
      noteId: 404,
      decision: 'uncertain',
      reviewer: 'local-reviewer',
      reason: 'Association not confirmed',
      reviewedAt: '2026-12-01T12:00:00Z',
    }
    const fetcher = vi.fn(async () =>
      Response.json({
        meta: { instanceId: 'other-account' },
        leads: [{ id: '101-leads' }],
      }),
    )
    vi.stubGlobal('fetch', fetcher)
    await capture.capture({ leadId: 101, notes: [source] })
    expect(fetcher).not.toHaveBeenCalled()
    source.decision = 'confirmed'
    expect(
      (await capture.capture({ leadId: 101, notes: [source] })).state,
    ).toBe('failed')
    expect(fetcher).toHaveBeenCalledTimes(1)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/v1/json')
          ? Response.json({
              result: {
                id: 102,
                notes: [
                  {
                    id: 404,
                    entityType: 'Notes',
                    note: 'Another lead transcript',
                  },
                ],
              },
            })
          : Response.json({
              meta: { instanceId: 'synthetic-account' },
              leads: [{ id: '101-leads' }],
            }),
      ),
    )
    expect(
      (await capture.capture({ leadId: 101, notes: [source] })).state,
    ).toBe('failed')
    expect((await capture.read(101)).notes).toHaveLength(0)
  },
)

it.skipIf(!enabled)(
  'preserves complete sales and client email bodies and recipients without stripping quoted history, and versions edits',
  async () => {
    const capture = await importer()
    const body =
      'Hi Alex,\nHere is the proposal.\n\nRegards, Sales\n> Client: Can you send pricing?\n' +
      'Long message text. '.repeat(9000)
    const outbound = {
      id: '201-emails',
      subject: 'Re: Billboard campaign',
      body,
      bodyHtml: '<p>Hi Alex,</p><blockquote>Can you send pricing?</blockquote>',
      createdTime: 1796119200,
      sentTime: 1796119260,
      isEmailAutomation: false,
      links: {
        from: ['Sales <sales@example.test>'],
        to: ['Alex <client@example.test>'],
        cc: ['Manager <manager@example.test>'],
        bcc: [],
        files: [],
      },
    }
    const inbound = {
      ...outbound,
      id: '202-emails',
      body: 'Yes, if the northbound board is available.\n\n> ' + body,
      bodyHtml: null,
      sentTime: 1796211060,
      links: {
        ...outbound.links,
        from: outbound.links.to,
        to: outbound.links.from,
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [url.endsWith('201-emails') ? outbound : inbound],
          files: [],
        }),
      ),
    )
    const request = {
      leadId: 101,
      emails: [scope.emails[0], { ...scope.emails[0], emailId: '202-emails' }],
    }
    expect((await capture.capture(request)).state).toBe('completed')
    const first = await capture.read(101)
    expect(first.emails).toHaveLength(2)
    const sent = first.emails.find(
      (e: { emailId: string }) => e.emailId === '201-emails',
    )!
    const received = first.emails.find(
      (e: { emailId: string }) => e.emailId === '202-emails',
    )!
    expect(await capture.emailOriginal(101, sent.id)).toMatchObject({
      subject: outbound.subject,
      body,
      bodyHtml: outbound.bodyHtml,
      from: outbound.links.from,
      to: outbound.links.to,
      cc: outbound.links.cc,
      bcc: [],
      isEmailAutomation: false,
      replyProvenance: {
        state: 'not_exposed',
        source: 'nutshell-rest-email',
      },
    })
    expect(await capture.emailOriginal(101, received.id)).toMatchObject({
      body: inbound.body,
      bodyHtml: null,
      from: inbound.links.from,
      to: inbound.links.to,
    })
    expect(sent.sourceSentAt).toBe('2026-12-01T10:01:00.000Z')
    expect(received.sourceSentAt).toBe('2026-12-02T11:31:00.000Z')
    expect(JSON.stringify(first)).not.toContain('Can you send pricing?')
    await capture.capture(request)
    expect((await capture.read(101)).emails).toEqual(first.emails)
    outbound.body = 'Corrected price.\n' + body
    outbound.isEmailAutomation = true
    await capture.capture(request)
    const changed = await capture.read(101)
    expect(changed.emails).toHaveLength(3)
    expect(
      await capture.emailOriginal(101, changed.emails[2].id),
    ).toMatchObject({
      body: outbound.body,
      isEmailAutomation: true,
    })
    expect((await capture.emailOriginal(101, sent.id)).body).toBe(body)
    await expect(
      (await importer([102])).emailOriginal(101, sent.id),
    ).rejects.toThrow('Lead access denied')
    const wrongLead = await importer([101, 102])
    expect((await wrongLead.capture({ ...request, leadId: 102 })).state).toBe(
      'failed',
    )
    expect((await wrongLead.read(102)).emails).toHaveLength(0)
    await expect(wrongLead.emailOriginal(102, sent.id)).rejects.toThrow(
      'Email unavailable',
    )
  },
)

it.skipIf(!enabled)(
  'retains full email text even when attachment listing fails, and distinguishes absent bodies from empty ones',
  async () => {
    const capture = await importer()
    let message: Record<string, unknown> = {
      id: '201-emails',
      subject: 'Re: Signed agreement',
      body: 'Returned below.\n\nClient signature',
      links: { files: ['301-files'] },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          meta: { instanceId: 'synthetic-account' },
          emails: [message],
          files: [],
        }),
      ),
    )
    expect((await capture.capture(scope)).state).toBe('partial')
    let result = await capture.read(101)
    expect(result.emails).toHaveLength(1)
    expect((await capture.emailOriginal(101, result.emails[0].id)).body).toBe(
      message.body,
    )
    message = {
      id: '201-emails',
      excerpt: 'Only a snippet',
      links: { files: [] },
    }
    expect((await capture.capture(scope)).state).toBe('partial')
    result = await capture.read(101)
    expect(result.emails[1].contentState).toBe('missing')
    expect(
      (await capture.emailOriginal(101, result.emails[1].id)).body,
    ).toBeNull()
    message = { ...message, body: '' }
    expect((await capture.capture(scope)).state).toBe('completed')
    result = await capture.read(101)
    expect(result.emails[2].contentState).toBe('captured')
    expect((await capture.emailOriginal(101, result.emails[2].id)).body).toBe(
      '',
    )
    message = {
      id: '201-emails',
      bodyHtml: '<p>HTML-only customer reply</p>',
      links: { files: [] },
    }
    expect((await capture.capture(scope)).state).toBe('completed')
    result = await capture.read(101)
    expect(await capture.emailOriginal(101, result.emails[3].id)).toMatchObject(
      { body: null, bodyHtml: message.bodyHtml },
    )
  },
)
