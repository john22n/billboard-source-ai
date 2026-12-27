import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { DatabaseError, type PoolClient } from 'pg'
import { z } from 'zod'
import { closeDb, getPgPool } from '../db'
import { serverConfig } from '../lib/config'
import { historicalJobPrefix } from '../lib/lead-tracking-jobs'
import { NutshellHttpError } from '../lib/nutshell'
import {
  checkCooldown,
  classifyHistoricalLead,
  enumerateHistoricalLeads,
  historicalCandidates,
  HistoricalLeadError,
  receiptSchema,
  scopeSchema,
  verifiedReceipts,
  type Candidate,
  type VerifiedCandidate,
} from './historical-lead-candidates'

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
  reason: string
  status: 'enrolled' | 'changed' | 'failed'
}
type Audit = {
  runId: string
  operator: string
  approval: string | null
  approvedAt: string | null
  failures: { at: string; reason: string; retryAt?: string }[]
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
  const scope = scopeSchema.parse(JSON.parse(await readFile(file, 'utf8')))
  if (
    scope.environment !== process.env.HISTORICAL_LEADS_ENVIRONMENT ||
    (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== scope.environment) ||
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

async function options(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      scope: { type: 'string' },
      manifest: { type: 'string' },
      receipts: { type: 'string' },
      apply: { type: 'boolean' },
      approve: { type: 'string' },
    },
  })
  if (
    !values.scope ||
    !values.manifest ||
    Boolean(values.apply) !== (values.approve !== undefined)
  )
    throw new Error('invalid_options')
  const scope = await readScope(values.scope, Boolean(values.apply))
  const path = resolve(values.manifest)
  const state = z.string().min(1).parse(process.env.HISTORICAL_LEADS_STATE_DIR)
  for (const directory of [dirname(path), state]) {
    const dir = await lstat(directory)
    if (!dir.isDirectory() || dir.mode & 0o077)
      throw new Error('restricted_directory_required')
  }
  const { receipts, receiptsDigest } = await readReceipts(values.receipts)
  return {
    path,
    cooldownPath: resolve(state, `${digestOf(scope.accountId)}.cooldown`),
    scope,
    receipts: verifiedReceipts(scope, receipts),
    receiptsDigest,
    approval: values.approve,
  }
}

type Options = Awaited<ReturnType<typeof options>>
function selected(m: Pick<Manifest, 'scope' | 'candidates'>) {
  return m.candidates
    .filter(
      (c) => c.decision === 'verifiedWeb' || c.decision === 'verifiedCall',
    )
    .slice(0, m.scope.limit)
}

async function checkDatabaseAccount(db: PoolClient, accountId: string) {
  const other = await db.query(
    'SELECT FROM lead_records WHERE account_id <> $1 LIMIT 1',
    [accountId],
  )
  if (other.rowCount) throw new HistoricalLeadError('database_account_mismatch')
}

