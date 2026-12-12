import { and, asc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, getPgPool } from '@/db'
import { nutshellLeads } from '@/db/schema'
import { serverConfig } from './config'
import { createAttachmentCapture } from './lead-attachment-capture'
import { nutshellRequest } from './nutshell'

const origin = 'https://app.nutshell.com'
const MAX_TIMELINE_PAGES = 20
const PAGE_SIZE = 100
const MAX_EMAILS_PER_RUN = 20
const MAX_RECHECKS_PER_RUN = 5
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

async function verifyLeadAccount(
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
  if (!response.ok)
    throw new Error(`Lead identity check failed (HTTP ${response.status})`)
  const parsed = z
    .object({
      meta: z.object({ instanceId: z.string() }),
      leads: z.array(z.object({ id: z.string() })).length(1),
    })
    .parse(await response.json())
  if (
    parsed.meta.instanceId !== accountId ||
    parsed.leads[0].id !== `${crmLeadId}-leads`
  )
    throw new Error('Lead account mismatch')
}

function classifyTimelineRow(
  row: unknown,
  crmLeadId: number,
): DiscoveredEmail | null {
  if (!z.object({ entityType: z.literal('Emails') }).safeParse(row).success)
    return null
  const parsed = timelineEmailIdentity.safeParse(row)
  if (!parsed.success) throw new Error('Malformed timeline email')
  const associations = timelineAssociations.safeParse(row)
  const uniqueLeads = [
    ...new Set(associations.success ? associations.data.leads : []),
  ]
  const directOnly = uniqueLeads.length === 1 && uniqueLeads[0] === crmLeadId
  return {
    emailId: `${parsed.data.id}-emails`,
    decision: directOnly ? 'confirmed' : 'uncertain',
    reason: directOnly
      ? 'Direct lead link on platform-created lead timeline'
      : 'Timeline email missing exclusive direct lead link; retained as uncertain',
  }
}

async function listTimelineEmails(
  crmLeadId: number,
  credentials: string,
  startPage: number,
  signal: AbortSignal,
  checkpoint: (page: {
    emails: DiscoveredEmail[]
    paginationComplete: boolean
    nextPage: number
  }) => Promise<void>,
) {
  const seen = new Map<string, DiscoveredEmail>()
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
    )
    if (response.error || !Array.isArray(response.result))
      throw new Error('Timeline lookup unavailable')
    for (const row of response.result) {
      const classified = classifyTimelineRow(row, crmLeadId)
      if (classified) seen.set(classified.emailId, classified)
    }
    await checkpoint({
      emails: [...seen.values()],
      paginationComplete: response.result.length < PAGE_SIZE,
      nextPage: page + 1,
    })
    if (response.result.length < PAGE_SIZE)
      return {
        emails: [...seen.values()],
        paginationComplete: true,
        nextPage: page + 1,
      }
    if (seen.size >= MAX_EMAILS_PER_RUN || Date.now() - startedAt >= 10_000)
      return {
        emails: [...seen.values()],
        paginationComplete: false,
        nextPage: page + 1,
      }
  }
  return {
    emails: [...seen.values()],
    paginationComplete: false,
    nextPage: startPage + MAX_TIMELINE_PAGES,
  }
}

async function selectPendingEmails(
  crmLeadId: number,
  discovered: DiscoveredEmail[],
  sweepId: string,
) {
  const pool = await getPgPool()
  // Choose the latest attempt before testing completion: an older success
  // cannot turn a subsequent failure into a routine recheck.
  const existing = await pool.query<{
    emailId: string
    sweepId: string | null
  }>(
    `WITH latest AS (
       SELECT DISTINCT ON (entry->>'emailId') entry
       FROM lead_capture_runs runs
       JOIN lead_records leads ON leads.id = runs.lead_id,
       LATERAL jsonb_array_elements(runs.manifest) entry
       WHERE leads.nutshell_lead_id = $1 AND entry->>'emailId' = ANY($2::text[])
       ORDER BY entry->>'emailId', runs.started_at DESC, runs.id DESC
     )
     SELECT entry->>'emailId' AS "emailId", entry->>'sweepId' AS "sweepId"
     FROM latest
     WHERE entry->>'state' = 'completed'
       AND entry->>'contentState' = 'captured'
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(entry->'files') file
         WHERE file->>'state' <> 'captured'
       )`,
    [crmLeadId, discovered.map((entry) => entry.emailId)],
  )
  const completed = new Map(
    existing.rows.map((row) => [row.emailId, row.sweepId]),
  )
  // Only success in THIS sweep suppresses an interrupted retry. Historical
  // completion must not hide later edits, attachment changes or access loss.
  const pending = discovered.filter(
    (entry) =>
      entry.decision === 'uncertain' ||
      completed.get(entry.emailId) !== sweepId,
  )
  const fresh = pending.filter(
    (entry) => entry.decision !== 'confirmed' || !completed.has(entry.emailId),
  )
  const rechecks = pending.filter(
    (entry) => entry.decision === 'confirmed' && completed.has(entry.emailId),
  )
  const selectedRechecks = rechecks.slice(0, MAX_RECHECKS_PER_RUN)
  const selectedFresh = fresh.slice(
    0,
    MAX_EMAILS_PER_RUN - selectedRechecks.length,
  )
  // New/incomplete evidence runs first, before slow re-downloads spend the deadline.
  return {
    batch: [...selectedFresh, ...selectedRechecks],
    remaining: [
      ...fresh.slice(selectedFresh.length),
      ...rechecks.slice(selectedRechecks.length),
    ],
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
    lastAttemptedAt: now.toISOString(),
    nextAttemptAt: new Date(now.getTime() + LEASE_MS).toISOString(),
  }
  if (previous?.lastSyncedAt) claim.lastSyncedAt = previous.lastSyncedAt
  if (previous?.knownEmailCount !== undefined)
    claim.knownEmailCount = previous.knownEmailCount
  if (previous?.runId) claim.runId = previous.runId
  return claim
}

