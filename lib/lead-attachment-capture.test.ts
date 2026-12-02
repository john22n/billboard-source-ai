import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Pool } from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Public importer/read boundary, synthetic provider responses, real disposable DB.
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
  // A variable path lets the red test commit typecheck before implementation exists.
  const modulePath = './lead-attachment-capture'
  const { createAttachmentCapture } = await import(modulePath)
  return createAttachmentCapture({
    pool,
    accountId: 'synthetic-account',
    credentials: 'synthetic-credentials',
    encryptionKey: Buffer.alloc(32, 7),
    allowedLeadIds,
  })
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
      `-h '' -k ${directory}`,
      '-w',
      'start',
    ],
    { stdio: 'pipe' },
  )
  started = true
  pool = new Pool({ host: directory, user: 'postgres', database: 'postgres' })
  await pool.query(
    readFileSync('drizzle/0016_lead_attachment_capture.sql', 'utf8'),
  )
}, 30000)

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool?.end()
  if (started)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
      stdio: 'pipe',
    })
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
      await capture.original(101, first.attachments[0].documentId),
    ).toEqual(pdf)
    await capture.capture(scope)
    const retry = await capture.read(101)
    expect(retry.attachments).toEqual(first.attachments)
    expect(retry.runs).toHaveLength(2)
    expect(retry.runs[0].scope).toEqual(scope.emails)
    expect(JSON.stringify(retry)).not.toContain('synthetic-credentials')
    expect(JSON.stringify(retry)).not.toContain('href')
  },
)
