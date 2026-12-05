import { getDb } from '@/db'
import { getSession } from './auth'
import { serverConfig } from './config'
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  isNotNull,
  lt,
  sql,
} from 'drizzle-orm'
import { cache } from 'react'
import { logAuthenticationFailure } from '@/lib/auth-diagnostics'
import {
  openaiLogs,
  user,
  nutshellLeads,
  appMetrics,
  reportedIssues,
} from '@/db/schema'
import {
  calculateOpenAIDurationCost,
  calculateOpenAIEmbeddingCost,
  calculateOpenAITokenCost,
  normalizeTokenUsage,
  REALTIME_TRANSCRIPTION_MODEL,
  type TokenUsageLike,
} from '@/lib/openai-pricing'

export const getCurrentUser = cache(async () => {
  const session = await getSession()
  if (!session) return null

  // skip database query during prerendering if we dont have a session
  // hack until we have PPR http://nextjs.org/docs/app/buidling-your-application/rendering/parital-prerendering
  if (
    typeof window == 'undefined' &&
    serverConfig.runtime.isProductionBuildPhase
  )
    return null

  try {
    const db = await getDb()
    const result = await db
      .select()
      .from(user)
      .where(eq(user.id, session.userId))
    return result[0] || null
  } catch {
    console.error('Error getting user by ID')
    return null
  }
})

export const getUserByEmail = cache(async (email: string) => {
  try {
    const db = await getDb()
    const result = await db.select().from(user).where(eq(user.email, email))
    return result[0] || null
  } catch (error) {
    logAuthenticationFailure('account.lookup', error)
    return null
  }
})

export async function getUserCellPhoneByEmail(email?: string) {
  if (!email) return null
  try {
    const db = await getDb()
    const [account] = await db
      .select({ cellPhoneNumber: user.cellPhoneNumber })
      .from(user)
      .where(eq(user.email, email))
      .limit(1)
    return account?.cellPhoneNumber ?? null
  } catch {
    console.error('Error getting user cell phone; using browser-only dialing')
    return null
  }
}

export async function createPendingLog(
  userId: string,
  sessionId: string,
  model = REALTIME_TRANSCRIPTION_MODEL,
) {
  const db = await getDb()
  const [logEntry] = await db
    .insert(openaiLogs)
    .values({
      userId,
      model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cost: '0.000000',
      sessionId,
      status: 'pending',
    })
    .returning()

  return logEntry
}

export async function getAllUsers() {
  const db = await getDb()
  return await db.select().from(user)
}

export async function deleteUsersByIds(ids: string[]) {
  const db = await getDb()
  return await db.delete(user).where(inArray(user.id, ids))
}

const APP_METRICS_ID = 1

// Total inbound calls to the Main Routing Number (Admin Panel header).
export async function getMainCallsTotal(): Promise<number> {
  const db = await getDb()
  const rows = await db
    .select({ total: appMetrics.mainCallsTotal })
    .from(appMetrics)
    .where(eq(appMetrics.id, APP_METRICS_ID))
    .limit(1)
  return rows[0]?.total ?? 0
}

// Increment the Main-Number total by one (atomic upsert on the singleton row).
export async function incrementMainCallsTotal(): Promise<void> {
  const db = await getDb()
  await db
    .insert(appMetrics)
    .values({ id: APP_METRICS_ID, mainCallsTotal: 1 })
    .onConflictDoUpdate({
      target: appMetrics.id,
      set: { mainCallsTotal: sql`${appMetrics.mainCallsTotal} + 1` },
    })
}

// Reset every Sales Rep's Call Attempt Totals (Missed/Rejected/Accepted) to
// 0/0/0, clear idempotency guards, and zero the Main-Number total.
export async function resetAllCallCounts(): Promise<void> {
  const db = await getDb()
  await db.update(user).set({
    callsAccepted: 0,
    callsRejected: 0,
    callsMissed: 0,
    lastAttemptSid: null,
    lastRejectAt: null,
  })
  await db
    .insert(appMetrics)
    .values({ id: APP_METRICS_ID, mainCallsTotal: 0 })
    .onConflictDoUpdate({
      target: appMetrics.id,
      set: { mainCallsTotal: 0 },
    })
}

