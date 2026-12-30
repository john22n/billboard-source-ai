import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { closeDb, getPgPool } from '../db'
import { NutshellHttpError } from '../lib/nutshell'
import { approvedBatch } from './historical-lead-schedule'
import {
  backfillPolicy,
  historicalCandidates,
  HistoricalLeadError,
  receiptSchema,
  checkAssignmentClaims,
  scopeSchema,
  verifiedReceipts,
  type Candidate,
} from './historical-lead-candidates'
import { retainedEvidence } from './historical-lead-evidence'
import {
  checkDatabaseAccount,
  checkTarget,
  approvedManifest,
  digestOf,
  lockAccount,
  selectedLeadIds,
  type Audit,
  type Manifest,
  type Result,
} from './historical-lead-batch'

const privateWrite = { mode: 0o600, flag: 'wx', flush: true }
async function restrictedFile(path: string) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.mode & 0o077)
    throw new Error('restricted_file_required')
  return readFile(path, 'utf8')
}

async function readReceipts(file?: string) {
  if (!file) return { receipts: [], receiptsDigest: null, receiptText: null }
  const text = await restrictedFile(file)
  const receiptsDigest = digestOf(text)
  if (receiptsDigest !== process.env.HISTORICAL_LEADS_RECEIPTS_SHA256)
    throw new Error('receipt_mismatch')
  return {
    receipts: z.array(receiptSchema).parse(JSON.parse(text)),
    receiptText: text,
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

async function options(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      scope: { type: 'string' },
      manifest: { type: 'string' },
      receipts: { type: 'string' },
      approve: { type: 'string' },
      report: { type: 'string' },
    },
  })
  if (values.report !== undefined) {
    if (Object.keys(values).length !== 1) throw new Error('invalid_options')
    return { report: z.uuid().parse(values.report) }
  }
  if (!values.scope || !values.manifest) throw new Error('invalid_options')
  const checkout = await realpath(
    fileURLToPath(new URL('../', import.meta.url)),
  )
  for (const file of [values.scope, values.manifest, values.receipts]) {
    if (file) await requirePrivateDirectory(dirname(resolve(file)), checkout)
  }
  const scope = scopeSchema.parse(
    JSON.parse(await restrictedFile(resolve(values.scope))),
  )
  checkTarget(scope)
  const { receipts, receiptText, receiptsDigest } = await readReceipts(
    values.receipts && resolve(values.receipts),
  )
  return {
    scope,
    path: resolve(values.manifest),
    approval: values.approve,
    receiptText,
    receiptsDigest,
    receipts: verifiedReceipts(scope, receipts),
    cooldownPath: resolve(
      dirname(resolve(values.scope)),
      `${digestOf(scope.accountId)}.cooldown`,
    ),
  }
}

type Options = Extract<Awaited<ReturnType<typeof options>>, { path: string }>

async function checkPreviewCooldown(path: string) {
  try {
    const retryAt = JSON.parse(await restrictedFile(path))
    const deadline = Date.parse(retryAt)
    if (!Number.isFinite(deadline) || deadline > Date.now())
      throw new HistoricalLeadError('api_cooldown')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error
  }
}

