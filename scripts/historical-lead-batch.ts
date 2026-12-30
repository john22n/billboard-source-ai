import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { DatabaseError, type PoolClient } from 'pg'
import { z } from 'zod'
import { serverConfig } from '../lib/config'
import {
  historicalJobPrefix,
  pauseHistoricalJobs,
} from '../lib/lead-tracking-jobs'
import { NutshellHttpError } from '../lib/nutshell'
import {
  backfillPolicy,
  callEvidence,
  checkCooldown,
  checkEnrollmentEvidence,
  classifyHistoricalLead,
  enumerateHistoricalLeads,
  HistoricalLeadError,
  checkAssignmentClaims,
  scopedLead,
  scopeSchema,
  type verifiedReceipts,
  type Candidate,
  type RunContext,
  type VerifiedCandidate,
} from './historical-lead-candidates'
type Scope = z.infer<typeof scopeSchema>
export type Manifest = {
  scope: Scope
  runId: string
  previewedAt: string
  sourceCount: number
  candidates: Candidate[]
  selectedLeadIds: number[]
  receiptsDigest: string | null
}
export type Result = {
  leadId: number
  at: string
  reason:
    | Candidate['reason']
    | ReturnType<typeof failureReason>
    | 'reconciled_commit'
    | 'outside_scope'
  status: 'enrolled' | 'changed' | 'failed'
}
export type Audit = {
  runId: string
  operator: string
  approval: string
  approvedAt: string
  days: string[]
  failures: {
    leadId?: number
    at: string
    reason: ReturnType<typeof failureReason>
    retryAt?: string
  }[]
  results: Result[]
}
type ApprovedRun = { manifest: Manifest; audit: Audit }
type CommandContext = RunContext & {
  receipts: ReturnType<typeof verifiedReceipts>
  deadline: number
  save: (audit: Audit, status?: 'paused' | 'expired') => Promise<void>
}

export const digestOf = (value: string) =>
  createHash('sha256').update(value).digest('hex')

export function checkTarget(scope: Pick<Scope, 'environment' | 'accountId'>) {
  const target = process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV
  if (
    scope.environment !== process.env.HISTORICAL_LEADS_ENVIRONMENT ||
    (target && target !== scope.environment) ||
    scope.accountId !== serverConfig.emailCapture.accountId
  )
    throw new Error('invalid_scope')
}

export async function lockAccount(db: PoolClient, accountId: string) {
  const locked = await db.query(
    `SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked`,
    [`historical-leads:${accountId}`],
  )
  return locked.rows[0].locked as boolean
}

function selected(candidates: Candidate[]) {
  return [
    ...candidates.filter((c) => c.decision === 'verifiedWeb'),
    ...candidates.filter((c) => c.decision === 'verifiedCall'),
  ]
}

export function selectedLeadIds(candidates: Candidate[]) {
  return selected(candidates).map(({ leadId }) => leadId)
}

function matchesTeamExclusions(manifest: Manifest, ids: number[]) {
  const requiredExclusions = 6
  const expected = new Set(ids)
  const reviewed = manifest.candidates.filter(
    (candidate) => candidate.reason === 'reviewed_exclusion',
  )
  return (
    ids.length === requiredExclusions &&
    expected.size === requiredExclusions &&
    reviewed.length === requiredExclusions &&
    reviewed.every(
      (candidate) =>
        candidate.decision === 'excluded' && candidate.channel === 'web',
    ) &&
    isDeepStrictEqual(
      expected,
      new Set(reviewed.map((candidate) => candidate.leadId)),
    ) &&
    !manifest.selectedLeadIds.some((id) => expected.has(id))
  )
}

export function approvedManifest(
  text: string,
  approval: string,
  receiptsDigest: string | null,
) {
  const manifest: Manifest = JSON.parse(text)
  const scope = scopeSchema.parse(manifest.scope)
  const policy = backfillPolicy(scope)
  checkTarget(scope)
  z.uuid().parse(manifest.runId)
  if (
    digestOf(text) !== approval ||
    manifest.receiptsDigest !== receiptsDigest ||
    !isDeepStrictEqual(scope, manifest.scope) ||
    (policy.mode === 'team' &&
      !matchesTeamExclusions(manifest, policy.excludedLeadIds)) ||
    !isDeepStrictEqual(
      manifest.selectedLeadIds,
      selectedLeadIds(manifest.candidates),
    )
  )
    throw new Error('approval_mismatch')
  return manifest
}

export async function checkDatabaseAccount(db: PoolClient, accountId: string) {
  const other = await db.query(
    'SELECT FROM lead_records WHERE account_id <> $1 LIMIT 1',
    [accountId],
  )
  if (other.rowCount) throw new HistoricalLeadError('database_account_mismatch')
}

