import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { DatabaseError, type PoolClient } from 'pg'
import { z } from 'zod'
import { closeDb, getPgPool } from '../db'
import { serverConfig } from '../lib/config'
import {
  historicalJobPrefix,
  pauseHistoricalJobs,
} from '../lib/lead-tracking-jobs'
import { NutshellHttpError } from '../lib/nutshell'
import {
  checkCooldown,
  checkEnrollmentEvidence,
  classifyHistoricalLead,
  enumerateHistoricalLeads,
  historicalCandidates,
  HistoricalLeadError,
  receiptSchema,
  registerAssignment,
  scopeSchema,
  verifiedReceipts,
  type Candidate,
  type RunContext,
  type VerifiedCandidate,
} from './historical-lead-candidates'
import { retainedEvidence } from './historical-lead-evidence'
import { dailySchedule, reserveDailyBatch } from './historical-lead-schedule'

type Scope = z.infer<typeof scopeSchema>
type Manifest = {
  scope: Scope
  runId: string
  previewedAt: string
  sourceCount: number
  candidates: Candidate[]
  selectedLeadIds: number[]
  receiptsDigest: string | null
}
type Result = {
  leadId: number
  at: string
  reason:
    | Candidate['reason']
    | ReturnType<typeof failureReason>
    | 'reconciled_commit'
    | 'outside_scope'
  status: 'enrolled' | 'changed' | 'failed'
}
type Audit = {
  runId: string
  operator: string
  approval: string | null
  approvedAt: string | null
  schedule?: z.infer<typeof dailySchedule>
  failures: {
    leadId?: number
    at: string
    reason: ReturnType<typeof failureReason>
    retryAt?: string
  }[]
  results: Result[]
}
const privateWrite = { mode: 0o600, flag: 'wx', flush: true }
const digestOf = (value: string) =>
  createHash('sha256').update(value).digest('hex')

async function restrictedFile(path: string) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.mode & 0o077)
    throw new Error('restricted_file_required')
  return readFile(path, 'utf8')
}

async function readScope(file: string, apply: boolean) {
  const scope = scopeSchema.parse(JSON.parse(await restrictedFile(file)))
  const target = process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV
  if (
    scope.environment !== process.env.HISTORICAL_LEADS_ENVIRONMENT ||
    (target && target !== scope.environment) ||
    scope.accountId !== serverConfig.emailCapture.accountId ||
    (scope.inventory && apply)
  )
    throw new Error('invalid_scope')
  return scope
}

async function readReceipts(file?: string) {
  if (!file) return { receipts: [], receiptsDigest: null }
  const text = await restrictedFile(file)
  const receiptsDigest = digestOf(text)
  if (receiptsDigest !== process.env.HISTORICAL_LEADS_RECEIPTS_SHA256)
    throw new Error('receipt_mismatch')
  return {
    receipts: z.array(receiptSchema).parse(JSON.parse(text)),
    receiptsDigest,
  }
}

async function requirePrivateDirectory(directory: string, checkout: string) {
  const location = await realpath(directory)
  if (location === checkout || location.startsWith(checkout + sep))
    throw new Error('outside_checkout_required')
  const dir = await lstat(directory)
  if (!dir.isDirectory() || dir.mode & 0o077)
    throw new Error('restricted_directory_required')
}

function commandArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      scope: { type: 'string' },
      manifest: { type: 'string' },
      receipts: { type: 'string' },
      apply: { type: 'boolean' },
      schedule: { type: 'boolean' },
      daily: { type: 'boolean' },
      approve: { type: 'string' },
    },
  })
  if (
    !values.scope ||
    !values.manifest ||
    [values.apply, values.daily, values.schedule].filter(Boolean).length > 1 ||
    Boolean(values.apply || values.schedule) !== (values.approve !== undefined)
  )
    throw new Error('invalid_options')
  return { ...values, scope: values.scope, manifest: values.manifest }
}