export async function updateUserTwilioPhone(
  userId: string,
  twilioPhoneNumber: string | null,
) {
  const db = await getDb()
  const result = await db
    .update(user)
    .set({ twilioPhoneNumber })
    .where(eq(user.id, userId))
    .returning()
  return result[0] || null
}

export async function updateUserCellPhone(
  userId: string,
  cellPhoneNumber: string | null,
) {
  const db = await getDb()
  const [updated] = await db
    .update(user)
    .set({ cellPhoneNumber })
    .where(eq(user.id, userId))
    .returning()
  return updated ?? null
}

export function getCurrentOpenAICostRange(now = new Date()) {
  return {
    startDate: new Date(now.getFullYear(), now.getMonth(), 1),
    endDate: now,
  }
}

export async function getUserCosts(
  range: { startDate: Date; endDate: Date } = getCurrentOpenAICostRange(),
) {
  const db = await getDb()
  return await db
    .select({
      id: user.id,
      email: user.email,
      cost: sql<number>`COALESCE(SUM(CAST(${openaiLogs.cost} AS NUMERIC)), 0)`.as(
        'cost',
      ),
    })
    .from(user)
    .leftJoin(
      openaiLogs,
      and(
        eq(user.id, openaiLogs.userId),
        gte(openaiLogs.createdAt, range.startDate),
        lt(openaiLogs.createdAt, range.endDate),
      ),
    )
    .groupBy(user.id, user.email)
    .orderBy(user.email)
}

export async function logOpenAITokenUsage({
  userId,
  model,
  usage,
  sessionId,
}: {
  userId: string
  model: string
  usage: TokenUsageLike | null | undefined
  sessionId?: string
}) {
  const tokenUsage = normalizeTokenUsage(usage)
  const cost = calculateOpenAITokenCost(model, tokenUsage)

  return await createCompletedOpenAILog({
    userId,
    model,
    ...tokenUsage,
    cost,
    sessionId,
  })
}

export async function logOpenAIEmbeddingUsage({
  userId,
  model,
  promptTokens,
  sessionId,
}: {
  userId: string
  model: string
  promptTokens: number
  sessionId?: string
}) {
  return await createCompletedOpenAILog({
    userId,
    model,
    promptTokens,
    completionTokens: 0,
    totalTokens: promptTokens,
    cost: calculateOpenAIEmbeddingCost(model, promptTokens),
    sessionId,
  })
}

export async function logOpenAIDurationUsage({
  userId,
  model,
  durationSeconds,
  sessionId,
}: {
  userId: string
  model: string
  durationSeconds: number
  sessionId?: string
}) {
  return await createCompletedOpenAILog({
    userId,
    model,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: Math.round(durationSeconds),
    cost: calculateOpenAIDurationCost(model, durationSeconds),
    sessionId,
  })
}

async function createCompletedOpenAILog({
  userId,
  model,
  promptTokens,
  completionTokens,
  totalTokens,
  cost,
  sessionId,
}: {
  userId: string
  model: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cost: number
  sessionId?: string
}) {
  const db = await getDb()
  const [logEntry] = await db
    .insert(openaiLogs)
    .values({
      userId,
      model,
      promptTokens,
      completionTokens,
      totalTokens,
      cost: cost.toFixed(6),
      sessionId,
      status: 'completed',
    })
    .returning()

  return logEntry
}

export async function updateLogCost(
  logId: number,
  userId: string,
  durationSeconds: number,
  model = REALTIME_TRANSCRIPTION_MODEL,
) {
  const actualCost = calculateOpenAIDurationCost(model, durationSeconds)

  const db = await getDb()
  const result = await db
    .update(openaiLogs)
    .set({
      model,
      totalTokens: Math.round(durationSeconds),
      cost: actualCost.toFixed(6),
      status: 'completed',
    })
    .where(and(eq(openaiLogs.id, logId), eq(openaiLogs.userId, userId)))
    .returning()

  return result[0] || null
}

