import { z } from 'zod'
import { and, asc, eq, isNull, or, lte, sql } from 'drizzle-orm'
import { getDb, getPgPool } from '@/db'
import {
  leadTrackingHistory,
  leadTrackingInbox,
  leadTrackingState,
  trackingCandidates,
  type LeadOutcomeSnapshot,
  type OutcomeObservationKind,
  type SalesStatus,
} from '@/db/schema'
import { serverConfig } from './config'
import { money } from './lead-money'
import {
  historicalCooldown,
  historicalJobPrefix,
  pauseHistoricalJobs,
} from './lead-tracking-jobs'
import { NutshellHttpError, nutshellRequest } from './nutshell'

const id = z.coerce.number().int().positive().max(2147483647)
const entity = z.object({ id, name: z.string() })
const amountText = z
  .union([z.string().trim().max(500), z.number().finite()])
  .transform(String)
const crmMoney = z
  .union([
    amountText.transform(money),
    z
      .object({ amount: amountText, currency: z.string().regex(/^[A-Z]{3}$/) })
      .transform(({ amount, currency }) => ({
        ...money(amount),
        text: amount,
        currency,
      })),
  ])
  .transform((value) => (value?.low === undefined ? undefined : value))
  .catch(undefined)
const campaignField = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .optional()
  .catch(undefined)
const rpcLead = z.object({
  id,
  rev: z.string().min(1),
  description: z.string().nullable().optional(),
  status: z.union([
    z.literal(0),
    z.literal(1),
    z.literal(10),
    z.literal(11),
    z.literal(12),
  ]),
  milestone: entity.nullable(),
  stageset: entity.nullable(),
  outcome: z
    .object({ id, description: z.string().max(500) })
    .optional()
    .catch(undefined),
  customFields: z
    .object({
      "ADV's Budget": crmMoney,
      Budget: crmMoney,
      'Rate Estimate': crmMoney,
      'Target Market(s) - City/State/Area': campaignField,
      'Potential Start Date?': campaignField,
      'Contract Length?': campaignField,
      'OOH Type of Interest': campaignField,
    })
    .optional()
    .catch(undefined),
  assignee: z
    .object({
      id,
      entityType: z.enum(['Users', 'Teams']),
      emails: z
        .array(z.string().trim().email())
        .nullish()
        .transform((emails): string[] | null => emails ?? [])
        .catch(null),
    })
    .nullish()
    .catch(null),
  value: z
    .object({
      amount: z
        .union([z.number().finite(), z.string().regex(/^-?\d+(?:\.\d+)?$/)])
        .transform(String)
        .nullable()
        .default(null),
      currency: z.string().length(3).nullable().default(null),
    })
    .nullish(),
  sources: z.array(z.object({ id })),
  createdTime: z.string().nullable().optional(),
  closedTime: z.string().nullable().optional(),
})
const statuses = {
  0: 'open',
  1: 'pending',
  10: 'won',
  11: 'lost',
  12: 'cancelled',
} as const satisfies Record<z.infer<typeof rpcLead>['status'], SalesStatus>

function credentials() {
  return Buffer.from(
    `${serverConfig.leadNotifications.integrationEmail}:${serverConfig.nutshell.requireApiKey()}`,
  ).toString('base64')
}

function completeStage() {
  return {
    completePipelineId: id.parse(serverConfig.leadTracking.completePipelineId),
    completeStageId: id.parse(serverConfig.leadTracking.completeStageId),
  }
}

type Trigger = {
  eventId?: string | null
  eventAt?: Date | null
  receivedAt?: Date | null
}

function snapshotFields(fields: z.infer<typeof rpcLead>['customFields']) {
  if (!fields) return {}
  const campaign = {
    market: fields['Target Market(s) - City/State/Area'],
    start: fields['Potential Start Date?'],
    duration: fields['Contract Length?'],
    boardType: fields['OOH Type of Interest'],
  }
  return {
    budget: fields["ADV's Budget"] ?? fields.Budget,
    rateEstimate: fields['Rate Estimate'],
    campaign: Object.values(campaign).some(Boolean) ? campaign : undefined,
  }
}

function snapshotLead(lead: z.infer<typeof rpcLead>): LeadOutcomeSnapshot {
  const complete = completeStage()
  const stage = lead.milestone ?? { id: null, name: null }
  const pipeline = lead.stageset ?? { id: null, name: null }
  const value = lead.value ?? { amount: null, currency: null }
  return {
    rev: lead.rev,
    description: lead.description ?? null,
    stageId: stage.id,
    stageName: stage.name,
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    status: statuses[lead.status],
    ...complete,
    isComplete:
      pipeline.id === complete.completePipelineId &&
      stage.id === complete.completeStageId,
    ...snapshotAssignee(lead.assignee),
    ...snapshotFields(lead.customFields),
    outcome: lead.outcome,
    value: value.amount,
    currency: value.currency,
    sourceIds: lead.sources.map((source) => source.id),
    createdAt: lead.createdTime ?? null,
    closedAt: lead.closedTime ?? null,
  }
}

