import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { and, asc, eq, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { communicationKind, type Participants } from './email-classification'
import { emailPricingSignals } from './email-pricing-signals'
import {
  NutshellHttpError,
  NutshellIdentityError,
  workerRetryAt,
} from './nutshell'
import { trackingCandidates } from '@/db/schema'
import {
  leadRecords,
  leadCaptureRuns,
  leadDocuments,
  leadDocumentAttachments,
  leadNoteVersions,
  leadEmailVersions,
  type AttachmentCaptureState,
} from '@/db/attachment-schema'

const origin = 'https://app.nutshell.com'
const maxBytes = 10 * 1024 * 1024
const leadIdSchema = z.number().int().positive().max(2147483647)
const normalizedTimestamp = z
  .string()
  .transform((value) => value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
  .pipe(z.string().datetime({ offset: true }))
const reviewedSource = z.object({
  decision: z.enum(['confirmed', 'uncertain', 'rejected']),
  reviewer: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(1000),
  reviewedAt: z
    .string()
    .refine(
      (value) => normalizedTimestamp.safeParse(value).success,
      'Invalid ISO datetime',
    ),
})
const scopeSchema = z
  .object({
    leadId: leadIdSchema,
    emails: z
      .array(
        reviewedSource
          .extend({ emailId: z.string().regex(/^[1-9]\d*-emails$/) })
          .strict(),
      )
      .max(100)
      .default([]),
    notes: z
      .array(
        reviewedSource
          .extend({
            noteId: leadIdSchema,
            expectedTextHash: z
              .string()
              .regex(/^[0-9a-f]{64}$/)
              .optional(),
            contentKind: z
              .enum(['unknown', 'note', 'summary', 'contains_transcript'])
              .default('unknown'),
          })
          .strict(),
      )
      .max(100)
      .default([]),
  })
  .strict()
  .refine((s) => s.emails.length + s.notes.length > 0)
  .refine(
    (s) => new Set(s.emails.map((e) => e.emailId)).size === s.emails.length,
  )
  .refine((s) => new Set(s.notes.map((n) => n.noteId)).size === s.notes.length)
const rpcTime = normalizedTimestamp
  .transform((value) => new Date(value))
  .nullable()
  .default(null)
const noteContentSchema = z.object({
  note: z.string().max(2_000_000).nullable(),
  noteMarkup: z.string().max(2_000_000).nullable(),
  noteHtml: z.string().max(2_000_000).nullable(),
})
const noteSchema = z
  .object({
    id: leadIdSchema,
    entityType: z.literal('Notes'),
    rev: z.string().max(200).nullable().default(null),
    note: z.string().max(2_000_000).nullable().default(null),
    noteMarkup: z.string().max(2_000_000).nullable().default(null),
    noteHtml: z.string().max(2_000_000).nullable().default(null),
    createdTime: rpcTime,
    modifiedTime: rpcTime,
    date: rpcTime,
    user: z.object({ id: leadIdSchema }).nullish(),
    originId: leadIdSchema.nullable().default(null),
    lead: z.object({ id: leadIdSchema }).nullish(),
  })
  .refine((n) =>
    [n.note, n.noteMarkup, n.noteHtml].some(
      (value) => typeof value === 'string',
    ),
  )
const sourceTime = z.number().int().nonnegative().max(253402300799).nullish()
const fileSchema = z.object({
  id: z.string().regex(/^[1-9]\d*-files$/),
  filename: z.string().max(1000),
  mimetype: z.string().max(200),
  href: z.string().max(2000),
  rev: z.string().max(200).nullish(),
  createdTime: sourceTime,
  modifiedTime: sourceTime,
  deletedTime: sourceTime,
  isAvailable: z.boolean(),
  links: z.object({ parent: z.object({ id: z.string() }) }),
})
const emailContentSchema = z.object({
  subject: z.string().nullable().default(null),
  body: z.string().nullable().default(null),
  bodyHtml: z.string().nullable().default(null),
  from: z.array(z.string()).nullable().default(null),
  to: z.array(z.string()).nullable().default(null),
  cc: z.array(z.string()).nullable().default(null),
  bcc: z.array(z.string()).nullable().default(null),
  failedToSend: z.boolean().nullable().default(null),
  isAutomatedReply: z.boolean().nullable().default(null),
  isEmailAutomation: z.boolean().nullable().default(null),
  replyProvenance: z
    .object({
      state: z.literal('not_exposed'),
      source: z.literal('nutshell-rest-email'),
    })
    .optional(),
})
const emailSchema = z.object({
  id: z.string().regex(/^[1-9]\d*-emails$/),
  rev: z.string().nullable().default(null),
  subject: emailContentSchema.shape.subject,
  body: emailContentSchema.shape.body,
  bodyHtml: emailContentSchema.shape.bodyHtml,
  failedToSend: emailContentSchema.shape.failedToSend,
  isAutomatedReply: emailContentSchema.shape.isAutomatedReply,
  isEmailAutomation: emailContentSchema.shape.isEmailAutomation,
  createdTime: sourceTime,
  modifiedTime: sourceTime,
  sentTime: sourceTime,
  deletedTime: sourceTime,
  links: z
    .object({
      from: emailContentSchema.shape.from,
      to: emailContentSchema.shape.to,
      cc: emailContentSchema.shape.cc,
      bcc: emailContentSchema.shape.bcc,
      files: z.unknown().optional(),
    })
    .prefault({}),
})
const detailSchema = z.object({
  meta: z.object({ instanceId: z.string() }),
  emails: z.array(emailSchema).length(1),
  files: z.unknown().optional(),
})
type File = z.infer<typeof fileSchema>
type ManifestEntry = {
  emailId?: string
  emailVersionId?: string
  contentState?: string
  ignoredFileCount?: number
  noteId?: number
  noteVersionId?: string
  versionHash?: string
  state: string
  failure?: string
  files?: Array<
    ReturnType<typeof fileMetadata> & {
      observedAt: string
      state: string
      attachmentId?: string
      versionHash?: string
    }
  >
}
class CaptureFailure extends Error {
  constructor(readonly code: AttachmentCaptureState) {
    super(code)
  }
}

export type TimelineCapture =
  | { kind: 'historical' }
  | { kind: 'live'; onThrottle: (retryAt: string) => Promise<void> }

type CaptureMode = TimelineCapture | { kind: 'manual' }

async function handleWorkerPause(error: unknown, mode: CaptureMode) {
  if (mode.kind === 'manual') return
  const retryAt = workerRetryAt(error, mode.kind === 'historical')
  if (!retryAt) return
  if (mode.kind === 'historical') throw error
  await mode.onThrottle(retryAt)
}

function captureFailureCode(error: unknown) {
  if (error instanceof CaptureFailure) return error.code
  if (error instanceof NutshellIdentityError) return 'quarantined'
  if (error instanceof NutshellHttpError) return 'inaccessible'
}

function hasCaptureGap(entry: ManifestEntry) {
  return (
    !['completed', 'captured', 'rejected'].includes(entry.state) ||
    entry.contentState === 'missing' ||
    entry.files?.some((file) => file.state !== 'captured')
  )
}

function findRequestedNote(rows: unknown[], noteId: number, crmLeadId: number) {
  const matches = rows.filter(
    (row) => z.object({ id: leadIdSchema }).safeParse(row).data?.id === noteId,
  )
  if (!matches.length) return null
  if (matches.length !== 1) throw new CaptureFailure('quarantined')
  const note = noteSchema.parse(matches[0])
  if (note.lead && note.lead.id !== crmLeadId)
    throw new CaptureFailure('quarantined')
  return note
}
const hash = (value: Buffer | string) =>
  createHash('sha256').update(value).digest('hex')
const date = (value: number | null | undefined) =>
  value == null ? null : new Date(value * 1000)

function fileMetadata(emailId: string, file: File) {
  return {
    emailId,
    fileId: file.id,
    filename: file.filename,
    mediaType: file.mimetype,
    sourceRevision: file.rev ?? null,
    sourceCreatedAt: date(file.createdTime),
    sourceModifiedAt: date(file.modifiedTime),
    sourceDeletedAt: date(file.deletedTime),
  }
}

async function requestBytes(
  url: string,
  credentials: string,
  limit: number,
  body?: string,
  signal = AbortSignal.timeout(20000),
) {
  signal.throwIfAborted()
  const response = await fetch(url, {
    ...(body ? { method: 'POST', body } : {}),
    headers: {
      Authorization: `Basic ${credentials}`,
      'Accept-Encoding': 'identity',
      'Content-Type': 'application/json',
    },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.any([AbortSignal.timeout(20000), signal]),
  })
  if (response.status !== 200 || response.redirected || !response.body) {
    await response.body?.cancel()
    if (response.status === 206) throw new CaptureFailure('truncated')
    throw new NutshellHttpError(response)
  }
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > limit)) {
    await response.body.cancel()
    throw new CaptureFailure('quarantined')
  }
  return {
    bytes: await readBoundedBody(response.body, length, limit),
    mediaType: response.headers
      .get('content-type')
      ?.split(';')[0]
      .trim()
      .toLowerCase(),
  }
}

