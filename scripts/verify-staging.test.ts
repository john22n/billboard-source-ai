import { expect, test } from 'vitest'

const entry = './verify-staging.mjs'
const sha = 'a'.repeat(40)
const main = 'b'.repeat(40)
const vercel = { id: 35613825 }

function fixture() {
  const run = {
    id: 48,
    run_attempt: 1,
    event: 'push',
    head_branch: 'staging',
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
    head_repository: { id: 1016437788 },
  }
  const jobs = [
    'Verify Cloud SQL dev identity (read-only)',
    'Migrate Cloud SQL dev only',
    'Verify Vercel staging',
    'Lint, typecheck, and test',
    'Playwright browser tests',
    'Rehearse migrations on disposable PostgreSQL',
    'Dependency security',
  ].map((name) => ({
    name,
    status: 'completed',
    conclusion: 'success',
    head_sha: sha,
    run_attempt: 1,
  }))
  const deployment = { id: 42, sha, environment: 'staging', creator: vercel }
  const status = { state: 'success', creator: vercel }
  const release = { tree: { sha: 'c'.repeat(40) } }
  const data: Record<string, unknown> = {
    '/git/ref/heads/staging': { object: { sha } },
    [`/git/commits/${main}`]: release,
    [`/git/commits/${sha}`]: { tree: { ...release.tree } },
    [`/actions/workflows/ci-cd.yml/runs?branch=staging&event=push&head_sha=${sha}&per_page=1`]:
      { workflow_runs: [run] },
    '/actions/runs/48/attempts/1/jobs?per_page=100': { jobs },
    [`/deployments?environment=staging&sha=${sha}&per_page=1`]: [deployment],
    '/deployments/42/statuses?per_page=1': [status],
  }
  return {
    get: (path: string) => data[path],
    release,
    run,
    jobs,
    deployment,
    status,
  }
}

test('a merge commit must match the tree that passed staging CI and real dev migrations', async () => {
  const { verifyRelease } = await import(entry)
  const f = fixture()
  expect(verifyRelease(f.get, main)).toBe(sha)
  f.release.tree.sha = main
  expect(() => verifyRelease(f.get, main)).toThrow(/tree/i)
  f.release.tree.sha = 'c'.repeat(40)
  f.jobs[1].conclusion = 'skipped'
  expect(() => verifyRelease(f.get, main)).toThrow(/Migrate Cloud SQL dev/)
  f.jobs[1].conclusion = 'success'
  f.run.head_branch = 'main'
  expect(() => verifyRelease(f.get, main)).toThrow()
})

test('release PRs can reuse only complete checks from the same staging push attempt', async () => {
  const { verifyRelease } = await import(entry)
  const f = fixture()
  for (const job of f.jobs.slice(3)) {
    for (const change of [
      { conclusion: 'skipped' },
      { conclusion: 'failure' },
      { head_sha: main },
      { run_attempt: 2 },
      { status: 'in_progress' },
      { name: 'unrelated' },
    ]) {
      const original = { ...job }
      Object.assign(job, change)
      expect(() => verifyRelease(f.get, main)).toThrow()
      Object.assign(job, original)
    }
  }
  f.jobs.push(f.jobs[3])
  expect(() => verifyRelease(f.get, main)).toThrow()
  f.jobs.pop()
  f.run.status = 'in_progress'
  expect(() => verifyRelease(f.get, main)).toThrow()
})

test('only a successful Vercel staging deployment of the tested SHA qualifies', async () => {
  const { verifyDeployment } = await import(entry)
  const f = fixture()
  expect(verifyDeployment(f.get, sha)).toBe(42)
  f.status.state = 'failure'
  expect(() => verifyDeployment(f.get, sha)).toThrow()
  f.status.state = 'success'
  f.deployment.environment = 'Preview'
  expect(() => verifyDeployment(f.get, sha)).toThrow()
  f.deployment.environment = 'staging'
  f.deployment.creator = { id: 1234 }
  expect(() => verifyDeployment(f.get, sha)).toThrow()
  expect(() => verifyDeployment(f.get, main)).toThrow()
})