async function options(args: string[]) {
  const values = commandArgs(args)
  const path = resolve(values.manifest)
  const state = resolve(
    z.string().min(1).parse(process.env.HISTORICAL_LEADS_STATE_DIR),
  )
  const checkout = await realpath(
    fileURLToPath(new URL('../', import.meta.url)),
  )
  const directories = new Set([
    dirname(path),
    state,
    dirname(resolve(values.scope)),
  ])
  if (values.receipts) directories.add(dirname(resolve(values.receipts)))
  for (const directory of directories)
    await requirePrivateDirectory(directory, checkout)
  const scope = await readScope(resolve(values.scope), Boolean(values.apply))
  if (scope.daily ? values.apply : values.schedule || values.daily)
    throw new Error('invalid_scope')
  const { receipts, receiptsDigest } = await readReceipts(
    values.receipts && resolve(values.receipts),
  )
  const accountPath = resolve(state, digestOf(scope.accountId))
  return {
    path,
    accountPath,
    cooldownPath: `${accountPath}.cooldown`,
    daily: values.daily,
    schedule: values.schedule,
    preview: !values.apply && !values.daily && !values.schedule,
    scope,
    receipts: verifiedReceipts(scope, receipts),
    receiptsDigest,
    approval: values.approve,
  }
}

type Options = Awaited<ReturnType<typeof options>>
type CommandContext = RunContext & Options & { deadline?: number }
function selected(manifest: Pick<Manifest, 'scope' | 'candidates'>) {
  return manifest.candidates
    .filter(
      (candidate) =>
        candidate.decision === 'verifiedWeb' ||
        candidate.decision === 'verifiedCall',
    )
    .slice(0, manifest.scope.daily ? undefined : manifest.scope.limit)
}

function selectedLeadIds(manifest: Pick<Manifest, 'scope' | 'candidates'>) {
  return selected(manifest).map(({ leadId }) => leadId)
}

async function checkDatabaseAccount(db: PoolClient, accountId: string) {
  const other = await db.query(
    'SELECT FROM lead_records WHERE account_id <> $1 LIMIT 1',
    [accountId],
  )
  if (other.rowCount) throw new HistoricalLeadError('database_account_mismatch')
}

async function preview(context: CommandContext) {
  const { db, scope, receipts, receiptsDigest, path } = context
  await checkDatabaseAccount(db, scope.accountId)
  const decisions = await historicalCandidates(context, receipts)
  const manifest: Manifest = {
    scope,
    runId: randomUUID(),
    previewedAt: new Date().toISOString(),
    receiptsDigest,
    selectedLeadIds: selectedLeadIds({
      scope,
      candidates: decisions.candidates,
    }),
    ...decisions,
  }
  const text = JSON.stringify(manifest)
  const digest = digestOf(text)
  await writeFile(path, text, privateWrite)
  await writeFile(
    `${path}.audit`,
    JSON.stringify({
      runId: manifest.runId,
      operator: scope.operator,
      approval: null,
      approvedAt: null,
      failures: [],
      results: [],
    }),
    privateWrite,
  )
  return { manifest, digest, results: [] as Result[], schedule: undefined }
}

async function replacePrivateFile(path: string, value: object | string) {
  const temp = `${path}.${randomUUID()}`
  await writeFile(temp, JSON.stringify(value), privateWrite)
  await rename(temp, path)
}

async function reserveAccount(db: PoolClient, opts: Options) {
  const locked = await db.query(
    `SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked`,
    [`historical-leads:${opts.scope.accountId}`],
  )
  if (!locked.rows[0].locked) throw new Error('run_busy')
  try {
    const retryAt = JSON.parse(await restrictedFile(opts.cooldownPath))
    const deadline = Date.parse(retryAt)
    if (!Number.isFinite(deadline) || deadline > Date.now())
      throw new HistoricalLeadError('api_cooldown')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error
  }
}

async function saveCooldown(db: PoolClient, opts: Options, error: unknown) {
  if (!(error instanceof NutshellHttpError && error.retryAt)) return
  try {
    await replacePrivateFile(opts.cooldownPath, error.retryAt)
  } finally {
    if (!opts.preview) await pauseHistoricalJobs(db, error.retryAt)
  }
}