async function readBoundedBody(
  body: ReadableStream<Uint8Array>,
  length: string | null,
  limit: number,
) {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) throw new CaptureFailure('quarantined')
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error instanceof CaptureFailure
      ? error
      : new CaptureFailure('truncated')
  } finally {
    reader.releaseLock()
  }
  if (length && size !== Number(length)) throw new CaptureFailure('truncated')
  return Buffer.concat(chunks)
}

async function downloadFile(
  emailId: string,
  file: File,
  credentials: string,
  mode: CaptureMode,
  signal?: AbortSignal,
): Promise<{ state: AttachmentCaptureState; bytes?: Buffer }> {
  if (file.deletedTime != null || !file.isAvailable)
    return { state: 'unavailable' }
  if (file.mimetype !== 'application/pdf') return { state: 'unsupported' }
  const expectedUrl = `${origin}/rest/emails/${emailId}/files/${file.id}`
  try {
    if (file.href !== expectedUrl)
      throw new NutshellIdentityError('Attachment URL mismatch')
    const download = await requestBytes(
      expectedUrl,
      credentials,
      maxBytes,
      undefined,
      signal,
    )
    if (
      download.mediaType !== 'application/pdf' ||
      download.bytes.subarray(0, 5).toString() !== '%PDF-'
    )
      throw new CaptureFailure('quarantined')
    return { state: 'captured', bytes: download.bytes }
  } catch (error) {
    await handleWorkerPause(error, mode)
    return {
      state: captureFailureCode(error) ?? 'inaccessible',
    }
  }
}