export async function clearMonthlyOpenAILogs() {
  const now = new Date()
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)

  const db = await getDb()
  const result = await db
    .delete(openaiLogs)
    .where(lt(openaiLogs.createdAt, startOfMonth))
    .returning()

  return result.length
}

const REPORTED_ISSUE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const REPORTED_ISSUE_STORAGE_LIMIT = 100

function reportedIssueCutoff(now = new Date()) {
  return new Date(now.getTime() - REPORTED_ISSUE_RETENTION_MS)
}

async function clearExcessReportedIssues() {
  const db = await getDb()
  const excessIssues = db
    .select({ reportId: reportedIssues.reportId })
    .from(reportedIssues)
    .orderBy(desc(reportedIssues.createdAt), desc(reportedIssues.reportId))
    .offset(REPORTED_ISSUE_STORAGE_LIMIT)

  const result = await db
    .delete(reportedIssues)
    .where(inArray(reportedIssues.reportId, excessIssues))
    .returning()

  return result.length
}

export async function clearExpiredReportedIssues(now = new Date()) {
  const db = await getDb()
  const expiredIssues = await db
    .delete(reportedIssues)
    .where(lt(reportedIssues.createdAt, reportedIssueCutoff(now)))
    .returning()

  return expiredIssues.length + (await clearExcessReportedIssues())
}

export async function saveReportedIssue(
  issue: typeof reportedIssues.$inferInsert,
) {
  const db = await getDb()
  const [savedIssue] = await db
    .insert(reportedIssues)
    .values(issue)
    .onConflictDoNothing({ target: reportedIssues.reportId })
    .returning()

  await clearExcessReportedIssues()
  return savedIssue ?? null
}

function withoutLegacyIssueDiagnosis(
  issue: typeof reportedIssues.$inferSelect,
): typeof reportedIssues.$inferSelect {
  const diagnosis = issue.diagnosis
  return {
    ...issue,
    diagnosis: {
      severity: diagnosis.severity,
      summary: diagnosis.summary,
      evidence: diagnosis.evidence ?? [],
      missingData: diagnosis.missingData ?? [],
      needsAmpEscalation: diagnosis.needsAmpEscalation ?? false,
      escalationReason: diagnosis.escalationReason ?? null,
      twilioCallInfoRequested: diagnosis.twilioCallInfoRequested ?? false,
      twilioCallContext: diagnosis.twilioCallContext ?? null,
    },
  }
}

export async function getReportedIssues(now = new Date()) {
  const db = await getDb()
  const issues = await db
    .select()
    .from(reportedIssues)
    .where(gte(reportedIssues.createdAt, reportedIssueCutoff(now)))
    .orderBy(
      sql`${reportedIssues.resolvedAt} ASC NULLS FIRST`,
      desc(reportedIssues.createdAt),
    )

  return issues.map(withoutLegacyIssueDiagnosis)
}

export async function resolveReportedIssue(
  reportId: string,
  resolverId: string,
) {
  const db = await getDb()
  const [resolvedIssue] = await db
    .update(reportedIssues)
    .set({ resolvedAt: new Date(), resolvedById: resolverId })
    .where(
      and(
        eq(reportedIssues.reportId, reportId),
        isNull(reportedIssues.resolvedAt),
      ),
    )
    .returning()

  return resolvedIssue ? withoutLegacyIssueDiagnosis(resolvedIssue) : null
}

export async function promoteToAdmin(email: string) {
  const db = await getDb()
  const result = await db
    .update(user)
    .set({ role: 'admin' })
    .where(eq(user.email, email))
    .returning()

  return result[0] || null
}
// ===================== Nutshell Lead Tracking =====================

