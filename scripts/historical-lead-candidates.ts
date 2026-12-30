import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { serverConfig } from '../lib/config'
import { historicalCooldown } from '../lib/lead-tracking-jobs'
import {
  assignmentGaps,
  hydrateLead,
  isEligibleWebSource,
  type BackfillOwner,
  type HistoricalReassignment,
  type HydrationPendingReason,
} from '../lib/lead-notifications/hydrate'
import {
  clearedEventId,
  parseNumericLeadId,
} from '../lib/lead-notifications/store'
import { NutshellHttpError, nutshellRequest } from '../lib/nutshell'

const id = z.int().positive().max(2147483647)
const label = z.string().regex(/^[a-zA-Z0-9._@:-]{1,100}$/)
const sourceCountSchema = z.int().nonnegative().max(10000)
const start = '2026-09-01T00:00:00Z'
const end = '2026-12-29T00:00:00Z'
const assignee = z.string().regex(/^Users:[1-9]\d{0,9}$/)
const target = { environment: label, accountId: label }
const windowFields = {
  operator: label,
  start: z.literal(start).default(start),
  end: z.literal(end).default(end),
  expectedSourceCount: sourceCountSchema.optional(),
}
export const scopeSchema = z.union([
  z.strictObject({
    ...target,
    assigneeId: assignee,
    ...windowFields,
    legacyCallIds: z.array(id).min(1).max(25).optional(),
  }),
  z.strictObject({
    ...target,
    assigneeIds: z
      .array(assignee)
      .min(2)
      .refine((ids) => new Set(ids).size === ids.length),
    ...windowFields,
    excludedLeadIds: z.array(id).min(1).max(10000).optional(),
    legacyCallIds: z.array(id).min(1).max(2250).optional(),
  }),
])
type Scope = z.infer<typeof scopeSchema>
export function backfillPolicy(scope: Scope) {
  return 'assigneeIds' in scope
    ? {
        mode: 'team' as const,
        owners: scope.assigneeIds,
        excludedLeadIds: scope.excludedLeadIds ?? [],
        dailyLimit: 75,
        legacyDelay: '10 seconds',
        legacyEndExclusive: '2026-12-05',
      }
    : {
        mode: 'single' as const,
        owners: [scope.assigneeId],
        dailyLimit: 25,
        legacyDelay: '3 seconds',
        legacyEndExclusive: '2026-12-04',
      }
}

export type RunContext = {
  db: PoolClient
  scope: Scope
  signal: AbortSignal
  assignmentOwners: Map<string, number>
}