function trackingJob(candidate: VerifiedCandidate, runId: string) {
  const key = `${historicalJobPrefix}${runId}:${candidate.leadId}`
  if (candidate.decision === 'verifiedWeb')
    return { key, eventId: candidate.assignmentEventId }
  const { eventId, cachedCreatedAt } = callEvidence(candidate)
  return { key, eventId, cachedCreatedAt }
}

async function enroll(
  context: CommandContext,
  candidate: VerifiedCandidate,
  { manifest, audit }: ApprovedRun,
) {
  const { db, signal } = context
  const { key, eventId, cachedCreatedAt } = trackingJob(
    candidate,
    manifest.runId,
  )
  await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE')
  try {
    await db.query(`SET LOCAL lock_timeout='1s'`)
    await checkDatabaseAccount(db, manifest.scope.accountId)
    await checkCooldown(db)
    const changed = await checkEnrollmentEvidence(context, candidate)
    if (changed) {
      await db.query('ROLLBACK')
      return changed
    }
    signal.throwIfAborted()
    const saved =
      candidate.decision === 'verifiedCall'
        ? await db.query(
            `UPDATE nutshell_leads SET platform_created_at=$2
      WHERE nutshell_lead_id=$1 AND platform_created_at IS NULL
        AND nutshell_created_at AT TIME ZONE 'UTC' IS NOT DISTINCT FROM $3::timestamptz`,
            [candidate.leadId, candidate.createdAt, cachedCreatedAt],
          )
        : await db.query(
            `INSERT INTO web_leads(lead_id,created_at,event_id,source_ids,initial_assignee,assignment_event_id)
        VALUES ($1,$2,$3,$4,$5,$6)`,
            [
              candidate.leadId,
              candidate.createdAt,
              key,
              candidate.sourceIds,
              candidate.initialAssignee,
              candidate.assignmentEventId,
            ],
          )
    if (saved.rowCount !== 1)
      throw new HistoricalLeadError('unexpected_enrollment')
    const job = await db.query(
      `INSERT INTO lead_tracking_inbox(key,lead_id,event_id) VALUES($1,$2,$3)`,
      [key, candidate.leadId, eventId],
    )
    if (job.rowCount !== 1)
      throw new HistoricalLeadError('unexpected_queue_write')
    const result: Result = {
      leadId: candidate.leadId,
      status: 'enrolled',
      reason: candidate.reason,
      at: new Date().toISOString(),
    }
    await context.save({ ...audit, results: [...audit.results, result] })
    signal.throwIfAborted()
    requireActiveApproval(context)
    await db.query('COMMIT')
    audit.results.push(result)
    return null
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  }
}

async function committed(
  db: PoolClient,
  candidate: VerifiedCandidate,
  runId: string,
) {
  const { key, eventId } = trackingJob(candidate, runId)
  const job = (
    await db.query(
      `SELECT i.lead_id,t.channel,t.created_at,i.event_id FROM lead_tracking_inbox i
      LEFT JOIN tracking_candidates t USING(lead_id) WHERE i.key=$1`,
      [key],
    )
  ).rows[0]
  if (!job) return false
  if (
    job.lead_id !== candidate.leadId ||
    job.channel !== candidate.channel ||
    job.created_at.toISOString() !== candidate.createdAt ||
    job.event_id !== eventId
  )
    throw new HistoricalLeadError('committed_identity_mismatch')
  return true
}

function recordResult(
  audit: Audit,
  leadId: number,
  status: Result['status'],
  reason: Result['reason'],
) {
  audit.results.push({ leadId, status, reason, at: new Date().toISOString() })
}

async function reconcileCandidate(
  db: PoolClient,
  { manifest, audit }: ApprovedRun,
  candidate: VerifiedCandidate,
) {
  const status = audit.results.findLast(
    (result) => result.leadId === candidate.leadId,
  )?.status
  if (await committed(db, candidate, manifest.runId)) {
    if (status === 'changed') throw new HistoricalLeadError('unexpected_commit')
    if (status !== 'enrolled')
      recordResult(audit, candidate.leadId, 'enrolled', 'reconciled_commit')
    return 'enrolled'
  }
  if (status === 'enrolled')
    throw new HistoricalLeadError('committed_job_missing')
  return status === 'changed' ? 'held' : 'unfinished'
}

function requireActiveApproval(context: CommandContext) {
  if (Date.now() >= context.deadline)
    throw new HistoricalLeadError('approval_expired')
}

function databaseFailure(code = '') {
  if (code.startsWith('23')) return 'constraint_violation'
  if (code === '40001') return 'serialization_failure'
  if (code === '55P03') return 'lock_timeout'
  return 'database_failure'
}

