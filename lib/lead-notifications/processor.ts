import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm'
import { serverConfig, type ServerConfig } from '@/lib/config'
import {
  leadDiscoveryState,
  leadNotifications,
  leadTrackingInbox,
  nutshellWebhookInbox,
  user,
  webLeads,
} from '@/db/schema'
import { discoverLeadNotifications, recoveryFetch } from './discovery'
import {
  hydrateLead,
  type HydrationExclusionReason,
  type HydrationPendingReason,
  type HydrationResult,
} from './hydrate'
import { clearedEventId, parseNumericLeadId } from './store'

type Database = Awaited<ReturnType<typeof import('@/db').getDb>>
type InboxEntry = typeof nutshellWebhookInbox.$inferSelect
type Notification = typeof leadNotifications.$inferSelect
type ProcessingReason =
  | HydrationPendingReason
  | HydrationExclusionReason
  | 'recipient_not_allowlisted'
  | 'app_identity_ambiguous'
  | 'app_identity_unmatched'
  | 'discovery_cutoff_changed'
  | 'processing_unavailable'
type ProcessingOutcome = {
  status: 'pending' | 'excluded' | 'processed'
  reason: ProcessingReason | null
}
type ProcessingContext = {
  config: ServerConfig
  cutoff: Date
  deadline: number
  fetcher?: typeof fetch
}

async function claimInboxEntry(
  db: Database,
  id: number,
  due: ReturnType<typeof and>,
) {
  const [claimed] = await db
    .update(nutshellWebhookInbox)
    .set({
      nextAttemptAt: new Date(Date.now() + 60_000),
      attempts: sql`${nutshellWebhookInbox.attempts} + 1`,
    })
    .where(and(due, eq(nutshellWebhookInbox.id, id)))
    .returning()
  return claimed
}

async function deliverSnapshot(
  db: Database,
  snapshot: Notification,
  settings: ServerConfig['leadNotifications'],
  attempts: number,
): Promise<ProcessingOutcome> {
  if (snapshot.recipientId || snapshot.clearedAt)
    return { status: 'processed', reason: null }
  if (!settings.allowsRecipient(snapshot.assigneeEmail))
    return { status: 'pending', reason: 'recipient_not_allowlisted' }
  const matches = await db
    .select({ id: user.id })
    .from(user)
    .where(sql`lower(trim(${user.email})) = ${snapshot.assigneeEmail}`)
    .limit(2)
  if (matches.length !== 1) {
    const reason = matches.length
      ? 'app_identity_ambiguous'
      : 'app_identity_unmatched'
    console.warn(
      JSON.stringify({
        event: 'lead_notification_identity_pending',
        leadId: snapshot.id,
        assignmentEventId: snapshot.assignmentEventId,
        reason,
        attempts,
      }),
    )
    return { status: 'pending', reason }
  }
  await db
    .update(leadNotifications)
    .set({ recipientId: matches[0].id, createdAt: new Date() })
    .where(
      and(
        eq(leadNotifications.id, snapshot.id),
        isNull(leadNotifications.recipientId),
        isNull(leadNotifications.clearedAt),
      ),
    )
  return { status: 'processed', reason: null }
}

async function readDeliveryState(db: Database, claimed: InboxEntry) {
  const [state] = await db
    .select({
      notification: leadNotifications,
      cleared: sql<boolean>`exists (
        select 1 from ${nutshellWebhookInbox}
        where event_id = ${clearedEventId} and lead_id = ${claimed.leadId}
      )`,
    })
    .from(nutshellWebhookInbox)
    .leftJoin(
      leadNotifications,
      eq(leadNotifications.id, nutshellWebhookInbox.leadId),
    )
    .where(eq(nutshellWebhookInbox.id, claimed.id))
  return state
}

async function enrollWebLead(
  db: Database,
  claimed: InboxEntry,
  hydration: HydrationResult,
  config: ServerConfig,
) {
  if (!config.leadTracking.enabled || hydration.status === 'excluded') return
  const result =
    hydration.status === 'eligible' ? hydration : hydration.verifiedLead
  if (!result) return
  const numericId = parseNumericLeadId(claimed.leadId)
  if (numericId === null) return
  await db.execute(sql`
    WITH enrolled AS (
      INSERT INTO ${webLeads} (lead_id, created_at, event_id, source_ids, initial_assignee, assignment_event_id)
      VALUES (${numericId}, ${result.leadCreatedAt.toISOString()}::timestamptz, ${claimed.eventId},
        ${sql.param(result.sourceIds, webLeads.sourceIds)}, ${result.assigneeId}, ${result.assignmentEventId})
      ON CONFLICT DO NOTHING RETURNING lead_id
    )
    INSERT INTO ${leadTrackingInbox} (key, lead_id, event_id, received_at)
    SELECT 'web:' || lead_id, lead_id, ${claimed.eventId}, ${claimed.receivedAt.toISOString()}::timestamptz FROM enrolled
    ON CONFLICT DO NOTHING
  `)
}