export const receiptSchema = z.strictObject({
  event: z.literal('BillboardSourceAI.createLead.success'),
  eventId: label,
  accountId: label,
  leadId: id,
  createdAt: z.iso.datetime(),
})
type Receipt = z.infer<typeof receiptSchema>
const rpcLead = z.object({
  id,
  createdTime: z
    .string()
    .transform((value) => value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
    .pipe(z.iso.datetime({ offset: true })),
  assignee: z
    .object({
      entityType: z.enum(['Users', 'Teams']),
      id,
      emails: z.array(z.email()).length(1).catch([]),
    })
    .nullish(),
  sources: z.array(z.object({ id, name: z.unknown().optional() })),
})
const pageSchema = z.object({
  meta: z.object({
    instanceId: z.string(),
    count: sourceCountSchema.optional(),
  }),
  leads: z.array(z.object({ id: z.string() })).max(100),
})

type LegacyCreation = {
  creatorId: string
  ownerEmail: string
  insertedAt: string
  cachedCreatedAt: string
}

type LeadEvidence = {
  leadId: number
  currentAssignee?: string
  createdAt: string
  reason:
    | HydrationPendingReason
    | 'notice_conflict'
    | 'initial_assignment'
    | 'creation_conflict'
    | 'creation_receipt'
    | 'legacy_creation'
    | 'creation_unverified'
    | 'existing_enrollment'
    | 'reviewed_exclusion'
    | 'unsupported_source'
  notice: 'active' | 'cleared' | 'expired' | 'none'
  sourceIds: number[]
}

type Unverified = LeadEvidence & {
  channel: 'call' | 'web' | 'other'
  decision: 'alreadyEnrolled' | 'held' | 'excluded'
}
export type VerifiedCandidate = LeadEvidence &
  (
    | {
        decision: 'verifiedWeb'
        channel: 'web'
        allSourceIds: number[]
        initialAssignee: string
        assignmentEventId: string
        reassignment?: HistoricalReassignment
      }
    | {
        decision: 'verifiedCall'
        channel: 'call'
        reason: 'creation_receipt'
        receipt: string
        cachedCreatedAt: string | null
      }
    | {
        decision: 'verifiedCall'
        channel: 'call'
        reason: 'legacy_creation'
        legacy: LegacyCreation
      }
  )
export type Candidate = Unverified | VerifiedCandidate

export class HistoricalLeadError extends Error {
  constructor(
    readonly reason:
      | 'api_cooldown'
      | 'receipt_conflict'
      | 'database_account_mismatch'
      | 'incomplete_enumeration'
      | 'page_mismatch'
      | 'page_limit'
      | 'committed_identity_mismatch'
      | 'committed_job_missing'
      | 'unexpected_commit'
      | 'approval_expired'
      | 'identity_mismatch'
      | 'source_mismatch'
      | 'verification_incomplete'
      | 'concurrent_enrollment'
      | 'unexpected_enrollment'
      | 'unexpected_queue_write',
  ) {
    super(reason)
  }
}

export async function checkCooldown(db: PoolClient) {
  if ((await db.query(`SELECT WHERE ${historicalCooldown}`)).rowCount)
    throw new HistoricalLeadError('api_cooldown')
}

function credentials() {
  const email = z.email().parse(process.env.NUTSHELL_INTEGRATION_EMAIL)
  const apiKey = serverConfig.nutshell.requireApiKey()
  return {
    email,
    apiKey,
    encoded: Buffer.from(`${email}:${apiKey}`).toString('base64'),
  }
}

async function sourcePage({ db, scope, signal }: RunContext, page: number) {
  await checkCooldown(db)
  const query = new URLSearchParams({
    'filter[createdTime]': `${scope.start} TO ${scope.end}`,
    'page[page]': String(page),
    'page[limit]': '100',
    sort: 'age',
  })
  const response = await fetch(`https://app.nutshell.com/rest/leads?${query}`, {
    headers: { Authorization: `Basic ${credentials().encoded}` },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  })
  if (!response.ok) throw new NutshellHttpError(response)
  const { meta, leads } = pageSchema.parse(await response.json())
  if (meta.instanceId !== scope.accountId)
    throw new HistoricalLeadError('source_mismatch')
  return { meta, leads }
}

function reconcileCount(
  expected: number | undefined,
  reported: number | undefined,
) {
  if (expected !== undefined && reported !== undefined && expected !== reported)
    throw new HistoricalLeadError('source_mismatch')
  return sourceCountSchema.parse(expected ?? reported)
}

export async function enumerateHistoricalLeads(context: RunContext) {
  const ids = new Set<number>()
  let expected = context.scope.expectedSourceCount
  for (let page = 0; page <= 100; page++) {
    const { meta, leads } = await sourcePage(context, page)
    expected = reconcileCount(expected, meta.count)
    const before = ids.size
    for (const lead of leads) ids.add(id.parse(parseNumericLeadId(lead.id)))
    if (leads.length < 100) {
      if (ids.size !== expected)
        throw new HistoricalLeadError('incomplete_enumeration')
      return ids
    }
    if (ids.size === before || ids.size > expected)
      throw new HistoricalLeadError('page_mismatch')
  }
  throw new HistoricalLeadError('page_limit')
}

type LocalEvidence = {
  channel: 'web' | 'call' | null
  cached: number | null
  cachedCreationMatches: boolean | null
  legacy: LegacyCreation | null
  notice: Candidate['notice']
  assignee_id: string | null
  assignment_event_id: string | null
  lead_created_at: Date | null
}

async function readLocal(
  { db, scope }: RunContext,
  leadId: number,
  createdAt: string,
) {
  const { legacyDelay, legacyEndExclusive } = backfillPolicy(scope)
  const { rows } = await db.query<LocalEvidence>(
    `SELECT c.channel, l.id AS cached, l.nutshell_created_at AT TIME ZONE 'UTC' = $4::timestamptz AS "cachedCreationMatches",
    CASE WHEN lower(u.email)=lower(l.assignee_email)
      AND l.nutshell_created_at AT TIME ZONE 'UTC' > $4::timestamptz
      AND l.nutshell_created_at <= l.created_at
      AND l.created_at AT TIME ZONE 'UTC' <= $4::timestamptz + $5::interval
      AND l.created_at < $6::timestamp
      AND NOT EXISTS (SELECT FROM lead_tracking_history WHERE lead_id=requested.id)
      AND NOT EXISTS (SELECT FROM lead_tracking_inbox WHERE lead_id=requested.id)
      THEN json_build_object('creatorId',u.id,'ownerEmail',lower(u.email),
        'insertedAt',l.created_at,'cachedCreatedAt',to_char(l.nutshell_created_at,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) END AS legacy,
    n.assignee_id, n.assignment_event_id, n.lead_created_at,
    CASE WHEN n.id IS NOT NULL THEN CASE WHEN n.cleared_at IS NULL THEN 'active' ELSE 'cleared' END
      WHEN EXISTS (SELECT FROM nutshell_webhook_inbox WHERE lead_id = $2 AND event_id = $3 AND origin='cleanup') THEN 'expired'
      ELSE 'none' END AS notice
    FROM (VALUES ($1::int)) AS requested(id)
    LEFT JOIN tracking_candidates c ON c.lead_id=requested.id
    LEFT JOIN nutshell_leads l ON l.nutshell_lead_id=requested.id
    LEFT JOIN "User" u ON u.id=l.created_by_user_id
    LEFT JOIN lead_notifications n ON n.id=$2`,
    [
      leadId,
      `${leadId}-leads`,
      clearedEventId,
      createdAt,
      legacyDelay,
      legacyEndExclusive,
    ],
  )
  return rows[0]
}

function noticeConflicts(
  local: LocalEvidence,
  web: { assigneeId: string; assignmentEventId: string; leadCreatedAt: Date },
) {
  return (
    local.assignee_id &&
    (local.assignee_id !== web.assigneeId ||
      local.assignment_event_id !== web.assignmentEventId ||
      local.lead_created_at?.getTime() !== web.leadCreatedAt.getTime())
  )
}

type AssignmentEvidence = {
  leadId: number
  assignmentEventId: string
  reassignment?: HistoricalReassignment
}

function assignmentEvents({
  assignmentEventId,
  reassignment,
}: AssignmentEvidence) {
  if (!reassignment) return [assignmentEventId]
  if ('replacementEventIds' in reassignment)
    return [assignmentEventId, ...reassignment.replacementEventIds]
  return [
    assignmentEventId,
    reassignment.deletionEventId,
    reassignment.replacementEventId,
  ]
}

async function checkStoredAssignments(
  db: PoolClient,
  owners: Map<string, number>,
) {
  if (!owners.size) return
  const conflict = await db.query(
    `WITH claims AS (SELECT * FROM unnest($1::text[], $2::int[]) AS c(event_id, owner_id))
     SELECT FROM claims c JOIN web_leads w ON w.assignment_event_id=c.event_id WHERE w.lead_id<>c.owner_id
     UNION ALL SELECT FROM claims c JOIN lead_notifications n ON n.assignment_event_id=c.event_id
     WHERE n.id<>c.owner_id::text || '-leads' LIMIT 1`,
    [[...owners.keys()], [...owners.values()]],
  )
  if (conflict.rowCount) throw new HistoricalLeadError('identity_mismatch')
}

export function callEvidence(
  candidate: Extract<VerifiedCandidate, { decision: 'verifiedCall' }>,
) {
  if (candidate.reason === 'legacy_creation') {
    return {
      eventId: `legacy-call:${candidate.leadId}`,
      cachedCreatedAt: candidate.legacy.cachedCreatedAt,
      matches: (local: LocalEvidence) =>
        isDeepStrictEqual(local.legacy, candidate.legacy),
    }
  }
  return {
    eventId: candidate.receipt,
    cachedCreatedAt: candidate.cachedCreatedAt,
    matches: (local: LocalEvidence) =>
      local.cached !== null &&
      local.cachedCreationMatches ===
        (candidate.cachedCreatedAt === null ? null : true),
  }
}

export async function checkEnrollmentEvidence(
  context: RunContext,
  candidate: VerifiedCandidate,
) {
  const { db, assignmentOwners } = context
  const local = await readLocal(context, candidate.leadId, candidate.createdAt)
  if (local.channel) throw new HistoricalLeadError('concurrent_enrollment')
  if (
    candidate.decision === 'verifiedCall' &&
    !callEvidence(candidate).matches(local)
  )
    return 'evidence_changed' as const
  await checkStoredAssignments(db, assignmentOwners)
  if (candidate.decision === 'verifiedWeb') {
    if (
      noticeConflicts(local, {
        assigneeId: candidate.initialAssignee,
        assignmentEventId: candidate.assignmentEventId,
        leadCreatedAt: new Date(candidate.createdAt),
      })
    )
      return 'notice_conflict' as const
  }
  if (local.notice !== candidate.notice) return 'evidence_changed' as const
  return null
}

function checkAssignmentOwner(
  owners: ReadonlyMap<string, number>,
  eventId: string,
  leadId: number,
) {
  const owner = owners.get(eventId)
  if (owner !== undefined && owner !== leadId)
    throw new HistoricalLeadError('identity_mismatch')
}

function registerAssignment(
  assignmentOwners: Map<string, number>,
  evidence: AssignmentEvidence,
) {
  for (const eventId of assignmentEvents(evidence)) {
    checkAssignmentOwner(assignmentOwners, eventId, evidence.leadId)
    assignmentOwners.set(eventId, evidence.leadId)
  }
}

export async function checkAssignmentClaims(
  context: RunContext,
  candidates: Candidate[],
) {
  const { db, scope, assignmentOwners } = context
  for (const candidate of candidates) {
    if ('assignmentEventId' in candidate)
      registerAssignment(assignmentOwners, candidate)
  }
  if (!assignmentOwners.size) return
  const { rows } = await db.query<{ evidence: AssignmentEvidence }>(
    `SELECT evidence FROM historical_lead_runs r
     CROSS JOIN LATERAL jsonb_array_elements(r.manifest::jsonb->'candidates') AS entries(evidence)
     WHERE r.account_id=$1 AND evidence ? 'assignmentEventId'`,
    [scope.accountId],
  )
  for (const { evidence } of rows) {
    for (const eventId of assignmentEvents(evidence))
      checkAssignmentOwner(assignmentOwners, eventId, evidence.leadId)
  }
  await checkStoredAssignments(db, assignmentOwners)
}

const heldWebReasons = new Set<HydrationPendingReason>([
  ...assignmentGaps,
  'evidence_changed',
])

async function verifyWeb(
  context: RunContext,
  candidate: Unverified,
  local: LocalEvidence,
  backfill: BackfillOwner,
): Promise<Candidate> {
  const { db, scope, signal } = context
  const result = await hydrateLead(`${candidate.leadId}-leads`, {
    ...credentials(),
    cutoff: new Date(scope.start),
    expectedSourceIds: candidate.sourceIds,
    backfill,
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    fetcher: async (input, init) => {
      await checkCooldown(db)
      const response = await fetch(input, init)
      if (!response.ok) throw new NutshellHttpError(response)
      if ((await response.clone().json()).meta?.instanceId !== scope.accountId)
        throw new HistoricalLeadError('source_mismatch')
      return response
    },
  })
  if (result.status === 'excluded')
    throw new HistoricalLeadError('source_mismatch')
  const web = result.status === 'eligible' ? result : result.verifiedLead
  if (!web) {
    if (result.status !== 'pending' || !heldWebReasons.has(result.reason))
      throw new HistoricalLeadError('verification_incomplete')
    return { ...candidate, reason: result.reason }
  }
  if (web.leadCreatedAt.toISOString() !== candidate.createdAt)
    throw new HistoricalLeadError('identity_mismatch')
  const verified = {
    ...candidate,
    allSourceIds: candidate.sourceIds,
    sourceIds: web.sourceIds.sort(),
    initialAssignee: web.assigneeId,
    assignmentEventId: web.assignmentEventId,
    ...(web.reassignment && { reassignment: web.reassignment }),
  }
  registerAssignment(context.assignmentOwners, verified)
  await checkStoredAssignments(
    db,
    new Map(
      assignmentEvents(verified).map((eventId) => [eventId, candidate.leadId]),
    ),
  )
  if (noticeConflicts(local, web))
    return { ...verified, reason: 'notice_conflict' }
  return {
    ...verified,
    channel: 'web',
    decision: 'verifiedWeb',
    reason: 'initial_assignment',
  }
}

export async function scopedLead(
  { db, scope, signal }: RunContext,
  leadId: number,
) {
  await checkCooldown(db)
  const response = await nutshellRequest(
    'getLead',
    { leadId },
    credentials().encoded,
    signal,
  )
  const lead = rpcLead.parse(response.result)
  if (response.error || lead.id !== leadId)
    throw new HistoricalLeadError('identity_mismatch')
  const created = new Date(lead.createdTime)
  if (lead.assignee?.entityType !== 'Users') return null
  const rpcOwner = `Users:${lead.assignee.id}`
  const policy = backfillPolicy(scope)
  if (
    !policy.owners.includes(rpcOwner) ||
    created < new Date(scope.start) ||
    created >= new Date(scope.end)
  )
    return null
  return {
    leadId,
    created,
    rpcOwner,
    excluded: policy.mode === 'team' && policy.excludedLeadIds.includes(leadId),
    sourceIds: lead.sources.map((s) => s.id).sort(),
    backfill: { mode: policy.mode, owner: `${lead.assignee.id}-users` },
    callSourceOnly: isDeepStrictEqual(lead.sources, [
      { id: 111, name: 'Call (GPP2)' },
    ]),
    ownerEmail: lead.assignee.emails[0]?.toLowerCase(),
  }
}

function verifyCall(
  candidate: Unverified,
  local: LocalEvidence,
  receipt: Receipt,
): Candidate {
  const original = Date.parse(candidate.createdAt)
  if (
    !local.cached ||
    Date.parse(receipt.createdAt) !== original ||
    local.cachedCreationMatches === false
  )
    return { ...candidate, reason: 'creation_conflict' }
  return {
    ...candidate,
    channel: 'call',
    decision: 'verifiedCall',
    reason: 'creation_receipt',
    receipt: receipt.eventId,
    cachedCreatedAt: local.cachedCreationMatches ? candidate.createdAt : null,
  }
}

export async function classifyHistoricalLead(
  context: RunContext,
  lead: NonNullable<Awaited<ReturnType<typeof scopedLead>>>,
  receipt: Receipt | undefined,
): Promise<Candidate> {
  const { leadId, created, sourceIds } = lead
  const local = await readLocal(context, leadId, created.toISOString())
  const candidate: Unverified = {
    leadId,
    ...(lead.backfill.mode === 'team' && { currentAssignee: lead.rpcOwner }),
    createdAt: created.toISOString(),
    sourceIds,
    notice: local.notice,
    channel: local.cached ? 'call' : 'other',
    decision: 'held',
    reason: 'creation_unverified',
  }
  if (local.channel)
    return {
      ...candidate,
      channel: local.channel,
      decision: 'alreadyEnrolled',
      reason: 'existing_enrollment',
    }
  const hasWebSource = sourceIds.some(isEligibleWebSource)
  if (lead.excluded)
    return {
      ...candidate,
      channel: hasWebSource ? 'web' : candidate.channel,
      decision: 'excluded',
      reason: 'reviewed_exclusion',
    }
  const call = receipt
    ? verifyCall({ ...candidate, channel: 'call' }, local, receipt)
    : null
  if (call?.decision === 'verifiedCall') return call
  if (hasWebSource) {
    return verifyWeb(
      context,
      { ...candidate, channel: 'web' },
      local,
      lead.backfill,
    )
  }
  if (call) return call
  if (
    context.scope.legacyCallIds?.includes(leadId) &&
    local.legacy &&
    local.notice === 'none' &&
    lead.callSourceOnly &&
    lead.ownerEmail === local.legacy.ownerEmail
  )
    return {
      ...candidate,
      decision: 'verifiedCall',
      channel: 'call',
      reason: 'legacy_creation',
      legacy: local.legacy,
    }
  if (local.cached || local.notice !== 'none') return candidate
  return { ...candidate, decision: 'excluded', reason: 'unsupported_source' }
}

export function verifiedReceipts(scope: Scope, receipts: Receipt[]) {
  const proof = new Map(receipts.map((r) => [r.leadId, r]))
  if (
    proof.size !== receipts.length ||
    new Set(receipts.map((r) => r.eventId)).size !== receipts.length ||
    receipts.some((r) => r.accountId !== scope.accountId)
  )
    throw new HistoricalLeadError('receipt_conflict')
  return proof
}

export async function historicalCandidates(
  context: RunContext,
  proof: Map<number, Receipt>,
) {
  const { signal } = context
  const ids = await enumerateHistoricalLeads(context)
  const candidates: Candidate[] = []
  for (const id of [...ids].sort((a, b) => a - b)) {
    signal.throwIfAborted()
    const lead = await scopedLead(context, id)
    if (lead)
      candidates.push(
        await classifyHistoricalLead(context, lead, proof.get(id)),
      )
  }
  await checkAssignmentClaims(context, candidates)
  return { sourceCount: ids.size, candidates }
}