function snapshotAssignee(
  assignee: z.infer<typeof rpcLead>['assignee'],
): Pick<
  LeadOutcomeSnapshot,
  'assigneeId' | 'assigneeEmail' | 'assigneeEmailIssue'
> {
  if (!assignee) return { assigneeId: null, assigneeEmail: null }
  const assigneeId = `${assignee.entityType}:${assignee.id}` as const
  const { emails } = assignee
  if (assignee.entityType === 'Teams')
    return { assigneeId, assigneeEmail: null }
  if (emails?.length === 1)
    return { assigneeId, assigneeEmail: emails[0].toLowerCase() }
  return {
    assigneeId,
    assigneeEmail: null,
    assigneeEmailIssue:
      emails === null ? 'invalid' : emails?.length ? 'ambiguous' : 'missing',
  }
}

function changeKinds(
  before: LeadOutcomeSnapshot | undefined,
  current: LeadOutcomeSnapshot,
) {
  if (!before) return sql`ARRAY['baseline']`
  const kinds: OutcomeObservationKind[] = []
  if (
    before.stageId !== current.stageId ||
    before.pipelineId !== current.pipelineId
  )
    kinds.push('stage')
  if (before.status !== current.status) kinds.push('status')
  if (kinds.length)
    return sql`ARRAY[${sql.join(
      kinds.map((kind) => sql`${kind}`),
      sql`, `,
    )}]::text[]`
  const financials = (s: LeadOutcomeSnapshot) =>
    JSON.stringify([s.budget, s.rateEstimate])
  const details = (s: LeadOutcomeSnapshot) =>
    JSON.stringify([
      s.outcome,
      s.campaign,
      s.assigneeId,
      s.assigneeEmailIssue,
      s.sourceIds,
    ])
  return sql`CASE WHEN ${before.value}::numeric IS DISTINCT FROM ${current.value}::numeric
    OR ${before.currency}::text IS DISTINCT FROM ${current.currency}::text
    OR ${financials(before)}::jsonb IS DISTINCT FROM ${financials(current)}::jsonb
    THEN ARRAY['value']
    WHEN ${details(before)}::jsonb IS DISTINCT FROM ${details(current)}::jsonb
    THEN ARRAY['details'] ELSE ARRAY[]::text[] END`
}

async function fetchLeadSnapshot(leadId: number) {
  const response = await nutshellRequest('getLead', { leadId }, credentials())
  if (response.error) throw new Error('Lead tracking fetch failed')
  const lead = rpcLead.parse(response.result)
  if (lead.id !== leadId) throw new Error('Lead tracking identity mismatch')
  return snapshotLead(lead)
}

export async function refreshTrackedLead(
  leadId: number,
  trigger: Trigger = {},
) {
  id.parse(leadId)
  const db = await getDb()
  const [candidate] = await db
    .select({ id: trackingCandidates.leadId })
    .from(trackingCandidates)
    .where(eq(trackingCandidates.leadId, leadId))
  if (!candidate) return
  const [previous] = await db
    .select({
      version: leadTrackingState.version,
      snapshot: leadTrackingState.snapshot,
    })
    .from(leadTrackingState)
    .where(eq(leadTrackingState.leadId, leadId))
  const snapshot = await fetchLeadSnapshot(leadId)
  const before = previous?.snapshot
  const kinds = changeKinds(before, snapshot)
  const observedAt = new Date().toISOString()
  const saved = await db.execute(sql`
    WITH saved AS (
      INSERT INTO lead_tracking_state (lead_id, version, snapshot, synced_at)
      VALUES (${leadId}, ${crypto.randomUUID()}, ${JSON.stringify(snapshot)}::jsonb, ${observedAt}::timestamptz)
      ON CONFLICT (lead_id) DO UPDATE SET version = EXCLUDED.version,
        prior_syncs = array_append(lead_tracking_state.prior_syncs, lead_tracking_state.synced_at),
        snapshot = EXCLUDED.snapshot, synced_at = EXCLUDED.synced_at
      WHERE lead_tracking_state.version = ${previous?.version ?? null}
      RETURNING lead_id
    ), history AS (
      INSERT INTO lead_tracking_history (lead_id, kind, previous, current, observed_at,
        trigger_event_id, trigger_event_at, received_at)
      SELECT saved.lead_id, kind, ${before ? JSON.stringify(before) : null}::jsonb,
        ${JSON.stringify(snapshot)}::jsonb, ${observedAt}::timestamptz,
        ${trigger.eventId ?? null}, ${trigger.eventAt?.toISOString() ?? null}::timestamptz,
        ${trigger.receivedAt?.toISOString() ?? null}::timestamptz
      FROM saved CROSS JOIN unnest(${kinds}) AS kind
      RETURNING id
    ) SELECT lead_id FROM saved
  `)
  if (!saved.rows.length)
    throw new Error('Lead tracking observation superseded; retry')
}

