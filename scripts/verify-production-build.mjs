import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const api = 'https://api.github.com/repos/john22n/billboard-source-ai'

export function mainCiPath(sha) {
  return `/actions/workflows/ci-cd.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`
}

// GitHub exposes the upstream attempt via the schema workflow's run-name.
export function matchesCiAttempt(schema, ci) {
  return (
    schema?.display_title ===
    `Production schema for CI ${ci.id} attempt ${ci.run_attempt}`
  )
}

async function verifyMainCi(get, sha, schema) {
  const {
    workflow_runs: [ci],
  } = await get(mainCiPath(sha))
  assert(ci, 'Missing main CI run')
  assert.deepEqual(
    [ci.event, ci.head_branch, ci.head_sha, ci.status, ci.conclusion],
    ['push', 'main', sha, 'completed', 'success'],
    'Current main CI must finish successfully',
  )
  assert(
    matchesCiAttempt(schema, ci),
    'Schema does not match the latest main CI attempt',
  )
}

export async function verifyProductionBuild({
  env = process.env,
  fetch = globalThis.fetch,
} = {}) {
  if (['preview', 'staging', 'development'].includes(env.VERCEL_ENV)) return
  assert.equal(env.VERCEL_ENV, 'production', 'Unknown Vercel environment')
  assert.equal(env.VERCEL_GIT_COMMIT_REF, 'main', 'Production requires main')
  const sha = env.VERCEL_GIT_COMMIT_SHA
  assert.match(sha, /^[0-9a-f]{40}$/, 'Missing production commit')

  const signal = AbortSignal.timeout(30_000)
  const token = env.MIGRATION_READ_TOKEN
  async function get(path) {
    const response = await fetch(api + path, {
      signal,
      redirect: 'error',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    assert(
      response.ok,
      `Cannot verify migration: GitHub HTTP ${response.status}`,
    )
    return response.json()
  }

  const {
    workflow_runs: [run],
  } = await get(
    `/actions/workflows/promote-production-schema.yml/runs?head_sha=${sha}&per_page=1`,
  )
  const retry = `Redeploy ${sha} after Promote production schema succeeds`
  assert(run, retry)
  assert.equal(run.event, 'workflow_run')
  assert.equal(run.head_branch, 'main')
  assert.equal(run.head_sha, sha)
  if (env.SCHEMA_RUN) {
    assert.equal(
      env.SCHEMA_RUN,
      `${run.id}:${run.run_attempt}`,
      'Schema run superseded',
    )
  }
  assert.equal(run.status, 'completed', retry)
  assert.equal(run.conclusion, 'success', retry)

  // A workflow can be green with a skipped job, or target a different upstream SHA.
  const { jobs } = await get(
    `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`,
  )
  // GitHub can skip a job before expanding its needs-based display name.
  const migration =
    jobs.find((job) => job.name === `Approve schema for ${sha}`) ??
    jobs.find(
      (job) =>
        job.conclusion === 'skipped' &&
        job.name ===
          'Approve schema for ${{ needs.candidate.outputs.release-sha }}',
    )
  assert(migration, `Missing production schema job for ${sha}`)
  assert.equal(migration.run_attempt, run.run_attempt)
  const skipped = migration.conclusion === 'skipped'
  const evidence = skipped
    ? jobs.find((job) => job.name === `Check production journal for ${sha}`)
    : migration
  const requiredStep = skipped
    ? 'Production journal matches release'
    : 'Check production backup and apply approved schema (no data import)'
  assert(evidence, `Missing production journal check for ${sha}`)
  assert.equal(evidence.run_attempt, run.run_attempt)
  assert.equal(evidence.conclusion, 'success')
  assert(
    evidence.steps.some(
      (step) => step.name === requiredStep && step.conclusion === 'success',
    ),
    `Missing schema evidence for ${sha}: ${requiredStep}`,
  )
  await verifyMainCi(get, sha, run)
  const main = await get('/git/ref/heads/main')
  assert.equal(main.object.sha, sha, 'Release is no longer current main')
  return `${run.id}:${run.run_attempt}`
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await verifyProductionBuild()
}
