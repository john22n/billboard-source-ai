import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { z } from 'zod'
import { openProductionConnections } from './production-connections.mjs'
import {
  assertEmptyDestination,
  assertIdentities,
  assertWriteFences,
  beginImport,
  copyProductionData,
  verifyProductionData,
} from './production-import.mjs'

async function readBack(source, connectDestination, report, mode) {
  const fresh = await connectDestination()
  try {
    await assertIdentities(source, fresh)
    await fresh.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    if (mode === 'apply') await verifyProductionData(fresh, report)
    else await assertEmptyDestination(fresh)
  } finally {
    await fresh.end()
  }
}

async function finishCopy(source, destination, report, options) {
  if (options.mode !== 'apply') {
    await destination.query('ROLLBACK')
    await readBack(source, options.connectDestination, report, options.mode)
    return { ...report, outcome: 'rolled-back' }
  }
  // End the source snapshot so the final fence check reads current catalogs.
  await source.query('ROLLBACK')
  await assertWriteFences(source, destination)
  let outcome = 'commit-unknown'
  try {
    await destination.query('COMMIT')
    outcome = 'committed-unverified'
    await readBack(source, options.connectDestination, report, options.mode)
    return { ...report, outcome: 'committed-and-verified' }
  } catch {
    const error = new Error(
      'Commit or readback failed; keep maintenance active and do not retry the import',
    )
    error.outcome = outcome
    error.report = report
    throw error
  }
}

/** Dedicated connected clients only. Default is a full copy followed by rollback. */
export async function migrateProduction(
  source,
  destination,
  { mode = 'rehearse', connectDestination } = {},
) {
  assert(['rehearse', 'apply'].includes(mode), 'Unknown import mode')
  assert.equal(
    typeof connectDestination,
    'function',
    'Fresh destination connection is required',
  )
  await assertIdentities(source, destination)
  const {
    rows: [lock],
  } = await destination.query(
    'SELECT pg_try_advisory_lock(181818,25432) AS acquired',
  )
  assert.equal(lock.acquired, true, 'Another production import is running')
  try {
    await assertEmptyDestination(destination)
    if (mode === 'apply') await assertWriteFences(source, destination)
    await beginImport(source, destination)
    const report = await copyProductionData(source, destination)
    return await finishCopy(source, destination, report, {
      mode,
      connectDestination,
    })
  } finally {
    // Cleanup must never replace a commit-unknown error. The owner closes both
    // clients; session locks also disappear on disconnect.
    await Promise.allSettled([
      source.query('ROLLBACK'),
      destination.query('ROLLBACK'),
    ])
    await destination
      .query('SELECT pg_advisory_unlock(181818,25432)')
      .catch(() => {})
  }
}

function approvedMode(args) {
  if (args.length === 0 || args.join(' ') === '--rehearse') return 'rehearse'
  assert.equal(
    args.length,
    3,
    'Use --apply --approval <reviewed-metadata.json>',
  )
  assert.equal(args[0], '--apply')
  assert.equal(args[1], '--approval')
  const reference = z.string().trim().min(1)
  const approval = z
    .object({
      releaseCommit: z.string().regex(/^[0-9a-f]{40}$/),
      approvedBy: reference,
      sourceConfigurationEvidence: reference,
      sourceBackup: reference,
      destinationBackup: reference,
      restoreEvidence: reference,
      callbackInterruptionAccepted: z.literal(true),
      callbackReconciliationPlan: reference,
      runtimeIdentityEvidence: reference,
    })
    .strict()
    .parse(JSON.parse(readFileSync(args[2], 'utf8')))
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
    }).trim(),
    approval.releaseCommit,
  )
  assert.equal(
    execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
    }).trim(),
    '',
    'Apply requires a clean reviewed checkout',
  )
  assert.equal(process.stdin.isTTY, true, 'Apply requires an attended terminal')
  return 'apply'
}

async function confirmFences(source, destination) {
  await assertIdentities(source, destination)
  const sourcePid = (await source.query('SELECT pg_backend_pid() AS pid'))
    .rows[0].pid
  const targetPid = (await destination.query('SELECT pg_backend_pid() AS pid'))
    .rows[0].pid
  console.error(
    `Source importer PID ${sourcePid}; destination importer PID ${targetPid}.`,
  )
  console.error(
    'Keep these sessions. Using separate administrator connections, fence neondb connections, drain other sessions, and disable the destination runtime login. Keep after-hours maintenance active; callbacks are interrupted without buffering under the reviewed risk acceptance.',
  )
  const terminal = createInterface({
    input: process.stdin,
    output: process.stderr,
  })
  try {
    assert.equal(
      await terminal.question(
        'After verifying the reviewed evidence and fences, type APPLY: ',
      ),
      'APPLY',
    )
  } finally {
    terminal.close()
  }
}

async function main() {
  const mode = approvedMode(process.argv.slice(2))
  const connections = await openProductionConnections(process.env)
  try {
    if (mode === 'apply')
      await confirmFences(connections.source, connections.destination)
    const report = await migrateProduction(
      connections.source,
      connections.destination,
      { mode, connectDestination: connections.connectDestination },
    )
    console.log(JSON.stringify(report))
  } finally {
    await connections.close()
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    // PG details can contain records, credentials or SQL. Only our outcome and
    // metadata-only manifest are safe to print. Never automatically retry.
    if (error.outcome) {
      console.error(
        `Import ${error.outcome}; keep maintenance active; do not retry.`,
      )
      console.log(JSON.stringify(error.report))
    } else
      console.error(
        'Import stopped before commit; inspect prerequisites. No automatic retry.',
      )
    process.exitCode = 1
  })
}