type UpsertNutshellLeadInput = {
  nutshellLeadId: number
  description?: string | null
  status?: number
  stageName?: string | null
  callTranscript?: string | null
  value?: string | null
  currency?: string | null
  assigneeEmail?: string | null
  createdByUserId?: string | null
  nutshellCreatedAt?: Date | null
  platformCreatedAt?: Date
  closedAt?: Date | null
  noteDelivery?: import('./nutshell-notes').NoteDelivery
  transcriptCapture?: typeof nutshellLeads.$inferInsert.transcriptCapture
  emailCapture?: typeof nutshellLeads.$inferInsert.emailCapture
}

function buildLeadConflictSet(lead: UpsertNutshellLeadInput, now: Date) {
  const status =
    lead.status === undefined ? nutshellLeads.status : sql`excluded.status`
  const stage =
    lead.stageName === undefined
      ? nutshellLeads.stageName
      : sql`excluded.stage_name`
  const platformFields = lead.platformCreatedAt
    ? {
        createdByUserId: sql`coalesce(${nutshellLeads.createdByUserId}, excluded.created_by_user_id)`,
        transcriptCapture: sql`coalesce(${nutshellLeads.transcriptCapture}, excluded.transcript_capture)`,
        emailCapture: sql`coalesce(${nutshellLeads.emailCapture}, excluded.email_capture)`,
      }
    : {}
  return {
    description: lead.description,
    status: lead.status,
    stageName: lead.stageName,
    // Preserve the original call and rep even after CRM reassignment.
    callTranscript: sql`coalesce(${nutshellLeads.callTranscript}, excluded.call_transcript)`,
    saleConfirmedAt: sql`case when ${status} = 10 and ${stage} = 'Complete'
      then coalesce(${nutshellLeads.saleConfirmedAt}, ${now.toISOString()}::timestamptz)
      else null end`,
    value: lead.value,
    currency: lead.currency,
    assigneeEmail: lead.assigneeEmail,
    nutshellCreatedAt: lead.nutshellCreatedAt ?? undefined,
    closedAt: lead.closedAt,
    platformCreatedAt: lead.platformCreatedAt,
    noteDelivery: lead.noteDelivery,
    // Sync may insert the cache row before newLead's creation record arrives.
    // Fill missing ownership/intent atomically, without resetting progress.
    ...platformFields,
    syncedAt: now,
  }
}

export async function upsertNutshellLead(lead: UpsertNutshellLeadInput) {
  const db = await getDb()
  const now = new Date()
  const [result] = await db
    .insert(nutshellLeads)
    .values({
      nutshellLeadId: lead.nutshellLeadId,
      description: lead.description ?? null,
      status: lead.status ?? 0,
      stageName: lead.stageName ?? null,
      callTranscript: lead.callTranscript ?? null,
      saleConfirmedAt:
        lead.status === 10 && lead.stageName === 'Complete' ? now : null,
      value: lead.value ?? null,
      currency: lead.currency === undefined ? 'USD' : lead.currency,
      assigneeEmail: lead.assigneeEmail ?? null,
      createdByUserId: lead.createdByUserId ?? null,
      nutshellCreatedAt: lead.nutshellCreatedAt ?? null,
      platformCreatedAt: lead.platformCreatedAt,
      closedAt: lead.closedAt ?? null,
      noteDelivery: lead.noteDelivery,
      transcriptCapture: lead.transcriptCapture,
      emailCapture: lead.emailCapture,
      syncedAt: now,
    })
    .onConflictDoUpdate({
      target: nutshellLeads.nutshellLeadId,
      set: buildLeadConflictSet(lead, now),
    })
    .returning()
  return result
}

export async function getLeadNoteDelivery(leadId: number, userId: string) {
  const db = await getDb()
  const [row] = await db
    .select({ delivery: nutshellLeads.noteDelivery })
    .from(nutshellLeads)
    .where(
      and(
        eq(nutshellLeads.nutshellLeadId, leadId),
        eq(nutshellLeads.createdByUserId, userId),
        isNotNull(nutshellLeads.platformCreatedAt),
      ),
    )
  return row?.delivery ?? null
}

