import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, getPgPool } from '@/db'
import { nutshellLeads, webLeads, user } from '@/db/schema'
import { serverConfig } from './config'
import {
  createAttachmentCapture,
  timelineReviewer,
  type TimelineCapture,
} from './lead-attachment-capture'
import {
  historicalCooldown,
  historicalJobPrefix,
  pauseHistoricalJobs,
} from './lead-tracking-jobs'
import {
  NutshellHttpError,
  NutshellIdentityError,
  NutshellPagingError,
  nutshellRequest,
  workerRetryAt,
} from './nutshell'

const origin = 'https://app.nutshell.com'
const SCAN_VERSION = 2
const MAX_TIMELINE_PAGES = 20
const PAGE_SIZE = 100
const MAX_EMAILS_PER_RUN = 20
const LEASE_MS = 120_000
const ACTIVE_REFRESH_MS = 15 * 60 * 1000
const CLOSED_REFRESH_MS = 24 * 60 * 60 * 1000
const PARTIAL_DRAIN_MS = 60 * 1000
const CLOSED_SLOWDOWN_MS = 30 * 24 * 60 * 60 * 1000

const leadIdSchema = z.number().int().positive().max(2147483647)
const timelineLeadRef = z.union([
  leadIdSchema,
  z.object({ id: leadIdSchema }).transform((entry) => entry.id),
])
const timelineEmailIdentity = z.object({
  id: leadIdSchema,
  entityType: z.literal('Emails'),
})
const timelineAssociations = z.object({
  leads: z.array(timelineLeadRef).optional().default([]),
})

type EmailCaptureState = NonNullable<
  typeof nutshellLeads.$inferSelect.emailCapture
>

type DiscoveredEmail = {
  emailId: string
  decision: 'confirmed' | 'uncertain'
  reason: string
}

const contactEmail = z
  .object({ value: z.string().trim().toLowerCase().pipe(z.email()) })
  .nullable()
  .catch(null)
const contactSchema = z
  .object({
    id: z.string(),
    emails: z.array(contactEmail).catch([]),
  })
  .nullable()
  .catch(null)

function linkedContactEmails(
  ids: string[],
  contacts: z.infer<typeof contactSchema>[],
) {
  const missing = new Set(ids)
  const contactEmails = new Set<string>()
  let complete = ids.length > 0
  for (const contact of contacts) {
    if (!contact || !missing.delete(contact.id)) continue
    if (!contact.emails.length) complete = false
    for (const email of contact.emails) {
      if (email) contactEmails.add(email.value)
      else complete = false
    }
  }
  return {
    contactEmails,
    contactEmailsComplete: complete && missing.size === 0,
  }
}