export async function readTrackedLead(leadId: number) {
  id.parse(leadId)
  const db = await getDb()
  const rows = await db
    .select({
      current: {
        leadId: leadTrackingState.leadId,
        version: leadTrackingState.version,
        snapshot: leadTrackingState.snapshot,
        syncedAt: leadTrackingState.syncedAt,
      },
      event: leadTrackingHistory,
    })
    .from(leadTrackingState)
    .innerJoin(
      trackingCandidates,
      eq(trackingCandidates.leadId, leadTrackingState.leadId),
    )
    .leftJoin(
      leadTrackingHistory,
      eq(leadTrackingHistory.leadId, leadTrackingState.leadId),
    )
    .where(eq(leadTrackingState.leadId, leadId))
    .orderBy(asc(leadTrackingHistory.id))
  return {
    current: rows[0]?.current ?? null,
    history: rows.flatMap((row) => (row.event ? [row.event] : [])),
  }
}

export async function reconcileLeadPage(page: number) {
  z.number().int().min(1).max(1000000).parse(page)
  completeStage()
  const db = await getDb()
  const leads = await db
    .select({ id: trackingCandidates.leadId })
    .from(trackingCandidates)
    .orderBy(asc(trackingCandidates.leadId))
    .limit(100)
    .offset((page - 1) * 100)
  if (leads.length) {
    await db
      .insert(leadTrackingInbox)
      .values(
        leads.map((lead) => ({
          key: `reconcile:${crypto.randomUUID()}:${lead.id}`,
          leadId: lead.id,
        })),
      )
      .onConflictDoNothing()
  }
  return {
    queued: leads.length,
    nextPage: leads.length === 100 ? page + 1 : null,
  }
}

export async function processLeadTracking() {
  if (!serverConfig.leadTracking.enabled)
    return { processed: 0, failed: 0, disabled: true }
  completeStage()
  const db = await getDb()
  const deadline = Date.now() + 260_000
  await queueStaleLeads(db)
  const cutoff = (await db.execute(sql`SELECT now()::text AS cutoff`)).rows[0]
    .cutoff
  let processed = 0
  let failed = 0
  while (Date.now() < deadline) {
    const token = crypto.randomUUID()
    const claimed = await db.execute(sql`
      UPDATE lead_tracking_inbox SET lease_token = ${token},
        next_attempt_at = now() + interval '60 seconds', attempts = attempts + 1
      WHERE key = (SELECT key FROM lead_tracking_inbox
        WHERE processed_at IS NULL AND next_attempt_at <= ${cutoff}::timestamptz
          AND NOT (starts_with(key, ${historicalJobPrefix}) AND ${sql.raw(historicalCooldown)})
        ORDER BY starts_with(key, ${historicalJobPrefix}), next_attempt_at, key FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING key, lead_id, event_id, event_at, received_at, attempts
    `)
    const job = claimed.rows[0]
    if (!job) break
    const key = String(job.key)
    const fence = and(
      eq(leadTrackingInbox.key, key),
      eq(leadTrackingInbox.leaseToken, token),
    )
    try {
      await refreshTrackedLead(Number(job.lead_id), {
        eventId: job.event_id ? String(job.event_id) : null,
        eventAt: job.event_at ? new Date(String(job.event_at)) : null,
        receivedAt: new Date(String(job.received_at)),
      })
      await db
        .update(leadTrackingInbox)
        .set({ processedAt: new Date(), leaseToken: null })
        .where(fence)
      processed++
    } catch (error) {
      if (
        key.startsWith(historicalJobPrefix) &&
        error instanceof NutshellHttpError &&
        error.retryAt
      )
        await pauseHistoricalJobs(await getPgPool(), error.retryAt)
      await db
        .update(leadTrackingInbox)
        .set({
          leaseToken: null,
          nextAttemptAt: new Date(
            Date.now() +
              Math.min(900000, 15000 * 2 ** Math.min(Number(job.attempts), 6)),
          ),
        })
        .where(fence)
      failed++
    }
  }
  const [pending] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(leadTrackingInbox)
    .where(isNull(leadTrackingInbox.processedAt))
  return { processed, failed, pending: pending.count }
}

async function queueStaleLeads(db: Awaited<ReturnType<typeof getDb>>) {
  const stale = await db
    .select({
      leadId: trackingCandidates.leadId,
      version: leadTrackingState.version,
    })
    .from(trackingCandidates)
    .leftJoin(
      leadTrackingState,
      eq(leadTrackingState.leadId, trackingCandidates.leadId),
    )
    .where(
      and(
        or(
          isNull(leadTrackingState.leadId),
          lte(leadTrackingState.syncedAt, new Date(Date.now() - 3600000)),
        ),
        sql`NOT EXISTS (SELECT 1 FROM lead_tracking_inbox i
          WHERE i.lead_id = ${trackingCandidates.leadId} AND i.processed_at IS NULL)`,
      ),
    )
    .orderBy(
      asc(
        sql`coalesce(${leadTrackingState.syncedAt}, ${trackingCandidates.createdAt})`,
      ),
      asc(trackingCandidates.leadId),
    )
    .limit(100)
  if (stale.length)
    await db
      .insert(leadTrackingInbox)
      .values(
        stale.map((lead) => ({
          key: `refresh:${lead.leadId}:${lead.version ?? 'initial'}`,
          leadId: lead.leadId,
        })),
      )
      .onConflictDoNothing()
}