function trackingJob(candidate: VerifiedCandidate, runId: string) {
  return {
    key: `${historicalJobPrefix}${runId}:${candidate.leadId}`,
    eventId:
      candidate.decision === 'verifiedCall'
        ? candidate.receipt
        : candidate.assignmentEventId,
  }
}

async function enroll(
  context: CommandContext,
  candidate: VerifiedCandidate,
  manifest: Manifest,
) {
  const { db, signal } = context
  const { key, eventId } = trackingJob(candidate, manifest.runId)
  await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE')
  try {
    await db.query(`SET LOCAL lock_timeout='1s'`)
    await checkDatabaseAccount(db, manifest.scope.accountId)
    await checkCooldown(db)
    const changed = await checkEnrollmentEvidence(db, candidate)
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
            [candidate.leadId, candidate.createdAt, candidate.cachedCreatedAt],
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
    signal.throwIfAborted()
    requireActiveApproval(context, manifest)
    await db.query('COMMIT')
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

type ApprovedRun = Awaited<ReturnType<typeof approvedRun>>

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

async function approvedManifest(opts: Options) {
  const text = await restrictedFile(opts.path)
  const digest = digestOf(text)
  const manifest: Manifest = JSON.parse(text)
  if (
    (!opts.daily && digest !== opts.approval) ||
    !isDeepStrictEqual(opts.scope, manifest.scope) ||
    !isDeepStrictEqual(manifest.selectedLeadIds, selectedLeadIds(manifest)) ||
    opts.receiptsDigest !== manifest.receiptsDigest
  )
    throw new Error('approval_mismatch')
  z.uuid().parse(manifest.runId)
  return { manifest, digest }
}

async function approvedRun(opts: Options) {
  const { manifest, digest } = await approvedManifest(opts)
  const { runId, scope } = manifest
  const path = `${opts.path}.audit`
  const audit: Audit = JSON.parse(await restrictedFile(path))
  const permittedApprovals = opts.daily ? [digest] : [null, digest]
  if (
    audit.runId !== runId ||
    audit.operator !== scope.operator ||
    !permittedApprovals.includes(audit.approval)
  )
    throw new Error('audit_mismatch')
  audit.failures ??= []
  const retryAt = audit.failures.at(-1)?.retryAt
  if (retryAt && Date.parse(retryAt) > Date.now())
    throw new HistoricalLeadError('api_cooldown')
  return { audit, manifest, path, digest }
}

function requireFreshPreview(manifest: Manifest) {
  const age = Date.now() - Date.parse(manifest.previewedAt)
  if (!Number.isFinite(age) || age < 0 || age > 86400000)
    throw new HistoricalLeadError('approval_expired')
}

function requireActiveApproval(context: CommandContext, manifest: Manifest) {
  if (!context.daily) return requireFreshPreview(manifest)
  if (!context.deadline || Date.now() >= context.deadline)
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

function changeReason(
  approved: VerifiedCandidate,
  current: Candidate | null | undefined,
) {
  if (!current) return 'outside_scope'
  if (current.decision !== approved.decision) return current.reason
  if (!isDeepStrictEqual(approved, current)) return 'evidence_changed'
  return null
}

async function revalidate(
  context: CommandContext,
  candidate: VerifiedCandidate,
) {
  const fresh = await classifyHistoricalLead(
    context,
    candidate.leadId,
    context.receipts.get(candidate.leadId),
  )
  return changeReason(candidate, fresh)
}

async function persistFailure(
  context: CommandContext,
  { audit, path }: ApprovedRun,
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
  if (audit.schedule && !failure.retryAt && failure.reason !== 'api_cooldown')
    audit.schedule.status =
      failure.reason === 'approval_expired' ? 'expired' : 'paused'
  const previous = audit.results.findLast((result) => result.leadId === leadId)
  if (leadId !== undefined && (!previous || previous.status === 'failed'))
    audit.results.push({ ...failure, leadId, status: 'failed' })
  try {
    await saveCooldown(context.db, context, error)
  } finally {
    await replacePrivateFile(path, audit)
  }
}

async function remainingInScope(
  context: CommandContext,
  { manifest, audit, path }: ApprovedRun,
  unfinished: VerifiedCandidate[],
) {
  if (!unfinished.length) return []
  requireActiveApproval(context, manifest)
  const ids = await enumerateHistoricalLeads(context)
  const missing = unfinished.filter(({ leadId }) => !ids.has(leadId))
  if (missing.length) {
    for (const { leadId } of missing)
      recordResult(audit, leadId, 'changed', 'outside_scope')
    await replacePrivateFile(path, audit)
  }
  return unfinished.filter(({ leadId }) => ids.has(leadId))
}

async function preflight(context: CommandContext, run: ApprovedRun) {
  const { db, signal, scope } = context
  const { manifest, audit, digest, path } = run
  let checkingLeadId: number | undefined
  try {
    if (audit.approval === null) {
      requireFreshPreview(manifest)
      audit.approval = digest
      audit.approvedAt = new Date().toISOString()
      await replacePrivateFile(path, audit)
    }
    await checkDatabaseAccount(db, scope.accountId)
    const prior = audit.results.length
    const unfinished: VerifiedCandidate[] = []
    for (const candidate of selected(manifest)) {
      if (unfinished.length === scope.limit) break
      checkingLeadId = candidate.leadId
      if ((await reconcileCandidate(db, run, candidate)) === 'unfinished')
        unfinished.push(candidate)
    }
    checkingLeadId = undefined
    if (prior !== audit.results.length) await replacePrivateFile(path, audit)
    const ready: VerifiedCandidate[] = []
    for (const candidate of await remainingInScope(context, run, unfinished)) {
      signal.throwIfAborted()
      requireActiveApproval(context, manifest)
      checkingLeadId = candidate.leadId
      const reason = await revalidate(context, candidate)
      checkingLeadId = undefined
      if (reason) {
        recordResult(audit, candidate.leadId, 'changed', reason)
        await replacePrivateFile(path, audit)
      } else ready.push(candidate)
    }
    return ready
  } catch (error) {
    await persistFailure(context, run, error, checkingLeadId)
    throw error
  }
}

async function runBatch(context: CommandContext, run: ApprovedRun) {
  const { signal } = context
  const { audit, manifest, path } = run
  for (const candidate of manifest.candidates) {
    if (candidate.decision === 'verifiedWeb')
      registerAssignment(context, candidate.assignmentEventId, candidate.leadId)
  }
  const ready = await preflight(context, run)
  for (const candidate of ready) {
    if (signal.aborted) break
    try {
      const changed = await revalidate(context, candidate)
      requireActiveApproval(context, manifest)
      const reason = changed ?? (await enroll(context, candidate, manifest))
      recordResult(
        audit,
        candidate.leadId,
        reason ? 'changed' : 'enrolled',
        reason ?? candidate.reason,
      )
    } catch (error) {
      await persistFailure(context, run, error, candidate.leadId)
      break
    }
    await replacePrivateFile(path, audit)
  }
}

async function beginSchedule(
  context: CommandContext,
  { manifest, audit, digest, path }: ApprovedRun,
) {
  if (context.schedule) {
    if (audit.approval !== null || audit.schedule)
      throw new Error('already_approved')
    requireFreshPreview(manifest)
    await checkDatabaseAccount(context.db, manifest.scope.accountId)
    audit.approval = digest
    audit.approvedAt = new Date(Date.now()).toISOString()
    audit.schedule = {
      status: manifest.selectedLeadIds.length ? 'scheduled' : 'completed',
      days: [],
    }
    await replacePrivateFile(path, audit)
    return false
  }
  audit.schedule = dailySchedule.parse(audit.schedule)
  const previous = audit.schedule.status
  const deadline = await reserveDailyBatch(
    audit.schedule,
    audit.approvedAt,
    context.accountPath,
  )
  if (deadline || previous !== audit.schedule.status)
    await replacePrivateFile(path, audit)
  if (!deadline) return false
  context.deadline = deadline
  return true
}

async function apply(context: CommandContext) {
  const run = await approvedRun(context)
  const { manifest, digest, audit, path } = run
  if (!manifest.scope.daily || (await beginSchedule(context, run))) {
    await runBatch(context, run)
    if (audit.schedule?.status === 'scheduled') {
      const finished = new Set(
        audit.results.filter((r) => r.status !== 'failed').map((r) => r.leadId),
      )
      if (manifest.selectedLeadIds.every((id) => finished.has(id))) {
        audit.schedule.status = 'completed'
        await replacePrivateFile(path, audit)
      }
    }
  }
  return {
    manifest,
    digest,
    results: audit.results,
    schedule: audit.schedule?.status,
  }
}

function counts(candidates: Candidate[], latest: Map<number, Result>) {
  const totals = {
    alreadyEnrolled: 0,
    verifiedCall: 0,
    verifiedWeb: 0,
    excluded: 0,
    held: 0,
    newlyEnrolled: 0,
    failed: 0,
  }
  const reasons: Partial<Record<Result['reason'], number>> = {}
  for (const candidate of candidates) {
    const result = latest.get(candidate.leadId)
    const status = result?.status
    const reason = result?.reason ?? candidate.reason
    reasons[reason] = (reasons[reason] ?? 0) + 1
    if (status === 'enrolled') totals.newlyEnrolled++
    else if (status === 'changed') totals.held++
    else if (status === 'failed') totals.failed++
    else totals[candidate.decision]++
  }
  return { ...totals, reasons }
}

export async function backfillHistoricalLeads(
  args = process.argv.slice(2),
  signal = new AbortController().signal,
) {
  const opts = await options(args)
  const db = await (await getPgPool()).connect()
  try {
    await reserveAccount(db, opts)
    const { manifest, digest, results, schedule } = await (
      opts.preview ? preview : apply
    )({ ...opts, db, signal, assignmentOwners: new Map() })
    const { runId, candidates, sourceCount } = manifest
    const latest = new Map(results.map((result) => [result.leadId, result]))
    const batch = selected(manifest)
    const enrolledLeadIds = batch
      .filter(({ leadId }) => latest.get(leadId)?.status === 'enrolled')
      .map(({ leadId }) => leadId)
    const retained = await retainedEvidence(
      db,
      opts.scope.accountId,
      enrolledLeadIds,
    )
    const controls = candidates
      .filter(({ decision }) => decision === 'alreadyEnrolled')
      .map(({ leadId }) => leadId)
    const report = {
      ...(schedule ? { schedule } : {}),
      sourceCount,
      previewed: candidates.length,
      selected: batch.length,
      ...counts(candidates, latest),
      channels: Object.fromEntries(
        ['web', 'call', 'other'].map((channel) => [
          channel,
          counts(
            candidates.filter((candidate) => candidate.channel === channel),
            latest,
          ),
        ]),
      ),
      controls: await retainedEvidence(db, opts.scope.accountId, controls),
      ...retained,
      unfinished: batch.filter(({ leadId }) => {
        const status = latest.get(leadId)?.status
        return status === undefined || status === 'failed'
      }).length,
    }
    if (opts.daily && schedule) {
      const suffix = schedule === 'scheduled' ? 'progress' : 'stopped'
      await replacePrivateFile(`${opts.path}.${suffix}`, {
        runId,
        digest,
        report,
      })
    }
    return { runId, digest, enrolledLeadIds, report }
  } catch (error) {
    if (opts.preview) await saveCooldown(db, opts, error)
    throw error
  } finally {
    try {
      await db.query('SELECT pg_advisory_unlock_all()')
    } finally {
      db.release(true)
    }
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  process.once('SIGTERM', () => controller.abort())
  backfillHistoricalLeads(process.argv.slice(2), controller.signal)
    .then(({ report, digest }) => {
      console.log(JSON.stringify({ digest, report }))
      if (controller.signal.aborted || report.failed) process.exitCode = 1
    })
    .finally(closeDb)
    .catch(() => {
      console.error(
        'Historical lead operation stopped. Verify private scope, approval, audit and provider availability.',
      )
      process.exitCode = 1
    })
}