async function processClaimedLead(
  db: Database,
  claimed: InboxEntry,
  context: ProcessingContext,
): Promise<ProcessingOutcome> {
  const { leadId, attempts } = claimed
  const { config, cutoff, deadline, fetcher } = context
  const settings = config.leadNotifications
  const state = await readDeliveryState(db, claimed)
  if (state.cleared) return { status: 'processed', reason: null }
  if (state.notification)
    return deliverSnapshot(db, state.notification, settings, attempts)

  if (claimed.origin === 'discovery') {
    const [scan] = await db
      .select({ cutoff: leadDiscoveryState.cutoff })
      .from(leadDiscoveryState)
      .where(eq(leadDiscoveryState.id, 1))
    if (scan?.cutoff.getTime() !== cutoff.getTime())
      return { status: 'pending', reason: 'discovery_cutoff_changed' }
  }
  const result = await hydrateLead(leadId, {
    cutoff,
    email: settings.integrationEmail,
    apiKey: config.nutshell.requireApiKey(),
    fetcher:
      claimed.origin === 'discovery' ? recoveryFetch(db, fetcher) : fetcher,
    signal: AbortSignal.timeout(
      Math.max(1, Math.min(8000, deadline - Date.now())),
    ),
  })
  await enrollWebLead(db, claimed, result, config)
  if (result.status !== 'eligible') return result
  await db
    .insert(leadNotifications)
    .values({
      id: leadId,
      assigneeId: result.assigneeId,
      assigneeEmail: result.assigneeEmail,
      assignmentEventId: result.assignmentEventId,
      desktopEligible:
        claimed.origin === 'discovery'
          ? false
          : sql`not exists (
          select 1 from ${nutshellWebhookInbox} where ${nutshellWebhookInbox.eventId} = ${`recovery:v1:${leadId}`}
          and ${nutshellWebhookInbox.leadId} = ${leadId}
        )`,
      companyName: result.companyName,
      leadUrl: result.leadUrl,
      leadCreatedAt: result.leadCreatedAt,
    })
    .onConflictDoNothing()
  const [snapshot] = await db
    .select()
    .from(leadNotifications)
    .where(eq(leadNotifications.id, leadId))
  if (!snapshot) return { status: 'pending', reason: null }
  return deliverSnapshot(db, snapshot, settings, attempts)
}

async function recordProcessingOutcome(
  db: Database,
  claimed: InboxEntry,
  outcome: ProcessingOutcome,
) {
  await db
    .update(nutshellWebhookInbox)
    .set({
      status: outcome.status,
      lastReason: outcome.reason,
      nextAttemptAt: new Date(
        Date.now() +
          Math.min(900_000, 15_000 * 2 ** Math.min(claimed.attempts - 1, 6)),
      ),
    })
    .where(
      and(
        eq(nutshellWebhookInbox.id, claimed.id),
        eq(nutshellWebhookInbox.attempts, claimed.attempts),
      ),
    )
}

export async function processLeadNotifications(
  options: {
    config?: ServerConfig
    fetcher?: typeof fetch
    leadIds?: string[]
    scheduled?: boolean
  } = {},
) {
  const config = options.config ?? serverConfig
  const settings = config.leadNotifications
  const cutoff = settings.launchCutoff
  if (!settings.enabled || !cutoff) return { enabled: false, processed: 0 }
  const { getDb } = await import('@/db')
  const db = await getDb()
  const discovery =
    options.scheduled && options.leadIds === undefined
      ? await discoverLeadNotifications(db, config, options.fetcher)
      : undefined
  const deadline = Date.now() + 20_000
  const due = and(
    eq(nutshellWebhookInbox.status, 'pending'),
    lte(nutshellWebhookInbox.nextAttemptAt, sql`now()`),
    options.leadIds === undefined
      ? undefined
      : inArray(nutshellWebhookInbox.leadId, options.leadIds),
  )
  const candidates = await db
    .select()
    .from(nutshellWebhookInbox)
    .where(due)
    .orderBy(
      asc(nutshellWebhookInbox.nextAttemptAt),
      asc(nutshellWebhookInbox.id),
    )
    .limit(10)
  let processed = 0
  for (const candidate of candidates) {
    if (Date.now() >= deadline) break
    const claimed = await claimInboxEntry(db, candidate.id, due)
    if (!claimed) continue
    let outcome: ProcessingOutcome
    try {
      outcome = await processClaimedLead(db, claimed, {
        config,
        cutoff,
        deadline,
        fetcher: options.fetcher,
      })
    } catch {
      outcome = { status: 'pending', reason: 'processing_unavailable' }
    }
    await recordProcessingOutcome(db, claimed, outcome)
    processed++
  }
  return { enabled: true, processed, ...(discovery ? { discovery } : {}) }
}
