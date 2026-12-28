import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { closeDb, getPgPool } from '../db'
import { pauseHistoricalJobs } from '../lib/lead-tracking-jobs'
import { NutshellHttpError } from '../lib/nutshell'
import {
  historicalCandidates,
  HistoricalLeadError,
  receiptSchema,
  scopeSchema,
  verifiedReceipts,
  type Candidate,
  type RunContext,
} from './historical-lead-candidates'
import { retainedEvidence } from './historical-lead-evidence'
import {
  checkDatabaseAccount,
  checkTarget,
  coolingDown,
  digestOf,
  lockAccount,
  requireFreshPreview,
  runBatch,
  selected,
  selectedLeadIds,
  type Manifest,
  type Audit,
  type Result,
} from './historical-lead-batch'

const privateWrite = { mode: 0o600, flag: 'wx', flush: true }
async function restrictedFile(path: string) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.mode & 0o077)
    throw new Error('restricted_file_required')
  return readFile(path, 'utf8')
}

async function readScope(file: string, apply: boolean) {
  const scope = scopeSchema.parse(JSON.parse(await restrictedFile(file)))
  checkTarget(scope, apply)
  return scope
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

function commandArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      scope: { type: 'string' },
      manifest: { type: 'string' },
      receipts: { type: 'string' },
      apply: { type: 'boolean' },
      schedule: { type: 'boolean' },
      approve: { type: 'string' },
    },
  })
  if (
    !values.scope ||
    !values.manifest ||
    (values.apply && values.schedule) ||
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
  if (scope.daily ? values.apply : values.schedule)
    throw new Error('invalid_scope')
  const { receipts, receiptsDigest, receiptText } = await readReceipts(
    values.receipts && resolve(values.receipts),
  )
  const accountPath = resolve(state, digestOf(scope.accountId))
  return {
    path,
    receiptText,
    cooldownPath: `${accountPath}.cooldown`,
    schedule: values.schedule,
    preview: !values.apply && !values.schedule,
    scope,
    receipts: verifiedReceipts(scope, receipts),
    receiptsDigest,
    approval: values.approve,
  }
}

type Options = Awaited<ReturnType<typeof options>>
type CommandContext = RunContext & Options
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
  if (!(await lockAccount(db, opts.scope.accountId)))
    throw new Error('run_busy')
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

async function approvedManifest(opts: Options) {
  const text = await restrictedFile(opts.path)
  const digest = digestOf(text)
  const manifest: Manifest = JSON.parse(text)
  if (
    digest !== opts.approval ||
    !isDeepStrictEqual(opts.scope, manifest.scope) ||
    !isDeepStrictEqual(manifest.selectedLeadIds, selectedLeadIds(manifest)) ||
    opts.receiptsDigest !== manifest.receiptsDigest
  )
    throw new Error('approval_mismatch')
  z.uuid().parse(manifest.runId)
  return { manifest, digest, text }
}

async function approvedRun(opts: Options) {
  const { manifest, digest, text } = await approvedManifest(opts)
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
  if (coolingDown(audit)) throw new HistoricalLeadError('api_cooldown')
  return { audit, manifest, path, digest, text }
}

async function apply(context: CommandContext) {
  const run = await approvedRun(context)
  const { manifest, digest, audit, path, text } = run
  const { db, scope } = context
  if (context.schedule) {
    if (
      audit.approval !== null ||
      audit.results.length ||
      audit.failures.length
    )
      throw new Error('already_approved')
    requireFreshPreview(manifest)
    await checkDatabaseAccount(db, scope.accountId)
    const schedule = manifest.selectedLeadIds.length ? 'scheduled' : 'completed'
    const approvedAt = new Date(Date.now()).toISOString()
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
        context.receiptText,
        { ...audit, approval: digest, approvedAt, days: [] },
      ],
    )
    return { manifest, digest, results: audit.results, schedule }
  }
  await runBatch(
    {
      ...context,
      save: (value) => replacePrivateFile(path, value),
      saveCooldown: (error) => saveCooldown(db, context, error),
    },
    run,
  )
  return { manifest, digest, results: audit.results, schedule: undefined }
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