async function loadVerifiedLeadContactEmails(
  crmLeadId: number,
  accountId: string,
  credentials: string,
  signal: AbortSignal,
) {
  const response = await fetch(`${origin}/rest/leads/${crmLeadId}-leads`, {
    headers: {
      Authorization: `Basic ${credentials}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.any([AbortSignal.timeout(20_000), signal]),
    cache: 'no-store',
    redirect: 'error',
  })
  if (!response.ok) throw new NutshellHttpError(response)
  const parsed = z
    .object({
      meta: z.object({ instanceId: z.string() }),
      leads: z
        .array(
          z.object({
            id: z.string(),
            links: z
              .object({ contacts: z.array(z.string()) })
              .optional()
              .catch(undefined),
          }),
        )
        .length(1),
      contacts: z.array(contactSchema).catch([]),
    })
    .parse(await response.json())
  if (
    parsed.meta.instanceId !== accountId ||
    parsed.leads[0].id !== `${crmLeadId}-leads`
  )
    throw new NutshellIdentityError('Lead account mismatch')
  return linkedContactEmails(
    parsed.leads[0].links?.contacts ?? [],
    parsed.contacts,
  )
}

function classifyTimelineRow(
  row: unknown,
  { crmLeadId, mode }: EmailCaptureInput,
): DiscoveredEmail | null {
  const entity = z.object({ entityType: z.string().min(1) }).safeParse(row)
  if (!entity.success) {
    if (mode.kind === 'live') return null
    throw new NutshellPagingError('Malformed timeline row')
  }
  if (entity.data.entityType !== 'Emails') return null
  const parsed = timelineEmailIdentity.safeParse(row)
  if (!parsed.success) throw new NutshellPagingError('Malformed timeline email')
  const associations = timelineAssociations.safeParse(row)
  const uniqueLeads = [
    ...new Set(associations.success ? associations.data.leads : []),
  ]
  const directOnly = uniqueLeads.length === 1 && uniqueLeads[0] === crmLeadId
  return {
    emailId: `${parsed.data.id}-emails`,
    decision: directOnly ? 'confirmed' : 'uncertain',
    reason: directOnly
      ? 'Exclusive direct link on verified lead timeline'
      : 'Timeline email missing exclusive direct lead link; retained as uncertain',
  }
}

function mergeTimelinePage(
  seen: Map<string, DiscoveredEmail>,
  rows: unknown[],
  input: EmailCaptureInput,
) {
  for (const row of rows) {
    const classified = classifyTimelineRow(row, input)
    if (classified && seen.get(classified.emailId)?.decision !== 'uncertain')
      seen.set(classified.emailId, classified)
  }
}

async function listTimelineEmails(
  input: EmailCaptureInput,
  scan: NonNullable<EmailCaptureState['scan']>,
  checkpoint: (page: {
    emails: DiscoveredEmail[]
    paginationComplete: boolean
    nextPage: number
  }) => Promise<void>,
) {
  const { crmLeadId, credentials, signal } = input
  const startPage = scan.nextPage
  const seen = new Map(scan.pending.map((entry) => [entry.emailId, entry]))
  const startedAt = Date.now()
  for (let page = startPage; page < startPage + MAX_TIMELINE_PAGES; page++) {
    signal.throwIfAborted()
    const response = await nutshellRequest(
      'findTimeline',
      {
        query: { entityType: 'Leads', id: crmLeadId },
        orderBy: 'time',
        orderDirection: 'ASC',
        limit: PAGE_SIZE,
        page,
        stubResponses: false,
      },
      credentials,
      signal,
    ).catch((error: unknown) => {
      if (error instanceof NutshellHttpError && error.retryAt) throw error
      throw new NutshellPagingError('Timeline lookup unavailable', {
        cause: error,
      })
    })
    if (response?.error || !Array.isArray(response?.result))
      throw new NutshellPagingError('Timeline lookup unavailable')
    mergeTimelinePage(seen, response.result, input)
    const progress = {
      emails: [...seen.values()],
      paginationComplete: response.result.length < PAGE_SIZE,
      nextPage: page + 1,
    }
    await checkpoint(progress)
    if (progress.paginationComplete || Date.now() - startedAt >= 10_000)
      return progress
  }
  return {
    emails: [...seen.values()],
    paginationComplete: false,
    nextPage: startPage + MAX_TIMELINE_PAGES,
  }
}

async function selectEmailBatch(
  crmLeadId: number,
  scan: NonNullable<EmailCaptureState['scan']>,
) {
  if (!scan.paginationComplete) return { batch: [], remaining: scan.pending }
  const discovered = scan.pending
  const pool = await getPgPool()
  const existing = await pool.query<{ emailId: string }>(
    `WITH latest AS (
     SELECT DISTINCT ON (email_id) email_id, item, state, ended_at
     FROM email_manifest_observations WHERE lead_id = $1
     ORDER BY email_id, started_at DESC, run_id DESC
     ) SELECT email_id AS "emailId" FROM latest
     WHERE ended_at IS NOT NULL AND state = 'completed'
       AND item->>'contentState' = 'captured'
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(item->'files') file
         WHERE file->>'state' <> 'captured'
       )`,
    [crmLeadId],
  )
  const capturedIds = new Set(existing.rows.map((row) => row.emailId))
  const uncapturedConfirmed = discovered.filter(
    (entry) =>
      entry.decision === 'confirmed' && !capturedIds.has(entry.emailId),
  )
  const uncertain = discovered.filter((entry) => entry.decision === 'uncertain')
  const pending = [...uncertain, ...uncapturedConfirmed]
  return {
    batch: pending.slice(0, MAX_EMAILS_PER_RUN),
    remaining: pending.slice(MAX_EMAILS_PER_RUN),
  }
}

function buildLeaseClaim(
  previous: EmailCaptureState | null,
  now: Date,
): EmailCaptureState {
  const claim: EmailCaptureState = {
    ...previous,
    state: 'running',
    attempts: (previous?.attempts ?? 0) + 1,
    nextAttemptAt: new Date(now.getTime() + LEASE_MS).toISOString(),
  }
  if (previous?.paginationComplete && previous.lastSyncedAt)
    claim.initialScanComplete = true
  return claim
}

type CaptureLead = {
  channel: 'call' | 'web'
  historical: boolean
  nutshellLeadId: number
  closedAt: Date | null
  emailCapture: EmailCaptureState | null
  emailCaptureRequestId: string | null
}

const dueCaptureCandidates = `
    WITH enrolled AS (
      SELECT t.channel, t.lead_id,
        coalesce(l.closed_at,
        CASE WHEN pg_input_is_valid(s.snapshot->>'closedAt', 'timestamp with time zone')
          THEN (s.snapshot->>'closedAt')::timestamptz END) AS closed_at,
        coalesce(l.email_capture, w.email_capture) AS checkpoint,
        coalesce(l.email_capture_request_id, w.email_capture_request_id) AS request_id
      FROM tracking_candidates t
      LEFT JOIN nutshell_leads l ON t.channel = 'call' AND l.nutshell_lead_id = t.lead_id
      LEFT JOIN web_leads w ON t.channel = 'web' AND w.lead_id = t.lead_id
      LEFT JOIN lead_tracking_state s ON s.lead_id = w.lead_id
      WHERE $1::integer IS NULL OR t.lead_id = $1
    ), candidates AS (
      SELECT *, request_id IS NULL AND checkpoint->>'initialScanComplete' IS DISTINCT FROM 'true'
        AND (checkpoint->>'lastSyncedAt' IS NULL OR checkpoint->>'paginationComplete' IS DISTINCT FROM 'true')
        AND lead_id IN (SELECT lead_id FROM lead_tracking_inbox WHERE starts_with(key, $4)) AS historical
      FROM enrolled
    ), due AS (
      SELECT * FROM candidates
      WHERE NOT (historical AND ${historicalCooldown})
        AND ($1 IS NOT NULL OR checkpoint IS NULL
        OR (checkpoint->>'nextAttemptAt')::timestamptz <= $2::timestamptz
        OR (checkpoint->>'state' = 'idle' AND request_id IS NOT NULL))
      ORDER BY request_id IS NULL, historical,
        checkpoint->>'nextAttemptAt' NULLS FIRST, lead_id LIMIT $3
    )`

function captureTarget(lead: CaptureLead) {
  return lead.channel === 'web'
    ? { table: webLeads, match: eq(webLeads.leadId, lead.nutshellLeadId) }
    : {
        table: nutshellLeads,
        match: eq(nutshellLeads.nutshellLeadId, lead.nutshellLeadId),
      }
}

async function readDueLead(
  leadId: number | undefined,
  now: Date,
  historicalPaused: boolean,
) {
  const pool = await getPgPool()
  const {
    rows: [lead],
  } = await pool.query<CaptureLead>(
    `${dueCaptureCandidates}
     SELECT channel, historical, lead_id AS "nutshellLeadId", closed_at AS "closedAt",
            checkpoint AS "emailCapture", request_id AS "emailCaptureRequestId" FROM due
     WHERE NOT ($5::boolean AND historical)`,
    [leadId, now, 1, historicalJobPrefix, historicalPaused],
  )
  return lead
}

async function claimDueLead(lead: CaptureLead, now: Date) {
  const db = await getDb()
  const previous = lead.emailCapture
  if (
    previous &&
    Date.parse(previous.nextAttemptAt) > now.getTime() &&
    (previous.state !== 'idle' || lead.emailCaptureRequestId === null)
  ) {
    return {
      status:
        previous.state === 'running' ? ('busy' as const) : ('idle' as const),
    }
  }
  const claim = buildLeaseClaim(previous, now)
  const { table, match } = captureTarget(lead)
  const expectedMatch = previous
    ? eq(table.emailCapture, previous)
    : isNull(table.emailCapture)
  const claimed = await db
    .update(table)
    .set({ emailCapture: claim })
    .where(
      and(
        match,
        expectedMatch,
        lead.historical ? isNull(table.emailCaptureRequestId) : undefined,
      ),
    )
  if (claimed.rowCount !== 1) return { status: 'busy' as const }
  return { status: 'claimed' as const, previous, claim }
}

function nextSchedule(options: {
  closedAt: Date | null
  attempts: number
  hasMore: boolean
  paginationComplete: boolean
  failed: boolean
  nowMs: number
}): { state: 'idle' | 'partial'; nextAttemptAt: string } {
  if (options.failed) {
    const backoffSeconds = Math.min(
      3600,
      60 * 2 ** Math.min(options.attempts - 1, 6),
    )
    return {
      state: 'partial',
      nextAttemptAt: new Date(
        options.nowMs + backoffSeconds * 1000,
      ).toISOString(),
    }
  }
  if (options.hasMore || !options.paginationComplete) {
    return {
      state: 'partial',
      nextAttemptAt: new Date(options.nowMs + PARTIAL_DRAIN_MS).toISOString(),
    }
  }
  const closedOld =
    options.closedAt !== null &&
    options.nowMs - options.closedAt.getTime() > CLOSED_SLOWDOWN_MS
  return {
    state: 'idle',
    nextAttemptAt: new Date(
      options.nowMs + (closedOld ? CLOSED_REFRESH_MS : ACTIVE_REFRESH_MS),
    ).toISOString(),
  }
}

function optionalFields(fields: {
  lastSyncedAt?: string
  lastError?: string
  knownEmailCount?: number
  runId?: string
}) {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  )
}

function buildOutcomeState(options: {
  claim: EmailCaptureState
  previous: EmailCaptureState | null
  closedAt: Date | null
  hasMore: boolean
  paginationComplete: boolean
  knownEmailCount: number | undefined
  runId: string | undefined
  failed: boolean
  lastError: string | undefined
  nowMs: number
  scan: EmailCaptureState['scan']
}): EmailCaptureState {
  const next = nextSchedule({
    closedAt: options.closedAt,
    attempts: options.claim.attempts,
    hasMore: options.hasMore,
    paginationComplete: options.paginationComplete,
    failed: options.failed,
    nowMs: options.nowMs,
  })
  const lastSyncedAt = options.failed
    ? options.previous?.lastSyncedAt
    : new Date(options.nowMs).toISOString()
  return {
    state: next.state,
    attempts: options.failed ? options.claim.attempts : 0,
    nextAttemptAt: next.nextAttemptAt,
    paginationComplete: options.paginationComplete,
    initialScanComplete:
      options.claim.initialScanComplete ||
      options.paginationComplete ||
      undefined,
    scan: options.scan,
    ...optionalFields({
      lastSyncedAt,
      lastError: options.failed ? options.lastError : undefined,
      knownEmailCount: options.knownEmailCount,
      runId: options.runId ?? options.previous?.runId,
    }),
  }
}

async function saveEmailCaptureOutcome(
  options: Omit<Parameters<typeof buildOutcomeState>[0], 'nowMs'> & {
    lead: CaptureLead
  },
) {
  const db = await getDb()
  const updatedState = buildOutcomeState({ ...options, nowMs: Date.now() })
  const { table, match } = captureTarget(options.lead)
  await db
    .update(table)
    .set({
      emailCapture: updatedState,
      emailCaptureRequestId:
        options.failed || !options.paginationComplete
          ? table.emailCaptureRequestId
          : sql`nullif(${table.emailCaptureRequestId}, ${options.claim.scan?.requestId ?? null})`,
    })
    .where(and(match, eq(table.emailCapture, options.claim)))
}

async function checkpointEmailScan(
  lead: CaptureLead,
  claim: EmailCaptureState,
  scan: NonNullable<EmailCaptureState['scan']>,
  count: number,
) {
  const db = await getDb()
  const nextClaim: EmailCaptureState = {
    ...claim,
    scan: structuredClone(scan),
    knownEmailCount: count,
  }
  const { table, match } = captureTarget(lead)
  const saved = await db
    .update(table)
    .set({ emailCapture: nextClaim })
    .where(and(match, eq(table.emailCapture, claim)))
  if (saved.rowCount !== 1) throw new Error('Email capture lease changed')
  Object.assign(claim, nextClaim)
}

type EmailCaptureInput = {
  crmLeadId: number
  mode: TimelineCapture
  accountId: string
  encryptionKey: Buffer
  credentials: string
  signal: AbortSignal
}

async function executeEmailSync(
  options: EmailCaptureInput & {
    requestId: string | null
    previousCount: number
    previousScan: EmailCaptureState['scan']
    checkpoint: (
      scan: NonNullable<EmailCaptureState['scan']>,
      count: number,
    ) => Promise<void>
  },
) {
  const contactEmails = await loadVerifiedLeadContactEmails(
    options.crmLeadId,
    options.accountId,
    options.credentials,
    options.signal,
  )
  const scan = options.previousScan ?? {
    version: SCAN_VERSION,
    requestId: options.requestId,
    nextPage: 1,
    pending: [],
    paginationComplete: false,
    hasGaps: false,
  }
  let knownEmailCount = options.previousCount
  if (!scan.paginationComplete) {
    const timeline = await listTimelineEmails(options, scan, async (page) => {
      await options.checkpoint(
        {
          ...scan,
          nextPage: page.nextPage,
          pending: page.emails,
          paginationComplete: page.paginationComplete,
        },
        page.emails.length,
      )
    })
    knownEmailCount = timeline.emails.length
    scan.nextPage = timeline.nextPage
    scan.paginationComplete = timeline.paginationComplete
    scan.pending = timeline.emails
  }
  const { batch, remaining } = await selectEmailBatch(options.crmLeadId, scan)
  const captured = batch.length
    ? await captureEmailBatch(options, batch, contactEmails)
    : { capturedEmails: 0, runId: undefined, hasGaps: false }
  options.signal.throwIfAborted()
  scan.pending = remaining
  scan.hasGaps ||= captured.hasGaps
  const finished = scan.paginationComplete && scan.pending.length === 0
  return {
    knownEmailCount,
    paginationComplete: finished,
    hasMore: !finished || scan.hasGaps,
    scan: finished ? undefined : scan,
    ...captured,
  }
}

async function captureEmailBatch(
  options: EmailCaptureInput,
  batch: DiscoveredEmail[],
  contactEmails: ReturnType<typeof linkedContactEmails>,
) {
  const db = await getDb()
  const users = await db.select({ email: user.email }).from(user)
  const capture = createAttachmentCapture({
    mode: options.mode,
    participants: {
      ...contactEmails,
      repEmails: new Set(users.map((u) => u.email.trim().toLowerCase())),
    },
    pool: await getPgPool(),
    accountId: options.accountId,
    encryptionKey: options.encryptionKey,
    credentials: options.credentials,
    allowedLeadIds: [options.crmLeadId],
    waitForLock: false,
    signal: options.signal,
  })
  const reviewedAt = new Date().toISOString()
  const run = await capture.capture({
    leadId: options.crmLeadId,
    emails: batch.map((entry) => ({
      emailId: entry.emailId,
      decision: entry.decision,
      reviewer: timelineReviewer,
      reason: entry.reason,
      reviewedAt,
    })),
  })
  options.signal.throwIfAborted()
  const pool = await getPgPool()
  const captured = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM lead_capture_runs,
     LATERAL jsonb_array_elements(manifest) entry
     WHERE id = $1 AND entry->>'contentState' = 'captured'`,
    [run.id],
  )
  return {
    hasGaps: run.state !== 'completed',
    capturedEmails: captured.rows[0].count,
    runId: run.id,
  }
}

function readCaptureConfig() {
  const config = serverConfig.emailCapture
  if (!config?.enabled) return null
  const key = Buffer.from(config.encryptionKey ?? '', 'base64')
  if (!config.accountId || key.length !== 32)
    throw new Error('Email capture configuration unavailable')
  const credentials = Buffer.from(
    `${serverConfig.leadNotifications.integrationEmail}:${serverConfig.nutshell.requireApiKey()}`,
  ).toString('base64')
  return { accountId: config.accountId, encryptionKey: key, credentials }
}

function resumeEmailScan(previous: EmailCaptureState | null) {
  if (previous?.scan?.version !== SCAN_VERSION)
    return { previousCount: 0, previousScan: undefined }
  return {
    previousCount: previous.knownEmailCount ?? 0,
    previousScan: structuredClone(previous.scan),
  }
}

function captureSummary(result: Awaited<ReturnType<typeof executeEmailSync>>) {
  const runMeta = result.runId ? { runId: result.runId } : {}
  if (result.hasMore || !result.paginationComplete)
    return {
      state: 'partial',
      capturedEmails: result.capturedEmails,
      ...runMeta,
    }
  if (result.capturedEmails === 0) return { state: 'idle', capturedEmails: 0 }
  return {
    state: 'completed',
    capturedEmails: result.capturedEmails,
    ...runMeta,
  }
}

export async function processEmailCapture(
  leadId?: number,
  signal = AbortSignal.timeout(45_000),
  batch = { historicalPaused: false },
) {
  signal.throwIfAborted()
  const config = readCaptureConfig()
  if (!config) return { state: 'disabled' }

  const now = new Date()
  const lead = await readDueLead(leadId, now, batch.historicalPaused)
  if (!lead) return { state: batch.historicalPaused ? 'paused' : 'idle' }
  const claimed = await claimDueLead(lead, now)
  if (claimed.status !== 'claimed') return { state: claimed.status }
  const { previous, claim } = claimed

  let result: Awaited<ReturnType<typeof executeEmailSync>> = {
    knownEmailCount: previous?.knownEmailCount ?? 0,
    paginationComplete: false,
    hasMore: true,
    scan: previous?.scan,
    capturedEmails: 0,
    runId: undefined,
    hasGaps: true,
  }
  let failed = false
  let lastError: string | undefined
  let pauseFailure: unknown
  async function pause(retryAt: string) {
    batch.historicalPaused = true
    try {
      await pauseHistoricalJobs(await getPgPool(), retryAt)
    } catch (error) {
      pauseFailure = error
    }
  }
  try {
    result = await executeEmailSync({
      crmLeadId: lead.nutshellLeadId,
      mode: lead.historical
        ? { kind: 'historical' }
        : { kind: 'live', onThrottle: pause },
      requestId: lead.emailCaptureRequestId,
      ...resumeEmailScan(previous),
      checkpoint: (scan, count) =>
        checkpointEmailScan(lead, claim, scan, count),
      signal,
      ...config,
    })
  } catch (error) {
    failed = true
    result.scan = claim.scan
    result.knownEmailCount = claim.knownEmailCount ?? result.knownEmailCount
    lastError = 'Email capture failed; inspect capture-run evidence'
    const retryAt = workerRetryAt(error, lead.historical)
    if (retryAt) await pause(retryAt)
    throw error
  } finally {
    await saveEmailCaptureOutcome({
      lead,
      claim,
      previous,
      closedAt: lead.closedAt,
      ...result,
      failed,
      lastError,
    })
  }

  if (pauseFailure) throw pauseFailure
  return captureSummary(result)
}

export async function processEmailCaptureBatch() {
  if (!serverConfig.emailCapture.enabled) return { state: 'disabled' }
  const signal = AbortSignal.timeout(270_000)
  const batchSize = 1000
  const pool = await getPgPool()
  const { rows: due } = await pool.query<{
    lead_id: number
  }>(`${dueCaptureCandidates} SELECT lead_id FROM due`, [
    null,
    new Date(),
    batchSize + 1,
    historicalJobPrefix,
  ])
  if (!due.length) return { state: 'idle' }
  let processed = 0
  let failed = 0
  let partial = 0
  const batch = { historicalPaused: false }
  for (const { lead_id: id } of due.slice(0, batchSize)) {
    if (signal.aborted) break
    try {
      const result = await processEmailCapture(
        id,
        AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
        batch,
      )
      if (result.state === 'paused') continue
      if (['partial', 'busy'].includes(result.state)) partial++
    } catch {
      failed++
    }
    processed++
  }
  const completed = processed - failed - partial
  return {
    state: completed === due.length ? 'completed' : 'partial',
    processed,
    failed,
    partial,
  }
}