async function acquireCaptureLock(client: PoolClient, wait = true) {
  if (wait) await client.query('SELECT pg_advisory_lock(181818, 16001)')
  else {
    const result = await client.query(
      'SELECT pg_try_advisory_lock(181818, 16001) AS locked',
    )
    if (!result.rows[0].locked) throw new Error('Capture busy')
  }
}

export const timelineReviewer = 'system:verified-lead-timeline'
const automaticReviewers = [timelineReviewer, 'system:platform-lead-timeline']

function parseCaptureScope(input: unknown, automaticTimeline = false) {
  const scope = scopeSchema.parse(input)
  if (automaticTimeline) {
    if (
      scope.notes.length ||
      scope.emails.some((source) => source.reviewer !== timelineReviewer)
    )
      throw new Error('Invalid automatic timeline scope')
  } else if (
    [...scope.emails, ...scope.notes].some((source) =>
      automaticReviewers.includes(source.reviewer),
    )
  ) {
    throw new Error('Reserved automatic timeline reviewer')
  }
  return scope
}

async function retainReviewedRejections(
  client: PoolClient,
  recordId: string,
  emails: z.infer<typeof scopeSchema>['emails'],
) {
  const automatic = emails.filter(
    (source) => source.reviewer === timelineReviewer,
  )
  if (!automatic.length) return
  const result = await client.query<{ email_id: string }>(
    `WITH reviews AS (
       SELECT DISTINCT ON (source->>'emailId') source->>'emailId' AS email_id,
              source->>'decision' = 'rejected' OR item->>'state' = 'rejected' AS rejected
       FROM lead_capture_runs r CROSS JOIN LATERAL jsonb_array_elements(r.scope) source
       LEFT JOIN LATERAL jsonb_array_elements(r.manifest) item ON item->>'emailId' = source->>'emailId'
       WHERE r.lead_id = $1 AND source ? 'emailId' AND source->>'reviewer' <> ALL($2::text[])
         AND (source->>'decision' = 'rejected' OR item->>'state' = 'rejected'
              OR (source->>'decision' = 'confirmed' AND r.ended_at IS NOT NULL AND EXISTS (
                SELECT FROM lead_email_versions v WHERE v.lead_id = r.lead_id
                  AND v.email_id = source->>'emailId' AND v.id::text = item->>'emailVersionId'
              )))
       ORDER BY source->>'emailId', r.started_at DESC, r.id DESC
     ) SELECT email_id FROM reviews WHERE rejected`,
    [recordId, automaticReviewers],
  )
  const rejected = new Set(result.rows.map((row) => row.email_id))
  for (const source of automatic) {
    if (!rejected.has(source.emailId)) continue
    source.decision = 'rejected'
    source.reason = 'Existing reviewer rejection retained'
  }
}

