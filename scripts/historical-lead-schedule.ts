import assert from 'node:assert/strict'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { getPgPool } from '../db'
import { serverConfig } from '../lib/config'
import {
  approvedManifest,
  checkTarget,
  digestOf,
  lockAccount,
  runBatch,
  type Audit,
} from './historical-lead-batch'
import { receiptSchema, verifiedReceipts } from './historical-lead-candidates'

const dayMs = 86_400_000
const maxDays = 30

type Schedule = {
  run_id: string
  approved_at: Date
  manifest: string
  receipts: string | null
  audit: Audit
}

export function approvedBatch(row: Schedule) {
  const { audit, receipts } = row
  const manifest = approvedManifest(
    row.manifest,
    audit.approval,
    receipts === null ? null : digestOf(receipts),
  )
  assert.equal(manifest.runId, row.run_id)
  assert.equal(audit.runId, row.run_id)
  assert.equal(audit.operator, manifest.scope.operator)
  assert.equal(audit.approvedAt, row.approved_at.toISOString())
  const proof = verifiedReceipts(
    manifest.scope,
    z.array(receiptSchema).parse(JSON.parse(receipts ?? '[]')),
  )
  return { manifest, audit, proof }
}

async function reserve(
  db: PoolClient,
  account: string,
  environment: string,
  day: string,
  now: number,
) {
  if (!(await lockAccount(db, account))) return { status: 'idle' }
  const expired = await db.query(
    `UPDATE historical_lead_runs SET status='expired'
    WHERE account_id=$1 AND environment=$2 AND status='scheduled'
    AND (approved_at <= $3 OR jsonb_array_length(audit->'days') >= $4)`,
    [account, environment, new Date(now - maxDays * dayMs), maxDays],
  )
  if (expired.rowCount) return { status: 'expired' }
  const { rows } = await db.query<Schedule>(
    `UPDATE historical_lead_runs SET last_day=$3,
      audit=jsonb_set(audit,'{days}',(audit->'days') || to_jsonb($3::text))
    WHERE account_id=$1 AND environment=$2 AND status='scheduled' AND approved_at <= $4
      AND NOT EXISTS (SELECT FROM historical_lead_runs WHERE account_id=$1 AND last_day >= $3)
    RETURNING run_id,approved_at,manifest,receipts,audit`,
    [account, environment, day, new Date(now)],
  )
  return { status: 'idle', row: rows[0] }
}

function batchStatus({ audit, manifest }: ReturnType<typeof approvedBatch>) {
  const finished = new Set(
    audit.results.filter((r) => r.status !== 'failed').map((r) => r.leadId),
  )
  if (manifest.selectedLeadIds.every((id) => finished.has(id)))
    return 'completed'
  return audit.days.length === maxDays ? 'expired' : 'scheduled'
}

async function execute(
  db: PoolClient,
  row: Schedule,
  day: string,
  signal: AbortSignal,
) {
  let status = 'scheduled'
  async function save(audit: Audit, next = 'scheduled') {
    const result = await db.query(
      `UPDATE historical_lead_runs SET audit=$2,status=$3
      WHERE run_id=$1 AND last_day=$4 AND status='scheduled'`,
      [row.run_id, audit, next, day],
    )
    if (result.rowCount !== 1) throw new Error('schedule_changed')
    status = next
  }
  let run
  try {
    run = approvedBatch(row)
  } catch (error) {
    await save(row.audit, 'paused')
    throw error
  }
  const deadline = Math.min(
    row.approved_at.getTime() + maxDays * dayMs,
    Date.parse(day) + dayMs,
  )
  const retryAt = run.audit.failures.at(-1)?.retryAt
  if (retryAt && Date.parse(retryAt) > Date.now()) return { status }
  await runBatch(
    {
      db,
      scope: run.manifest.scope,
      receipts: run.proof,
      signal,
      deadline,
      assignmentOwners: new Map(),
      save,
    },
    run,
  )
  if (status === 'scheduled') await save(run.audit, batchStatus(run))
  return { status }
}

export async function processHistoricalLeads() {
  const account = serverConfig.emailCapture.accountId
  const environment = process.env.HISTORICAL_LEADS_ENVIRONMENT
  if (!account || !environment) return { status: 'idle' }
  checkTarget({ accountId: account, environment })
  const signal = AbortSignal.timeout(270_000)
  const db = await (await getPgPool()).connect()
  try {
    const now = Date.now()
    const day = new Date(now).toISOString().slice(0, 10)
    const claim = await reserve(db, account, environment, day, now)
    if (!claim.row) return { status: claim.status }
    return await execute(db, claim.row, day, signal)
  } finally {
    db.release(true)
  }
}