function dueLeadFilter(leadId: number | undefined, now: Date) {
  if (leadId !== undefined)
    return and(
      eq(nutshellLeads.nutshellLeadId, leadId),
      isNotNull(nutshellLeads.platformCreatedAt),
    )
  return and(
    isNotNull(nutshellLeads.platformCreatedAt),
    or(
      isNull(nutshellLeads.emailCapture),
      and(
        sql`${nutshellLeads.emailCapture}->>'state' in ('idle', 'partial', 'running')`,
        or(
          sql`(${nutshellLeads.emailCapture}->>'nextAttemptAt')::timestamptz <= ${now.toISOString()}::timestamptz`,
          and(
            sql`${nutshellLeads.emailCapture}->>'state' = 'idle'`,
            isNotNull(nutshellLeads.emailCaptureRequestId),
          ),
        ),
      ),
    ),
  )
}

async function claimDueLead(leadId: number | undefined, now: Date) {
  const db = await getDb()
  const [lead] = await db
    .select()
    .from(nutshellLeads)
    .where(dueLeadFilter(leadId, now))
    .orderBy(
      asc(
        sql`CASE WHEN ${nutshellLeads.emailCaptureRequestId} IS NOT NULL THEN 0 ELSE 1 END`,
      ),
      asc(sql`coalesce(${nutshellLeads.emailCapture}->>'nextAttemptAt', '')`),
    )
    .limit(1)
  if (!lead) return { status: 'idle' as const }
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
  const expectedMatch = previous
    ? eq(nutshellLeads.emailCapture, previous)
    : isNull(nutshellLeads.emailCapture)
  const [claimed] = await db
    .update(nutshellLeads)
    .set({ emailCapture: claim })
    .where(and(eq(nutshellLeads.id, lead.id), expectedMatch))
    .returning()
  if (!claimed) return { status: 'busy' as const }
  return { status: 'claimed' as const, lead, previous, claim }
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
    lastAttemptedAt: options.claim.lastAttemptedAt,
    nextAttemptAt: next.nextAttemptAt,
    paginationComplete: options.paginationComplete,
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
    rowId: number
    requestId: string | null
  },
) {
  const db = await getDb()
  const updatedState = buildOutcomeState({ ...options, nowMs: Date.now() })
  await db
    .update(nutshellLeads)
    .set({
      emailCapture: updatedState,
      // A newer webhook request must survive completion of this worker's sweep.
      emailCaptureRequestId:
        options.failed || !options.paginationComplete
          ? nutshellLeads.emailCaptureRequestId
          : sql`CASE WHEN ${nutshellLeads.emailCaptureRequestId} = ${options.requestId}
          THEN NULL ELSE ${nutshellLeads.emailCaptureRequestId} END`,
    })
    .where(
      and(
        eq(nutshellLeads.id, options.rowId),
        eq(nutshellLeads.emailCapture, options.claim),
      ),
    )
}

async function checkpointEmailScan(
  rowId: number,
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
  const [saved] = await db
    .update(nutshellLeads)
    .set({ emailCapture: nextClaim })
    .where(
      and(eq(nutshellLeads.id, rowId), eq(nutshellLeads.emailCapture, claim)),
    )
    .returning()
  if (!saved) throw new Error('Email capture lease changed')
  Object.assign(claim, nextClaim)
}

