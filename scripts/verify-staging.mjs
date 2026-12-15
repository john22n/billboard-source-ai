import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const vercelBot = 35613825

export function verifyDeployment(get, sha) {
  const [deployment] = get(
    `/deployments?environment=staging&sha=${sha}&per_page=1`,
  )
  assert(
    deployment,
    `No Vercel staging deployment for ${sha}. Check Branch Tracking.`,
  )
  assert.equal(deployment.sha, sha)
  assert.equal(deployment.environment, 'staging')
  assert.equal(deployment.creator.id, vercelBot)
  const [status] = get(`/deployments/${deployment.id}/statuses?per_page=1`)
  assert.equal(status?.creator.id, vercelBot, 'Missing Vercel staging status')
  assert.equal(
    status.state,
    'success',
    'Vercel staging deployment is not ready',
  )
  return deployment.id
}

export function verifyRelease(get, release) {
  const sha = get('/git/ref/heads/staging').object.sha
  // GitHub creates a new merge SHA even when every file is identical.
  const staged = get(`/git/commits/${sha}`).tree.sha
  assert.match(staged, /^[0-9a-f]{40}$/)
  assert.equal(
    get(`/git/commits/${release}`).tree.sha,
    staged,
    'Release tree differs from staging',
  )
  const [run] = get(
    `/actions/workflows/ci-cd.yml/runs?branch=staging&event=push&head_sha=${sha}&per_page=1`,
  ).workflow_runs
  assert(run, 'Missing staging CI run')
  assert.equal(run.head_repository.id, 1016437788)
  assert.equal(run.event, 'push')
  assert.equal(run.head_branch, 'staging')
  assert.equal(run.head_sha, sha)
  assert.equal(run.status, 'completed')
  assert.equal(run.conclusion, 'success', 'Staging CI must finish successfully')
  const { jobs } = get(
    `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  )
  for (const name of [
    'Lint, typecheck, and test',
    'Playwright browser tests',
    'Rehearse migrations on disposable PostgreSQL',
    'Dependency security',
    'Verify Cloud SQL dev identity (read-only)',
    'Migrate Cloud SQL dev only',
    'Verify Vercel staging',
  ]) {
    const matches = jobs.filter((job) => job.name === name)
    assert.equal(matches.length, 1, `Expected one job: ${name}`)
    const [job] = matches
    assert.equal(job.head_sha, sha)
    assert.equal(job.run_attempt, run.run_attempt)
    assert.equal(job.status, 'completed')
    assert.equal(job.conclusion, 'success', `${name} must succeed`)
  }
  verifyDeployment(get, sha)
  return sha
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const get = (path) =>
    JSON.parse(
      execFileSync('gh', ['api', `repos/john22n/billboard-source-ai${path}`], {
        encoding: 'utf8',
      }),
    )
  const sha = process.env.GITHUB_SHA
  if (process.argv[2] === 'deployment') {
    assert.equal(
      get('/git/ref/heads/staging').object.sha,
      sha,
      'Staging advanced',
    )
    console.log(
      'Verified Vercel staging deployment',
      verifyDeployment(get, sha),
    )
  } else {
    assert.equal(process.argv[2], 'release')
    console.log('Verified staged release', verifyRelease(get, sha))
  }
}