async function approve(
  db: PoolClient,
  opts: Options,
  approval: string,
  signal: AbortSignal,
) {
  const { scope, path, receiptsDigest } = opts
  const text = await restrictedFile(path)
  const manifest = approvedManifest(text, approval, receiptsDigest)
  if (!isDeepStrictEqual(scope, manifest.scope))
    throw new Error('approval_mismatch')
  const age = Date.now() - Date.parse(manifest.previewedAt)
  if (!Number.isFinite(age) || age < 0 || age > 86400000)
    throw new HistoricalLeadError('approval_expired')
  await checkAssignmentClaims(
    { db, scope, signal, assignmentOwners: new Map() },
    manifest.candidates,
  )
  const schedule = manifest.selectedLeadIds.length ? 'scheduled' : 'completed'
  const approvedAt = new Date(Date.now()).toISOString()
  const audit: Audit = {
    runId: manifest.runId,
    operator: scope.operator,
    approval,
    approvedAt,
    days: [],
    failures: [],
    results: [],
  }
  signal.throwIfAborted()
  await db.query(
    `INSERT INTO historical_lead_runs(run_id,account_id,environment,approved_at,status,manifest,receipts,audit)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      manifest.runId,
      scope.accountId,
      scope.environment,
      approvedAt,
      schedule,
      text,
      opts.receiptText,
      audit,
    ],
  )
  return { manifest, digest: approval, schedule, audit }
}

async function prepare(db: PoolClient, opts: Options, signal: AbortSignal) {
  const { scope, path, approval, receiptsDigest, cooldownPath } = opts
  if (!(await lockAccount(db, scope.accountId))) throw new Error('run_busy')
  await checkDatabaseAccount(db, scope.accountId)
  await checkPreviewCooldown(cooldownPath)
  if (approval !== undefined) return approve(db, opts, approval, signal)
  try {
    const decisions = await historicalCandidates(
      { db, scope, signal, assignmentOwners: new Map() },
      opts.receipts,
    )
    const manifest: Manifest = {
      scope,
      runId: randomUUID(),
      previewedAt: new Date().toISOString(),
      receiptsDigest,
      selectedLeadIds: selectedLeadIds(decisions.candidates),
      ...decisions,
    }
    const text = JSON.stringify(manifest)
    await writeFile(path, text, privateWrite)
    return {
      manifest,
      digest: digestOf(text),
      schedule: undefined,
      audit: undefined,
    }
  } catch (error) {
    if (error instanceof NutshellHttpError && error.retryAt) {
      const temp = `${cooldownPath}.${randomUUID()}`
      await writeFile(temp, JSON.stringify(error.retryAt), privateWrite)
      await rename(temp, cooldownPath)
    }
    throw error
  }
}

async function progress(db: PoolClient, runId: string) {
  const { rows } = await db.query(
    'SELECT run_id,approved_at,status,manifest,receipts,audit FROM historical_lead_runs WHERE run_id=$1',
    [runId],
  )
  if (!rows.length) throw new Error('unknown_run')
  const { manifest, audit } = approvedBatch(rows[0])
  await checkDatabaseAccount(db, manifest.scope.accountId)
  return {
    manifest,
    digest: audit.approval,
    audit,
    schedule: rows[0].status as string,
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
    const { manifest, digest, audit, schedule } =
      opts.report !== undefined
        ? await progress(db, opts.report)
        : await prepare(db, opts, signal)
    const {
      runId,
      candidates,
      sourceCount,
      scope,
      selectedLeadIds: batch,
    } = manifest
    const policy = backfillPolicy(scope)
    const latest = new Map(
      audit?.results.map((result) => [result.leadId, result]),
    )
    const enrolledLeadIds = batch.filter(
      (leadId) => latest.get(leadId)?.status === 'enrolled',
    )
    const retained = await retainedEvidence(
      db,
      scope.accountId,
      enrolledLeadIds,
    )
    const controls = candidates
      .filter(({ decision }) => decision === 'alreadyEnrolled')
      .map(({ leadId }) => leadId)
    function groupedCounts(
      field: 'currentAssignee' | 'channel',
      keys: string[],
    ) {
      const groups = Map.groupBy(candidates, (candidate) => candidate[field])
      return Object.fromEntries(
        keys.map((key) => [key, counts(groups.get(key) ?? [], latest)]),
      )
    }
    const report = {
      start: scope.start,
      endExclusive: scope.end,
      schedule,
      reservedDays: audit?.days.length,
      lastFailure: audit?.failures.at(-1)?.reason,
      sourceCount,
      previewed: candidates.length,
      selected: batch.length,
      byAssignee:
        policy.mode === 'team'
          ? groupedCounts('currentAssignee', policy.owners)
          : undefined,
      ...counts(candidates, latest),
      channels: groupedCounts('channel', ['web', 'call', 'other']),
      controls: await retainedEvidence(db, scope.accountId, controls),
      ...retained,
      unfinished: batch.filter((leadId) => {
        const status = latest.get(leadId)?.status
        return status === undefined || status === 'failed'
      }).length,
    }
    return { runId, digest, enrolledLeadIds, report }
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
    .then(({ runId, report, digest }) => {
      console.log(JSON.stringify({ runId, digest, report }))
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