async function preview(db: PoolClient, opts: Options, signal: AbortSignal) {
  const { scope, receipts, receiptsDigest, path } = opts
  await checkDatabaseAccount(db, scope.accountId)
  const decisions = await historicalCandidates(db, scope, receipts, signal)
  const manifest: Manifest = {
    scope,
    runId: randomUUID(),
    previewedAt: new Date().toISOString(),
    receiptsDigest,
    selectedLeadIds: selected({ scope, candidates: decisions.candidates }).map(
      (c) => c.leadId,
    ),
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
  return { manifest, digest, results: [] as Result[] }
}

async function replacePrivateFile(path: string, value: Audit | string) {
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

async function saveCooldown(opts: Options, error: unknown) {
  if (error instanceof NutshellHttpError && error.retryAt)
    await replacePrivateFile(opts.cooldownPath, error.retryAt)
}

function trackingJob(c: VerifiedCandidate, runId: string) {
  return {
    key: `${historicalJobPrefix}${runId}:${c.leadId}`,
    eventId: c.decision === 'verifiedCall' ? c.receipt : c.assignmentEventId,
  }
}

async function enroll(
  db: PoolClient,
  c: VerifiedCandidate,
  manifest: Manifest,
  signal: AbortSignal,
) {
  const { key, eventId } = trackingJob(c, manifest.runId)
  await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE')
  try {
    await db.query(`SET LOCAL lock_timeout='1s'`)
    await checkDatabaseAccount(db, manifest.scope.accountId)
    await checkCooldown(db)
    const previous = await db.query(
      'SELECT FROM tracking_candidates WHERE lead_id=$1',
      [c.leadId],
    )
    if (previous.rowCount)
      throw new HistoricalLeadError('concurrent_enrollment')
    signal.throwIfAborted()
    const saved =
      c.decision === 'verifiedCall'
        ? await db.query(
            `UPDATE nutshell_leads SET platform_created_at=$2
      WHERE nutshell_lead_id=$1 AND platform_created_at IS NULL AND (nutshell_created_at IS NULL OR nutshell_created_at AT TIME ZONE 'UTC'=$2::timestamptz)`,
            [c.leadId, c.createdAt],
          )
        : await db.query(
            `INSERT INTO web_leads(lead_id,created_at,event_id,source_ids,initial_assignee,assignment_event_id)
        VALUES ($1,$2,$3,$4,$5,$6)`,
            [
              c.leadId,
              c.createdAt,
              key,
              c.sourceIds,
              c.initialAssignee,
              c.assignmentEventId,
            ],
          )
    if (saved.rowCount !== 1)
      throw new HistoricalLeadError('unexpected_enrollment')
    const job = await db.query(
      `INSERT INTO lead_tracking_inbox(key,lead_id,event_id) VALUES($1,$2,$3)`,
      [key, c.leadId, eventId],
    )
    if (job.rowCount !== 1)
      throw new HistoricalLeadError('unexpected_queue_write')
    signal.throwIfAborted()
    await db.query('COMMIT')
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  }
}

async function committed(db: PoolClient, c: VerifiedCandidate, runId: string) {
  const { key, eventId } = trackingJob(c, runId)
  const job = (
    await db.query(
      `SELECT i.lead_id,t.channel,t.created_at,i.event_id FROM lead_tracking_inbox i
      LEFT JOIN tracking_candidates t USING(lead_id) WHERE i.key=$1`,
      [key],
    )
  ).rows[0]
  if (!job) return false
  if (
    job.lead_id !== c.leadId ||
    job.channel !== c.channel ||
    job.created_at.toISOString() !== c.createdAt ||
    job.event_id !== eventId
  )
    throw new HistoricalLeadError('committed_identity_mismatch')
  return true
}

async function reconcile(
  db: PoolClient,
  m: Manifest,
  audit: Audit,
  path: string,
) {
  const prior = audit.results.length
  const unfinished: VerifiedCandidate[] = []
  for (const c of selected(m)) {
    const status = audit.results.findLast((r) => r.leadId === c.leadId)?.status
    if (await committed(db, c, m.runId)) {
      if (status === 'changed')
        throw new HistoricalLeadError('unexpected_commit')
      if (status !== 'enrolled')
        audit.results.push({
          leadId: c.leadId,
          status: 'enrolled',
          reason: 'reconciled_commit',
          at: new Date().toISOString(),
        })
    } else if (status === 'enrolled')
      throw new HistoricalLeadError('committed_job_missing')
    else if (status !== 'changed') unfinished.push(c)
  }
  if (prior !== audit.results.length) await replacePrivateFile(path, audit)
  return unfinished
}

async function approvedManifest(opts: Options) {
  const text = await restrictedFile(opts.path)
  const digest = digestOf(text)
  const manifest: Manifest = JSON.parse(text)
  if (
    digest !== opts.approval ||
    !isDeepStrictEqual(opts.scope, manifest.scope) ||
    !isDeepStrictEqual(
      manifest.selectedLeadIds,
      selected(manifest).map((c) => c.leadId),
    ) ||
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
  if (
    audit.runId !== runId ||
    audit.operator !== scope.operator ||
    ![null, digest].includes(audit.approval)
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
  db: PoolClient,
  opts: Options,
  c: VerifiedCandidate,
  signal: AbortSignal,
) {
  const fresh = await classifyHistoricalLead(
    db,
    opts.scope,
    c.leadId,
    opts.receipts.get(c.leadId),
    signal,
  )
  return changeReason(c, fresh)
}

function recordFailure(audit: Audit, error: unknown) {
  const failure = {
    reason: failureReason(error),
    at: new Date().toISOString(),
    retryAt: error instanceof NutshellHttpError ? error.retryAt : undefined,
  }
  audit.failures.push(failure)
  return failure
}

async function preflight(
  db: PoolClient,
  opts: Options,
  run: Awaited<ReturnType<typeof approvedRun>>,
  signal: AbortSignal,
) {
  const { manifest, audit, digest, path } = run
  try {
    if (audit.approval === null) {
      requireFreshPreview(manifest)
      audit.approval = digest
      audit.approvedAt = new Date().toISOString()
      await replacePrivateFile(path, audit)
    }
    await checkDatabaseAccount(db, opts.scope.accountId)
    const unfinished = await reconcile(db, manifest, audit, path)
    if (!unfinished.length) return []
    requireFreshPreview(manifest)
    const ids = await enumerateHistoricalLeads(db, opts.scope, signal)
    const missing = unfinished.filter((c) => !ids.has(c.leadId))
    if (missing.length) {
      for (const { leadId } of missing)
        audit.results.push({
          leadId,
          status: 'changed',
          reason: 'outside_scope',
          at: new Date().toISOString(),
        })
      await replacePrivateFile(path, audit)
    }
    const ready: VerifiedCandidate[] = []
    for (const c of unfinished) {
      if (!ids.has(c.leadId)) continue
      signal.throwIfAborted()
      const reason = await revalidate(db, opts, c, signal)
      if (reason) {
        audit.results.push({
          leadId: c.leadId,
          status: 'changed',
          reason,
          at: new Date().toISOString(),
        })
        await replacePrivateFile(path, audit)
      } else ready.push(c)
    }
    return ready
  } catch (error) {
    recordFailure(audit, error)
    await replacePrivateFile(path, audit)
    throw error
  }
}

async function apply(db: PoolClient, opts: Options, signal: AbortSignal) {
  const run = await approvedRun(opts)
  const { audit, manifest, path, digest } = run
  const ready = await preflight(db, opts, run, signal)
  for (const c of ready) {
    if (signal.aborted) break
    try {
      const reason = await revalidate(db, opts, c, signal)
      requireFreshPreview(manifest)
      if (!reason) await enroll(db, c, manifest, signal)
      audit.results.push({
        leadId: c.leadId,
        status: reason ? 'changed' : 'enrolled',
        reason: reason ?? c.reason,
        at: new Date().toISOString(),
      })
    } catch (error) {
      audit.results.push({
        leadId: c.leadId,
        status: 'failed',
        ...recordFailure(audit, error),
      })
      await saveCooldown(opts, error)
      break
    } finally {
      await replacePrivateFile(path, audit)
    }
  }
  return { manifest, digest, results: audit.results }
}

async function evidence(db: PoolClient, accountId: string, ids: number[]) {
  const result = await db.query(
    `WITH cohort AS (
    SELECT t.lead_id,r.id AS record_id,
      EXISTS(SELECT FROM lead_tracking_history h WHERE h.lead_id=t.lead_id AND kind='baseline') AS observed,
      CASE WHEN t.channel='call' THEN l.email_capture ELSE w.email_capture END AS scan
    FROM tracking_candidates t LEFT JOIN nutshell_leads l ON l.nutshell_lead_id=t.lead_id
    LEFT JOIN web_leads w USING(lead_id)
    LEFT JOIN lead_records r ON r.nutshell_lead_id=t.lead_id AND r.account_id=$1
    WHERE t.lead_id=ANY($2::int[])
  ), coverage AS (
    SELECT *, scan->>'paginationComplete'='true' AND scan->>'lastSyncedAt' IS NOT NULL AS scanned FROM cohort
  ), latest AS (
    SELECT DISTINCT ON(lead_id,email_id) lead_id,email_id,state,item FROM email_manifest_observations
    WHERE account_id=$1 AND lead_id=ANY($2::int[]) ORDER BY lead_id,email_id,started_at DESC,run_id DESC
  ), attribution AS (
    SELECT a.* FROM public.email_attribution_at('infinity') a JOIN cohort c USING(record_id)
  ), versions AS (
    SELECT e.email_id,e.content_state,NOT a.disputed AND a.version_id=e.id::text AS verified
    FROM lead_email_versions e JOIN cohort c ON c.record_id=e.lead_id
    LEFT JOIN attribution a ON a.record_id=e.lead_id AND a.email_id=e.email_id
  ), files AS (
    SELECT f.state,NOT a.disputed AND a.version_id IS NOT NULL AS verified
    FROM lead_document_attachments f JOIN cohort c ON c.record_id=f.lead_id
    LEFT JOIN attribution a ON a.record_id=f.lead_id AND a.email_id=f.email_id
  ) SELECT count(*) FILTER(WHERE observed)::int AS observed,count(*) FILTER(WHERE scanned)::int AS scanned,
    count(*) FILTER(WHERE (observed AND scanned) IS NOT TRUE)::int AS pending,
    (SELECT count(DISTINCT email_id)::int FROM versions) AS messages,
    (SELECT count(*)::int FROM versions) AS "sourceVersions",
    (SELECT count(*)::int FROM versions WHERE content_state='captured') AS "capturedBodies",
    (SELECT count(*)::int FROM versions WHERE content_state='captured' AND verified) AS "verifiedBodies",
    (SELECT count(*)::int FROM files WHERE state='captured' AND verified) AS attachments,
    (SELECT count(*)::int FROM files WHERE state='unsupported') AS "unsupportedFiles",
    (SELECT count(*)::int FROM attribution WHERE disputed) AS disputed,
    (SELECT count(*)::int FROM latest LEFT JOIN attribution USING(lead_id,email_id)
      WHERE disputed OR state IS DISTINCT FROM 'completed' OR item->>'contentState' IS DISTINCT FROM 'captured'
      OR EXISTS (SELECT FROM jsonb_array_elements(item->'files') f WHERE f->>'state' IS DISTINCT FROM 'captured'))
       + count(*) FILTER(WHERE scan->>'lastError' IS NOT NULL)::int AS "captureGaps"
    FROM coverage`,
    [accountId, ids],
  )
  return result.rows[0]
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
  const reasons: Record<string, number> = {}
  for (const c of candidates) {
    const status = latest.get(c.leadId)?.status
    const reason = status ?? c.reason
    reasons[reason] = (reasons[reason] ?? 0) + 1
    if (status === 'enrolled') totals.newlyEnrolled++
    else if (status === 'changed') totals.held++
    else if (status === 'failed') totals.failed++
    else totals[c.decision]++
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
    const { manifest, digest, results } = await (
      opts.approval !== undefined ? apply : preview
    )(db, opts, signal)
    const { runId, candidates, sourceCount } = manifest
    const latest = new Map(results.map((r) => [r.leadId, r]))
    const batch = selected(manifest)
    const enrolledLeadIds = batch
      .filter((c) => latest.get(c.leadId)?.status === 'enrolled')
      .map((c) => c.leadId)
    const retained = await evidence(db, opts.scope.accountId, enrolledLeadIds)
    const controls = candidates
      .filter((c) => c.decision === 'alreadyEnrolled')
      .map((c) => c.leadId)
    const report = {
      sourceCount,
      previewed: candidates.length,
      selected: batch.length,
      ...counts(candidates, latest),
      channels: Object.fromEntries(
        ['web', 'call', 'other'].map((channel) => [
          channel,
          counts(
            candidates.filter((c) => c.channel === channel),
            latest,
          ),
        ]),
      ),
      controls: await evidence(db, opts.scope.accountId, controls),
      ...retained,
      unfinished: batch.filter((c) => !latest.has(c.leadId)).length,
    }
    return { runId, digest, enrolledLeadIds, report }
  } catch (error) {
    await saveCooldown(opts, error)
    throw error
  } finally {
    db.release(true)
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