export async function claimLeadNoteRetry(
  leadId: number,
  userId: string,
  previous: import('./nutshell-notes').NoteDelivery,
) {
  if (previous.state !== 'rejected') return null
  const db = await getDb()
  const rows = await db
    .update(nutshellLeads)
    .set({
      noteDelivery: {
        ...previous,
        state: 'attempting',
        checkedAt: new Date().toISOString(),
      },
    })
    .where(
      and(
        eq(nutshellLeads.nutshellLeadId, leadId),
        eq(nutshellLeads.createdByUserId, userId),
        eq(nutshellLeads.noteDelivery, previous),
      ),
    )
    .returning()
  return rows[0]?.noteDelivery ?? null
}

export async function finishLeadNoteRetry(
  leadId: number,
  userId: string,
  previous: import('./nutshell-notes').NoteDelivery,
  delivery: import('./nutshell-notes').NoteDelivery,
) {
  const db = await getDb()
  const rows = await db
    .update(nutshellLeads)
    .set({ noteDelivery: delivery })
    .where(
      and(
        eq(nutshellLeads.nutshellLeadId, leadId),
        eq(nutshellLeads.createdByUserId, userId),
        eq(nutshellLeads.noteDelivery, previous),
      ),
    )
    .returning()
  return rows.length === 1
}

export async function getNutshellLeadStats() {
  const db = await getDb()
  const leads = await db
    // Never send stored call transcripts to the admin summary client.
    .select({
      id: nutshellLeads.id,
      nutshellLeadId: nutshellLeads.nutshellLeadId,
      description: nutshellLeads.description,
      status: nutshellLeads.status,
      stageName: nutshellLeads.stageName,
      saleConfirmedAt: nutshellLeads.saleConfirmedAt,
      value: nutshellLeads.value,
      currency: nutshellLeads.currency,
      assigneeEmail: nutshellLeads.assigneeEmail,
      createdByUserId: nutshellLeads.createdByUserId,
      nutshellCreatedAt: nutshellLeads.nutshellCreatedAt,
      closedAt: nutshellLeads.closedAt,
      syncedAt: nutshellLeads.syncedAt,
      createdAt: nutshellLeads.createdAt,
    })
    .from(nutshellLeads)
    .orderBy(sql`${nutshellLeads.nutshellCreatedAt} DESC NULLS LAST`)

  const totalLeads = leads.length
  const wonLeads = leads.filter(
    (l) => l.status === 10 && l.stageName === 'Complete',
  )
  const openLeads = leads.filter((l) => l.status === 0 || l.status === 1)
  const lostLeads = leads.filter((l) => l.status === 11)

  const totalWonValue = wonLeads.reduce((sum, l) => {
    // The existing admin total is labeled USD; never add other currencies to it.
    if (l.currency !== 'USD') return sum
    const val = l.value ? Number(l.value) : 0
    return sum + (Number.isFinite(val) ? val : 0)
  }, 0)

  return {
    leads,
    totalLeads,
    wonCount: wonLeads.length,
    openCount: openLeads.length,
    lostCount: lostLeads.length,
    totalWonValue,
  }
}

/*
// Fetcher functions for React Query
export async function getIssue(id: number) {
  try {
    await mockDelay(700)
    const result = await db.query.issues.findFirst({
      where: eq(issues.id, id),
      with: {
        user: true,
      },
    })
    return result
  } catch (error) {
    console.error(`Error fetching issue ${id}:`, error)
    throw new Error('Failed to fetch issue')
  }
}

export async function getIssues() {
  'use cache'
  cacheTag('issues')
  try {
    await mockDelay(700)
    const result = await db.query.issues.findMany({
      with: {
        user: true,
      },
      orderBy: (issues, { desc }) => [desc(issues.createdAt)],
    })
    return result
  } catch (error) {
    console.error('Error fetching issues:', error)
    throw new Error('Failed to fetch issues')
  }
} */