export function createAttachmentCapture(options: {
  mode?: CaptureMode
  participants?: Participants
  pool: Pool
  accountId: string
  credentials: string
  encryptionKey: Buffer
  allowedLeadIds: number[]
  waitForLock?: boolean
  signal?: AbortSignal
}) {
  const { pool, accountId, credentials, mode = { kind: 'manual' } } = options
  const key = Buffer.from(options.encryptionKey)
  if (key.length !== 32 || !accountId || !credentials)
    throw new Error('Invalid capture configuration')
  const allowed = new Set(
    options.allowedLeadIds.map((id) => leadIdSchema.parse(id)),
  )
  const db = drizzle(pool)
  async function authorize(id: number, callOnly = false) {
    if (!allowed.has(leadIdSchema.parse(id)))
      throw new Error('Lead access denied')
    const [trackingCandidate] = await db
      .select({ channel: trackingCandidates.channel })
      .from(trackingCandidates)
      .where(eq(trackingCandidates.leadId, id))
    if (!trackingCandidate)
      throw new Error('Not eligible for Tracked Lead capture')
    if (callOnly && trackingCandidate.channel !== 'call')
      throw new Error('Note capture requires a Platform-created Lead')
  }
  async function lead(id: number, callOnly = false) {
    await authorize(id, callOnly)
    const [record] = await db
      .select()
      .from(leadRecords)
      .where(
        and(
          eq(leadRecords.nutshellLeadId, id),
          eq(leadRecords.accountId, accountId),
        ),
      )
    return record
  }
  function encrypt(bytes: Buffer, aad: string) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(Buffer.from(aad))
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()])
    return [
      'v1',
      nonce.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      ciphertext.toString('base64'),
    ].join('.')
  }
  async function storeFile(
    database: NodePgDatabase,
    recordId: string,
    runId: string,
    emailId: string,
    file: File,
  ) {
    const { state, bytes } = await downloadFile(
      emailId,
      file,
      credentials,
      mode,
      options.signal,
    )
    const sha256 = bytes ? hash(bytes) : null
    const metadata = fileMetadata(emailId, file)
    const versionHash = hash(JSON.stringify({ ...metadata, sha256, state }))
    return database.transaction(async (tx) => {
      let documentId: string | null = null
      if (bytes && sha256) {
        await tx
          .insert(leadDocuments)
          .values({
            leadId: recordId,
            sha256,
            byteLength: bytes.length,
            encryptedBytes: encrypt(bytes, `${recordId}:${sha256}`),
          })
          .onConflictDoNothing()
        const [document] = await tx
          .select({ id: leadDocuments.id })
          .from(leadDocuments)
          .where(
            and(
              eq(leadDocuments.leadId, recordId),
              eq(leadDocuments.sha256, sha256),
            ),
          )
        documentId = document.id
      }
      await tx
        .insert(leadDocumentAttachments)
        .values({
          ...metadata,
          leadId: recordId,
          captureRunId: runId,
          documentId,
          versionHash,
          state,
        })
        .onConflictDoNothing()
      const [attachment] = await tx
        .select({ id: leadDocumentAttachments.id })
        .from(leadDocumentAttachments)
        .where(
          and(
            eq(leadDocumentAttachments.leadId, recordId),
            eq(leadDocumentAttachments.emailId, emailId),
            eq(leadDocumentAttachments.fileId, file.id),
            eq(leadDocumentAttachments.versionHash, versionHash),
          ),
        )
      return { state, attachmentId: attachment.id, versionHash }
    })
  }
  async function readEmail(emailId: string) {
    const { bytes } = await requestBytes(
      `${origin}/rest/emails/${emailId}`,
      credentials,
      maxBytes,
      undefined,
      options.signal,
    )
    const detail = detailSchema.parse(JSON.parse(bytes.toString('utf8')))
    if (detail.meta.instanceId !== accountId || detail.emails[0].id !== emailId)
      throw new NutshellIdentityError('Email identity mismatch')
    return detail
  }
  function filesForEmail(
    detail: z.infer<typeof detailSchema>,
    emailId: string,
  ) {
    const listed = z.array(z.string()).parse(detail.emails[0].links.files)
    const files = z
      .array(fileSchema)
      .max(500)
      .parse(
        detail.files === undefined && listed.length === 0 ? [] : detail.files,
      )
    const requested = new Set(listed)
    const linked = files.filter((f) => requested.has(f.id))
    if (
      files.some(
        (file) => requested.has(file.id) !== (file.links.parent.id === emailId),
      )
    )
      throw new NutshellIdentityError('Attachment parent mismatch')
    if (
      requested.size !== listed.length ||
      linked.length !== requested.size ||
      new Set(linked.map((f) => f.id)).size !== linked.length
    )
      throw new CaptureFailure('quarantined')
    return {
      linked,
      ignoredFileCount:
        files.length > linked.length ? files.length - linked.length : undefined,
    }
  }
  async function storeEmail(
    database: NodePgDatabase,
    recordId: string,
    runId: string,
    email: z.infer<typeof emailSchema>,
  ) {
    const payload = emailContentSchema.parse({
      ...email,
      ...email.links,
      replyProvenance: {
        state: 'not_exposed',
        source: 'nutshell-rest-email',
      },
    })
    const content = Buffer.from(JSON.stringify(payload))
    const contentHash = hash(content)
    const contentState =
      email.body === null && email.bodyHtml === null ? 'missing' : 'captured'
    const metadata = {
      emailId: email.id,
      sourceRevision: email.rev,
      contentState,
      sourceCreatedAt: date(email.createdTime),
      sourceModifiedAt: date(email.modifiedTime),
      sourceSentAt: date(email.sentTime),
      sourceDeletedAt: date(email.deletedTime),
    }
    const versionHash = hash(JSON.stringify({ ...metadata, contentHash }))
    const kind = communicationKind(email, options.participants)
    await database
      .insert(leadEmailVersions)
      .values({
        ...metadata,
        customerOutreach: kind == null ? null : kind === 'rep',
        communicationKind: kind,
        pricingSignals:
          kind === 'rep' || kind === 'customer'
            ? emailPricingSignals(email.body, email.bodyHtml)
            : null,
        leadId: recordId,
        captureRunId: runId,
        contentHash,
        versionHash,
        encryptedContent: encrypt(content, `${recordId}:email:${versionHash}`),
      })
      .onConflictDoNothing()
    const [version] = await database
      .select({ id: leadEmailVersions.id })
      .from(leadEmailVersions)
      .where(
        and(
          eq(leadEmailVersions.leadId, recordId),
          eq(leadEmailVersions.emailId, email.id),
          eq(leadEmailVersions.versionHash, versionHash),
        ),
      )
    return { emailVersionId: version.id, versionHash, contentState }
  }
  async function listNotes(crmLeadId: number) {
    const identity = await requestBytes(
      `${origin}/rest/leads/${crmLeadId}-leads`,
      credentials,
      2 * 1024 * 1024,
    )
    const account = z
      .object({
        meta: z.object({ instanceId: z.string() }),
        leads: z.array(z.object({ id: z.string() })).length(1),
      })
      .parse(JSON.parse(identity.bytes.toString('utf8')))
    if (
      account.meta.instanceId !== accountId ||
      account.leads[0].id !== `${crmLeadId}-leads`
    )
      throw new CaptureFailure('quarantined')
    const response = await requestBytes(
      `${origin}/api/v1/json`,
      credentials,
      5 * 1024 * 1024,
      JSON.stringify({
        jsonrpc: '2.0',
        id: crypto.randomUUID(),
        method: 'getLead',
        params: { leadId: crmLeadId },
      }),
    )
    const { result } = z
      .object({
        result: z.object({ id: leadIdSchema, notes: z.array(z.unknown()) }),
      })
      .parse(JSON.parse(response.bytes.toString('utf8')))
    if (result.id !== crmLeadId) throw new CaptureFailure('quarantined')
    return result.notes
  }
  async function storeNote(
    database: NodePgDatabase,
    recordId: string,
    runId: string,
    note: z.infer<typeof noteSchema>,
    contentKind: string,
    expectedTextHash?: string,
  ) {
    const sourceChanged =
      !!expectedTextHash &&
      (note.note === null || hash(note.note) !== expectedTextHash)
    const content = Buffer.from(
      JSON.stringify({
        note: note.note,
        noteMarkup: note.noteMarkup,
        noteHtml: note.noteHtml,
      }),
    )
    const contentHash = hash(content)
    const metadata = {
      noteId: note.id,
      sourceRevision: note.rev,
      contentKind: sourceChanged ? 'unknown' : contentKind,
      sourceCreatedAt: note.createdTime,
      sourceModifiedAt: note.modifiedTime,
      sourceLoggedAt: note.date,
      sourceAuthorId: note.user?.id ?? null,
      sourceOriginId: note.originId,
    }
    const versionHash = hash(JSON.stringify({ ...metadata, contentHash }))
    await database
      .insert(leadNoteVersions)
      .values({
        ...metadata,
        leadId: recordId,
        captureRunId: runId,
        contentHash,
        versionHash,
        encryptedContent: encrypt(content, `${recordId}:note:${versionHash}`),
      })
      .onConflictDoNothing()
    const [version] = await database
      .select({ id: leadNoteVersions.id })
      .from(leadNoteVersions)
      .where(
        and(
          eq(leadNoteVersions.leadId, recordId),
          eq(leadNoteVersions.noteId, note.id),
          eq(leadNoteVersions.versionHash, versionHash),
        ),
      )
    return {
      state: sourceChanged ? 'source_changed' : 'captured',
      noteVersionId: version.id,
      versionHash,
    }
  }
  async function capture(input: unknown) {
    const scope = parseCaptureScope(input, mode.kind !== 'manual')
    await authorize(scope.leadId, scope.notes.length > 0)
    const client = await pool.connect()
    const database = drizzle(client)
    let runId: string | undefined
    let locked = false
    try {
      await acquireCaptureLock(client, options.waitForLock)
      locked = true
      const otherAccounts = await database
        .select({ id: leadRecords.id })
        .from(leadRecords)
        .where(ne(leadRecords.accountId, accountId))
        .limit(1)
      if (otherAccounts.length)
        throw new Error('Capture database is bound to a different CRM account')
      await database
        .insert(leadRecords)
        .values({ nutshellLeadId: scope.leadId, accountId })
        .onConflictDoNothing()
      const [record] = await database
        .select()
        .from(leadRecords)
        .where(eq(leadRecords.nutshellLeadId, scope.leadId))
      await retainReviewedRejections(client, record.id, scope.emails)
      const [run] = await database
        .insert(leadCaptureRuns)
        .values({ leadId: record.id, scope: [...scope.emails, ...scope.notes] })
        .returning()
      runId = run.id
      const manifest: ManifestEntry[] = []
      let pagesRetrieved = 0
      const save = () =>
        database
          .update(leadCaptureRuns)
          .set({ manifest: [...manifest], pagesRetrieved })
          .where(eq(leadCaptureRuns.id, run.id))
      async function saveListingFailure(error: unknown) {
        try {
          await save()
        } finally {
          await handleWorkerPause(error, mode)
        }
      }
      async function captureEmail(source: (typeof scope.emails)[number]) {
        const entry: ManifestEntry = {
          emailId: source.emailId,
          state: source.decision === 'confirmed' ? 'listing' : source.decision,
        }
        manifest.push(entry)
        await save()
        if (source.decision !== 'confirmed') return
        const conflicts = await database
          .select({ id: leadDocumentAttachments.id })
          .from(leadDocumentAttachments)
          .where(
            and(
              eq(leadDocumentAttachments.emailId, source.emailId),
              ne(leadDocumentAttachments.leadId, record.id),
            ),
          )
          .limit(1)
        const emailConflicts = await database
          .select({ id: leadEmailVersions.id })
          .from(leadEmailVersions)
          .where(
            and(
              eq(leadEmailVersions.emailId, source.emailId),
              ne(leadEmailVersions.leadId, record.id),
            ),
          )
          .limit(1)
        if (conflicts.length || emailConflicts.length) {
          entry.state = 'association_conflict'
          await save()
          return
        }
        let detail: z.infer<typeof detailSchema>
        try {
          detail = await readEmail(source.emailId)
        } catch (error) {
          entry.state = 'listing_failed'
          entry.failure =
            captureFailureCode(error) ?? 'invalid_or_unavailable_response'
          await saveListingFailure(error)
          return
        }
        pagesRetrieved++
        Object.assign(
          entry,
          await storeEmail(database, record.id, run.id, detail.emails[0]),
        )
        await save()
        let files: File[]
        try {
          const listing = filesForEmail(detail, source.emailId)
          files = listing.linked
          entry.ignoredFileCount = listing.ignoredFileCount
        } catch (error) {
          entry.state = 'attachment_listing_failed'
          await saveListingFailure(error)
          return
        }
        const observedAt = new Date()
        entry.files = files.map((file) => ({
          ...fileMetadata(source.emailId, file),
          observedAt: observedAt.toISOString(),
          state: 'pending',
        }))
        entry.state = 'listed'
        await save()
        for (let i = 0; i < files.length; i++) {
          options.signal?.throwIfAborted()
          const result = await storeFile(
            database,
            record.id,
            run.id,
            source.emailId,
            files[i],
          )
          Object.assign(entry.files[i], result)
          await save()
        }
        entry.state = 'completed'
        await save()
      }
      for (const source of scope.emails) {
        options.signal?.throwIfAborted()
        await captureEmail(source)
      }
      let noteRows: Promise<unknown[]> | undefined
      async function captureNote(source: (typeof scope.notes)[number]) {
        const entry: ManifestEntry = {
          noteId: source.noteId,
          state: source.decision === 'confirmed' ? 'listing' : source.decision,
        }
        manifest.push(entry)
        await save()
        if (source.decision !== 'confirmed') return
        const conflicts = await database
          .select({ id: leadNoteVersions.id })
          .from(leadNoteVersions)
          .where(
            and(
              eq(leadNoteVersions.noteId, source.noteId),
              ne(leadNoteVersions.leadId, record.id),
            ),
          )
          .limit(1)
        if (conflicts.length) {
          entry.state = 'association_conflict'
          await save()
          return
        }
        let note: z.infer<typeof noteSchema>
        try {
          noteRows ??= listNotes(scope.leadId).then((rows) => {
            pagesRetrieved += 2
            return rows
          })
          const found = findRequestedNote(
            await noteRows,
            source.noteId,
            scope.leadId,
          )
          if (!found) {
            entry.state = 'unavailable'
            await save()
            return
          }
          note = found
        } catch {
          entry.state = 'listing_failed'
          await save()
          return
        }
        Object.assign(
          entry,
          await storeNote(
            database,
            record.id,
            run.id,
            note,
            source.contentKind,
            source.expectedTextHash,
          ),
        )
        await save()
      }
      for (const source of scope.notes) await captureNote(source)
      const gaps = manifest.some(hasCaptureGap)
      const state = !gaps ? 'completed' : pagesRetrieved ? 'partial' : 'failed'
      await database
        .update(leadCaptureRuns)
        .set({ state, endedAt: sql`clock_timestamp()` })
        .where(eq(leadCaptureRuns.id, run.id))
      return { id: run.id, state }
    } catch (error) {
      if (runId)
        await database
          .update(leadCaptureRuns)
          .set({ state: 'failed', endedAt: sql`clock_timestamp()` })
          .where(eq(leadCaptureRuns.id, runId))
          .catch(() => {})
      await handleWorkerPause(error, mode)
      throw new Error('Capture failed; inspect the local capture-run log')
    } finally {
      try {
        if (locked)
          await client.query('SELECT pg_advisory_unlock(181818, 16001)')
      } finally {
        client.release()
      }
    }
  }
  async function read(id: number) {
    const record = await lead(id)
    if (!record)
      return {
        lead: null,
        attachments: [],
        documents: [],
        notes: [],
        emails: [],
        runs: [],
      }
    const attachments = await db
      .select()
      .from(leadDocumentAttachments)
      .where(eq(leadDocumentAttachments.leadId, record.id))
      .orderBy(
        asc(leadDocumentAttachments.firstObservedAt),
        asc(leadDocumentAttachments.id),
      )
    const runs = await db
      .select()
      .from(leadCaptureRuns)
      .where(eq(leadCaptureRuns.leadId, record.id))
      .orderBy(asc(leadCaptureRuns.startedAt), asc(leadCaptureRuns.id))
    const documents = await db
      .select({
        id: leadDocuments.id,
        sha256: leadDocuments.sha256,
        byteLength: leadDocuments.byteLength,
        mediaType: leadDocuments.mediaType,
        firstObservedAt: leadDocuments.firstObservedAt,
      })
      .from(leadDocuments)
      .where(eq(leadDocuments.leadId, record.id))
      .orderBy(asc(leadDocuments.firstObservedAt), asc(leadDocuments.id))
    const notes = await db
      .select({
        id: leadNoteVersions.id,
        noteId: leadNoteVersions.noteId,
        captureRunId: leadNoteVersions.captureRunId,
        versionHash: leadNoteVersions.versionHash,
        contentHash: leadNoteVersions.contentHash,
        contentKind: leadNoteVersions.contentKind,
        sourceRevision: leadNoteVersions.sourceRevision,
        sourceAuthorId: leadNoteVersions.sourceAuthorId,
        sourceOriginId: leadNoteVersions.sourceOriginId,
        sourceCreatedAt: leadNoteVersions.sourceCreatedAt,
        sourceModifiedAt: leadNoteVersions.sourceModifiedAt,
        sourceLoggedAt: leadNoteVersions.sourceLoggedAt,
        occurredAt: leadNoteVersions.occurredAt,
        firstObservedAt: leadNoteVersions.firstObservedAt,
      })
      .from(leadNoteVersions)
      .where(eq(leadNoteVersions.leadId, record.id))
      .orderBy(asc(leadNoteVersions.firstObservedAt), asc(leadNoteVersions.id))
    const emails = await db
      .select({
        id: leadEmailVersions.id,
        emailId: leadEmailVersions.emailId,
        captureRunId: leadEmailVersions.captureRunId,
        sourceRevision: leadEmailVersions.sourceRevision,
        contentHash: leadEmailVersions.contentHash,
        versionHash: leadEmailVersions.versionHash,
        contentState: leadEmailVersions.contentState,
        communicationKind: leadEmailVersions.communicationKind,
        pricingSignals: leadEmailVersions.pricingSignals,
        sourceCreatedAt: leadEmailVersions.sourceCreatedAt,
        sourceModifiedAt: leadEmailVersions.sourceModifiedAt,
        sourceSentAt: leadEmailVersions.sourceSentAt,
        sourceDeletedAt: leadEmailVersions.sourceDeletedAt,
        firstObservedAt: leadEmailVersions.firstObservedAt,
      })
      .from(leadEmailVersions)
      .where(eq(leadEmailVersions.leadId, record.id))
      .orderBy(
        asc(leadEmailVersions.firstObservedAt),
        asc(leadEmailVersions.id),
      )
    return {
      lead: { ...record, createdAt: record.createdAt.toISOString() },
      attachments: attachments.map((a) => ({
        ...a,
        firstObservedAt: a.firstObservedAt.toISOString(),
        sourceCreatedAt: a.sourceCreatedAt?.toISOString() ?? null,
        sourceModifiedAt: a.sourceModifiedAt?.toISOString() ?? null,
        sourceDeletedAt: a.sourceDeletedAt?.toISOString() ?? null,
        occurredAt: a.occurredAt?.toISOString() ?? null,
      })),
      documents: documents.map((d) => ({
        ...d,
        firstObservedAt: d.firstObservedAt.toISOString(),
        inspection: 'not_parsed' as const,
      })),
      notes: notes.map((n) => ({
        ...n,
        sourceCreatedAt: n.sourceCreatedAt?.toISOString() ?? null,
        sourceModifiedAt: n.sourceModifiedAt?.toISOString() ?? null,
        sourceLoggedAt: n.sourceLoggedAt?.toISOString() ?? null,
        occurredAt: n.occurredAt?.toISOString() ?? null,
        firstObservedAt: n.firstObservedAt.toISOString(),
      })),
      emails: emails.map((e) => ({
        ...e,
        sourceCreatedAt: e.sourceCreatedAt?.toISOString() ?? null,
        sourceModifiedAt: e.sourceModifiedAt?.toISOString() ?? null,
        sourceSentAt: e.sourceSentAt?.toISOString() ?? null,
        sourceDeletedAt: e.sourceDeletedAt?.toISOString() ?? null,
        firstObservedAt: e.firstObservedAt.toISOString(),
      })),
      runs: runs.map((r) => ({
        ...r,
        startedAt: r.startedAt.toISOString(),
        endedAt: r.endedAt?.toISOString() ?? null,
      })),
    }
  }
  async function original(id: number, documentId: string) {
    const record = await lead(id)
    if (!record) throw new Error('Document unavailable')
    const [document] = await db
      .select()
      .from(leadDocuments)
      .where(
        and(
          eq(leadDocuments.id, z.string().uuid().parse(documentId)),
          eq(leadDocuments.leadId, record.id),
        ),
      )
    if (!document) throw new Error('Document unavailable')
    const bytes = decrypt(
      document.encryptedBytes,
      `${record.id}:${document.sha256}`,
    )
    if (hash(bytes) !== document.sha256 || bytes.length !== document.byteLength)
      throw new Error('Document integrity failure')
    return bytes
  }
  function decrypt(envelope: string, aad: string) {
    const [version, nonce, tag, ciphertext] = envelope.split('.')
    if (version !== 'v1') throw new Error('Unsupported storage envelope')
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(nonce, 'base64'),
    )
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    decipher.setAAD(Buffer.from(aad))
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64')),
      decipher.final(),
    ])
  }
  async function noteOriginal(id: number, noteVersionId: string) {
    const record = await lead(id, true)
    if (!record) throw new Error('Note unavailable')
    const [note] = await db
      .select()
      .from(leadNoteVersions)
      .where(
        and(
          eq(leadNoteVersions.id, z.string().uuid().parse(noteVersionId)),
          eq(leadNoteVersions.leadId, record.id),
        ),
      )
    if (!note) throw new Error('Note unavailable')
    const bytes = decrypt(
      note.encryptedContent,
      `${record.id}:note:${note.versionHash}`,
    )
    if (hash(bytes) !== note.contentHash)
      throw new Error('Note integrity failure')
    return noteContentSchema.parse(JSON.parse(bytes.toString('utf8')))
  }
  async function emailOriginal(id: number, emailVersionId: string) {
    const record = await lead(id)
    if (!record) throw new Error('Email unavailable')
    const [email] = await db
      .select()
      .from(leadEmailVersions)
      .where(
        and(
          eq(leadEmailVersions.id, z.string().uuid().parse(emailVersionId)),
          eq(leadEmailVersions.leadId, record.id),
        ),
      )
    if (!email) throw new Error('Email unavailable')
    const bytes = decrypt(
      email.encryptedContent,
      `${record.id}:email:${email.versionHash}`,
    )
    if (hash(bytes) !== email.contentHash)
      throw new Error('Email integrity failure')
    return emailContentSchema.parse(JSON.parse(bytes.toString('utf8')))
  }
  return {
    capture,
    read,
    original,
    noteOriginal,
    emailOriginal,
  }
}
