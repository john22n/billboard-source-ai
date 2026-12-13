import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repository = 'john22n/billboard-source-ai'
const repositoryId = 1016437788
const ownerId = 15069297
const requiredJobs = [
  'Lint, typecheck, and test',
  'Playwright browser tests',
  'Dependency security',
  'Rehearse migrations on disposable PostgreSQL',
  'Verify Cloud SQL dev identity (read-only)',
  'Migrate Cloud SQL dev only',
]

async function readAttemptJobs(get, run) {
  const jobs = []
  let total
  for (let page = 1; ; page++) {
    assert(page <= 100, 'Job pagination exceeded verification limit')
    const result = await get(
      `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
    )
    assert(Array.isArray(result.jobs), 'Invalid jobs')
    assert(Number.isSafeInteger(result.total_count), 'Invalid job count')
    assert(result.total_count >= 0, 'Negative job count')
    total ??= result.total_count
    assert.equal(
      result.total_count,
      total,
      'Job listing changed during verification',
    )
    jobs.push(...result.jobs)
    assert(jobs.length <= total, 'Inconsistent job listing')
    if (jobs.length === total) break
    assert(result.jobs.length > 0, 'Incomplete job listing')
  }
  assert.equal(
    new Set(jobs.map((job) => job.id)).size,
    jobs.length,
    'Duplicate job listing',
  )
  return jobs
}

function assertRequiredJobs(jobs, run) {
  for (const name of requiredJobs) {
    const matches = jobs.filter((job) => job.name === name)
    assert.equal(
      matches.length,
      1,
      `Required job is missing or ambiguous: ${name}`,
    )
    const job = matches[0]
    const message = `Required job did not succeed unambiguously: ${name}`
    assert.equal(job.status, 'completed', message)
    assert.equal(job.conclusion, 'success', message)
    assert.equal(job.head_sha, run.head_sha, message)
    assert.equal(job.run_attempt, run.run_attempt, message)
  }
}

function assertTrustedWorkflow(env) {
  const trusted = {
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: repository,
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/promote-production-schema.yml@refs/heads/main`,
  }
  for (const [key, value] of Object.entries(trusted)) {
    assert.equal(
      env[key],
      value,
      'Requires the trusted enabled production promotion workflow',
    )
  }
  assert(
    ['', 'true'].includes(env.PROD_MIGRATIONS_ENABLED),
    'Production promotion blocked: set PROD_MIGRATIONS_ENABLED to true or remove the repository variable',
  )
  assert(env.GH_TOKEN, 'GitHub read token is required')
}

/** Read-only admission check, shared by preflight and the approved runner. */
export async function verifyProductionPromotion({
  env = process.env,
  event,
  fetch = globalThis.fetch,
  requireApproval = false,
} = {}) {
  assertTrustedWorkflow(env)
  event ??= JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
  const source = event.workflow_run
  assert.equal(event.repository.id, repositoryId, 'Wrong event repository')
  assert(Number.isSafeInteger(source.id), 'Invalid source run')
  assert(source.id > 0, 'Invalid source run')
  assert(Number.isSafeInteger(source.run_attempt), 'Invalid source attempt')
  assert(source.run_attempt > 0, 'Invalid source attempt')
  assert.match(source.head_sha, /^[0-9a-f]{40}$/, 'Invalid release SHA')

  const signal = AbortSignal.timeout(30_000)
  async function get(path) {
    const response = await fetch(
      `https://api.github.com/repos/${repository}${path}`,
      {
        headers: {
          Authorization: `Bearer ${env.GH_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        redirect: 'error',
        signal,
      },
    )
    assert(response.ok, `GitHub verification failed (HTTP ${response.status})`)
    return response.json()
  }

  const workflow = await get('/actions/workflows/ci-cd.yml')
  assert.equal(
    workflow.path,
    '.github/workflows/ci-cd.yml',
    'Wrong source workflow',
  )
  const run = await get(`/actions/runs/${source.id}`)
  for (const candidate of [source, run]) {
    assert.equal(candidate.event, 'push', 'Source must be a main push')
    assert.equal(candidate.head_branch, 'main', 'Source must be a main push')
    assert.equal(
      candidate.head_repository.id,
      repositoryId,
      'Wrong source repository',
    )
    assert.equal(candidate.workflow_id, workflow.id, 'Wrong source workflow')
    assert.equal(candidate.status, 'completed', 'Source run is not completed')
    assert.equal(candidate.conclusion, 'success', 'Source run did not succeed')
  }
  assert.equal(run.repository.id, repositoryId, 'Wrong run repository')
  assert.equal(run.id, source.id, 'Source run mismatch')
  assert.equal(
    run.run_attempt,
    source.run_attempt,
    'Source attempt was superseded',
  )
  assert.equal(run.head_sha, source.head_sha, 'Source SHA mismatch')

  assertRequiredJobs(await readAttemptJobs(get, run), run)
  const approval = requireApproval
    ? await readDeploymentApproval(get, env)
    : undefined
  const main = await get('/git/ref/heads/main')
  assert.equal(
    main.object.sha,
    run.head_sha,
    'Release is no longer current main',
  )
  return {
    approval,
    releaseCommit: run.head_sha,
    runId: run.id,
    runAttempt: run.run_attempt,
  }
}

async function readDeploymentApproval(get, env) {
  // GitHub lists reviews by run, not attempt. Never reuse a previous review.
  assert.equal(
    env.GITHUB_RUN_ATTEMPT,
    '1',
    'Fresh approval requires a new promotion run',
  )
  assert.match(env.GITHUB_RUN_ID, /^\d+$/, 'Invalid approval run ID')
  const reviews = await get(`/actions/runs/${env.GITHUB_RUN_ID}/approvals`)
  const production = reviews.filter((review) =>
    review.environments.some(
      (environment) => environment.name === 'cloud-sql-production',
    ),
  )
  assert.equal(production.length, 1, 'Expected one production approval')
  const [review] = production
  assert.equal(review.state, 'approved', 'Production approval required')
  assert.match(env.GITHUB_ACTOR_ID, /^\d+$/, 'Missing approval initiator ID')
  assert(Number.isSafeInteger(review.user.id), 'Missing approval reviewer ID')
  assert(
    review.user.id === ownerId ||
      review.user.id !== Number(env.GITHUB_ACTOR_ID),
    'Only the repository owner can use self-approval for production',
  )
  try {
    return {
      ...JSON.parse(review.comment),
      approvedBy: review.user.login,
    }
  } catch {
    throw new Error('Production approval comment must contain JSON evidence')
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  verifyProductionPromotion()
    .then(({ releaseCommit, runId, runAttempt }) => {
      if (process.env.GITHUB_OUTPUT)
        appendFileSync(
          process.env.GITHUB_OUTPUT,
          `release-sha=${releaseCommit}\n`,
        )
      if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `## Production schema candidate

[Verified CI run, attempt ${runAttempt}](https://github.com/${repository}/actions/runs/${runId}) and dev migration succeeded. [Review the SQL](https://github.com/${repository}/tree/${releaseCommit}/drizzle).

Fill in these non-sensitive references and paste the JSON as the **cloud-sql-production** approval comment. The owner can approve their own release. Approval applies pending migrations automatically if this commit is still current main.

\`\`\`json
{"releaseCommit":"${releaseCommit}","backupReference":"","restoreEvidence":"","rollbackPlan":""}
\`\`\`
`,
        )
    })
    .catch((error) => {
      console.error(error.message)
      process.exitCode = 1
    })
}