function failureReason(error: unknown) {
  if (!(error instanceof Error)) return 'operation_failed'
  if (error.name === 'AbortError') return 'cancelled'
  if (error.name === 'TimeoutError') return 'provider_timeout'
  if (error instanceof DatabaseError) return databaseFailure(error.code)
  if (error instanceof NutshellHttpError)
    return error.status === 429 ? 'provider_throttled' : 'provider_unavailable'
  if (error instanceof z.ZodError) return 'invalid_source_data'
  return error instanceof HistoricalLeadError
    ? error.reason
    : 'operation_failed'
}

async function revalidate(
  context: CommandContext,
  candidate: VerifiedCandidate,
) {
  const lead = await scopedLead(context, candidate.leadId)
  if (!lead) return 'outside_scope'
  if (
    lead.backfill.mode === 'team' &&
    lead.rpcOwner !== candidate.currentAssignee
  )
    return 'evidence_changed'
  const fresh = await classifyHistoricalLead(
    context,
    lead,
    context.receipts.get(candidate.leadId),
  )
  if (fresh.decision !== 'verifiedWeb' && fresh.decision !== 'verifiedCall')
    return fresh.reason
  return isDeepStrictEqual(candidate, fresh) ? null : 'evidence_changed'
}

async function persistFailure(
  context: CommandContext,
  { audit }: ApprovedRun,
  error: unknown,
  leadId?: number,
) {
  const failure: Audit['failures'][number] = {
    leadId,
    reason: failureReason(error),
    at: new Date().toISOString(),
    retryAt: error instanceof NutshellHttpError ? error.retryAt : undefined,
  }
  audit.failures.push(failure)
  const previous = audit.results.findLast((result) => result.leadId === leadId)
  if (leadId !== undefined && (!previous || previous.status === 'failed'))
    audit.results.push({ ...failure, leadId, status: 'failed' })
  try {
    if (failure.retryAt) {
      await pauseHistoricalJobs(context.db, failure.retryAt)
    }
  } finally {
    await context.save(audit, failureStatus(failure, context.signal))
  }
}

function failureStatus(
  failure: Audit['failures'][number],
  signal: AbortSignal,
) {
  if (failure.retryAt || failure.reason === 'api_cooldown' || signal.aborted)
    return
  return failure.reason === 'approval_expired' ? 'expired' : 'paused'
}

async function remainingInScope(
  context: CommandContext,
  { audit }: ApprovedRun,
  unfinished: VerifiedCandidate[],
) {
  if (!unfinished.length) return []
  requireActiveApproval(context)
  const ids = await enumerateHistoricalLeads(context)
  const missing = unfinished.filter(({ leadId }) => !ids.has(leadId))
  if (missing.length) {
    for (const { leadId } of missing)
      recordResult(audit, leadId, 'changed', 'outside_scope')
    await context.save(audit)
  }
  return unfinished.filter(({ leadId }) => ids.has(leadId))
}

async function preflight(context: CommandContext, run: ApprovedRun) {
  const { db, signal, scope } = context
  const { manifest, audit } = run
  let checkingLeadId: number | undefined
  try {
    await checkDatabaseAccount(db, scope.accountId)
    await checkAssignmentClaims(context, manifest.candidates)
    const prior = audit.results.length
    const unfinished: VerifiedCandidate[] = []
    const { dailyLimit } = backfillPolicy(scope)
    for (const candidate of selected(manifest.candidates)) {
      if (unfinished.length === dailyLimit) break
      checkingLeadId = candidate.leadId
      if ((await reconcileCandidate(db, run, candidate)) === 'unfinished')
        unfinished.push(candidate)
    }
    checkingLeadId = undefined
    if (prior !== audit.results.length) await context.save(audit)
    const ready: VerifiedCandidate[] = []
    for (const candidate of await remainingInScope(context, run, unfinished)) {
      signal.throwIfAborted()
      requireActiveApproval(context)
      checkingLeadId = candidate.leadId
      const reason = await revalidate(context, candidate)
      checkingLeadId = undefined
      if (reason) {
        recordResult(audit, candidate.leadId, 'changed', reason)
        await context.save(audit)
      } else ready.push(candidate)
    }
    return ready
  } catch (error) {
    await persistFailure(context, run, error, checkingLeadId)
    throw error
  }
}

export async function runBatch(context: CommandContext, run: ApprovedRun) {
  const { signal } = context
  const { audit, manifest } = run
  const ready = await preflight(context, run)
  for (const candidate of ready) {
    if (signal.aborted) break
    try {
      const changed = await revalidate(context, candidate)
      requireActiveApproval(context)
      const reason = changed ?? (await enroll(context, candidate, run))
      if (!reason) continue
      recordResult(audit, candidate.leadId, 'changed', reason)
    } catch (error) {
      await persistFailure(context, run, error, candidate.leadId)
      break
    }
    await context.save(audit)
  }
}