async function executeEmailSync(options: {
  crmLeadId: number
  previousCount: number
  previousScan: EmailCaptureState['scan']
  accountId: string
  encryptionKey: Buffer
  credentials: string
  signal: AbortSignal
  checkpoint: (
    scan: NonNullable<EmailCaptureState['scan']>,
    count: number,
  ) => Promise<void>
}) {
  await verifyLeadAccount(
    options.crmLeadId,
    options.accountId,
    options.credentials,
    options.signal,
  )
  const scan = options.previousScan ?? {
    nextPage: 1,
    pending: [],
    paginationComplete: false,
    hasGaps: false,
  }
  let knownEmailCount = options.previousCount
  if (!scan.sweepId) {
    scan.sweepId = crypto.randomUUID()
    // Legacy pending batches skip discovery and its pre-capture checkpoint.
    if (scan.pending.length) await options.checkpoint(scan, knownEmailCount)
  }
  if (!scan.pending.length) {
    const timeline = await listTimelineEmails(
      options.crmLeadId,
      options.credentials,
      scan.nextPage,
      options.signal,
      async (page) => {
        await options.checkpoint(
          {
            ...scan,
            nextPage: page.nextPage,
            pending: page.emails,
            paginationComplete: page.paginationComplete,
          },
          knownEmailCount + page.emails.length,
        )
      },
    )
    knownEmailCount += timeline.emails.length
    scan.nextPage = timeline.nextPage
    scan.paginationComplete = timeline.paginationComplete
    scan.pending = timeline.emails
  }
  // Interrupted attempts may have stored some originals before the lease ended.
  const { batch, remaining } = await selectPendingEmails(
    options.crmLeadId,
    scan.pending,
    scan.sweepId,
  )
  const captured = await captureEmailBatch(options, batch, scan.sweepId)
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
  options: {
    crmLeadId: number
    accountId: string
    encryptionKey: Buffer
    credentials: string
    signal: AbortSignal
  },
  batch: DiscoveredEmail[],
  sweepId: string,
) {
  if (!batch.length)
    return { capturedEmails: 0, runId: undefined, hasGaps: false }
  const capture = createAttachmentCapture({
    pool: await getPgPool(),
    emailSweepId: sweepId,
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
      reviewer: 'system:platform-lead-timeline',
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
  return {
    previousCount: previous?.scan ? (previous.knownEmailCount ?? 0) : 0,
    previousScan: structuredClone(previous?.scan),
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

/** Captures new timeline emails & PDF attachments for one due platform-created lead. */
export async function processEmailCapture(
  leadId?: number,
  signal = AbortSignal.timeout(45_000),
) {
  signal.throwIfAborted()
  const config = readCaptureConfig()
  if (!config) return { state: 'disabled' }

  const claimed = await claimDueLead(leadId, new Date())
  if (claimed.status !== 'claimed') return { state: claimed.status }
  const { lead, previous, claim } = claimed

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
  try {
    result = await executeEmailSync({
      crmLeadId: lead.nutshellLeadId,
      ...resumeEmailScan(previous),
      checkpoint: (scan, count) =>
        checkpointEmailScan(lead.id, claim, scan, count),
      signal,
      ...config,
    })
  } catch (error) {
    failed = true
    result.scan = claim.scan
    result.knownEmailCount = claim.knownEmailCount ?? result.knownEmailCount
    lastError = 'Email capture failed; inspect capture-run evidence'
    throw error
  } finally {
    await saveEmailCaptureOutcome({
      rowId: lead.id,
      requestId: lead.emailCaptureRequestId,
      claim,
      previous,
      closedAt: lead.closedAt,
      ...result,
      failed,
      lastError,
    })
  }

  return captureSummary(result)
}

/** One shared deadline across the batch, including in-flight provider requests. */
export async function processEmailCaptureBatch(leadIds?: number[]) {
  if (!serverConfig.emailCapture.enabled) return { state: 'disabled' }
  const signal = AbortSignal.timeout(45_000)
  const db = await getDb()
  const due = leadIds
    ? leadIds.slice(0, 25)
    : (
        await db
          .select({ id: nutshellLeads.nutshellLeadId })
          .from(nutshellLeads)
          .where(dueLeadFilter(undefined, new Date()))
          .orderBy(
            asc(
              sql`CASE WHEN ${nutshellLeads.emailCaptureRequestId} IS NOT NULL THEN 0 ELSE 1 END`,
            ),
            asc(
              sql`coalesce(${nutshellLeads.emailCapture}->>'nextAttemptAt', '')`,
            ),
            asc(nutshellLeads.id),
          )
          .limit(25)
      ).map((row) => row.id)
  if (!due.length) return { state: 'idle' }
  let processed = 0
  let failed = 0
  let partial = 0
  for (const id of due) {
    if (signal.aborted) break
    try {
      const result = await processEmailCapture(id, signal)
      if (result.state === 'partial' || result.state === 'busy') partial++
    } catch {
      failed++
    }
    processed++
  }
  return {
    state: signal.aborted || failed || partial ? 'partial' : 'completed',
    processed,
    failed,
    partial,
  }
}
