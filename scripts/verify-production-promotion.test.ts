import { expect, test } from 'vitest'

const entry = './verify-production-promotion.mjs'
const sha = 'a'.repeat(40)
const repository = { id: 1016437788, full_name: 'john22n/billboard-source-ai' }
const requiredJobs = [
  'Lint, typecheck, and test',
  'Playwright browser tests',
  'Dependency security',
  'Rehearse migrations on disposable PostgreSQL',
  'Verify Cloud SQL dev identity (read-only)',
  'Migrate Cloud SQL dev only',
]

function fixture() {
  const run = {
    id: 123,
    run_attempt: 2,
    workflow_id: 456,
    event: 'push',
    head_branch: 'main',
    head_sha: sha,
    head_repository: repository,
    repository,
    status: 'completed',
    conclusion: 'success',
  }
  const jobs = requiredJobs.map((name, i) => ({
    id: i + 1,
    name,
    status: 'completed',
    conclusion: 'success',
    head_sha: sha,
    run_attempt: 2,
  }))
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: repository.full_name,
    GITHUB_WORKFLOW_REF: `${repository.full_name}/.github/workflows/promote-production-schema.yml@refs/heads/main`,
    // workflow_run's own SHA is not the release SHA.
    GITHUB_SHA: 'b'.repeat(40),
    GH_TOKEN: 'synthetic-token',
    PROD_MIGRATIONS_ENABLED: 'true',
  }
  const event = { repository, workflow_run: { ...run } }
  const responses: Record<string, unknown> = {
    '/actions/workflows/ci-cd.yml': {
      id: 456,
      path: '.github/workflows/ci-cd.yml',
    },
    '/actions/runs/123': run,
    '/git/ref/heads/main': { object: { sha } },
    '/actions/runs/123/attempts/2/jobs?per_page=100&page=1': {
      total_count: 6,
      jobs: jobs.slice(0, 3),
    },
    '/actions/runs/123/attempts/2/jobs?per_page=100&page=2': {
      total_count: 6,
      jobs: jobs.slice(3),
    },
  }
  const fetch = async (url: string) => {
    const key = url.replace(
      `https://api.github.com/repos/${repository.full_name}`,
      '',
    )
    if (!(key in responses)) throw new Error(`Unexpected URL: ${url}`)
    return new Response(JSON.stringify(responses[key]), { status: 200 })
  }
  return { env, event, fetch, run, jobs, responses }
}

test('promotion uses the tested source SHA and rejects skipped dev migration despite overall success', async () => {
  const { verifyProductionPromotion } = await import(entry)
  const f = fixture()
  expect(await verifyProductionPromotion(f)).toEqual({
    releaseCommit: sha,
    runId: 123,
    runAttempt: 2,
  })
  f.jobs[5].conclusion = 'skipped'
  await expect(verifyProductionPromotion(f)).rejects.toThrow(/required job/i)
})
