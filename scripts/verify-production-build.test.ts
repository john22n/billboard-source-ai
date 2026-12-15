import { readFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'
import { verifyProductionBuild } from './verify-production-build.mjs'

const sha = 'a'.repeat(40)
const env = {
  VERCEL_ENV: 'production',
  VERCEL_GIT_COMMIT_REF: 'main',
  VERCEL_GIT_COMMIT_SHA: sha,
}
const run = {
  id: 123,
  display_title: 'Production schema for CI 456 attempt 3',
  run_attempt: 2,
  event: 'workflow_run',
  head_branch: 'main',
  head_sha: sha,
  status: 'completed',
  conclusion: 'success',
}
const ci = { ...run, event: 'push', id: 456, run_attempt: 3 }
const job = {
  name: `Approve schema for ${sha}`,
  conclusion: 'success',
  run_attempt: 2,
  steps: [
    {
      name: 'Check production backup and apply approved schema (no data import)',
      conclusion: 'success',
    },
  ],
}

async function check(
  overrides = {},
  candidate = run,
  migration = job,
  main = sha,
  evidence: (typeof job)[] = [],
  source = ci,
) {
  const api = 'https://api.github.com/repos/john22n/billboard-source-ai'
  const replies = new Map<string, unknown>([
    [
      `${api}/actions/workflows/ci-cd.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`,
      { workflow_runs: [source] },
    ],
    [
      `${api}/actions/workflows/promote-production-schema.yml/runs?head_sha=${sha}&per_page=1`,
      { workflow_runs: [candidate] },
    ],
    [
      `${api}/actions/runs/123/attempts/2/jobs`,
      { jobs: [migration, ...evidence] },
    ],
    [`${api}/git/ref/heads/main`, { object: { sha: main } }],
  ])
  const fetch = vi.fn(async (url: unknown) =>
    replies.has(String(url))
      ? Response.json(replies.get(String(url)))
      : new Response(null, { status: 403 }),
  )
  await verifyProductionBuild({
    env: { NODE_ENV: 'test', ...env, ...overrides },
    fetch,
  })
  return fetch.mock.calls.length
}

test('only main waits for GitHub to start Vercel and the build still checks the gate', () => {
  const config = JSON.parse(readFileSync('vercel.json', 'utf8'))
  expect(config.git?.deploymentEnabled).toEqual({ main: false })
  expect(config.buildCommand).toBe(
    'node scripts/verify-production-build.mjs && pnpm exec next build --webpack',
  )
})

test('the schema workflow identifies its triggering CI run and attempt', () => {
  expect(
    readFileSync('.github/workflows/promote-production-schema.yml', 'utf8'),
  ).toContain(
    'run-name: Production schema for CI ${{ github.event.workflow_run.id }} attempt ${{ github.event.workflow_run.run_attempt }}',
  )
})

test('even a pinned successful schema run cannot outlive its main CI attempt', async () => {
  for (const source of [
    { ...ci, status: 'queued' },
    { ...ci, conclusion: 'failure' },
    { ...ci, status: 'in_progress', run_attempt: 4 },
    { ...ci, conclusion: 'failure', run_attempt: 4 },
    { ...ci, run_attempt: 4 },
    { ...ci, id: 457 },
    { ...ci, head_sha: 'b'.repeat(40) },
    { ...ci, event: 'pull_request' },
    { ...ci, head_branch: 'staging' },
  ]) {
    await expect(
      check({ SCHEMA_RUN: '123:2' }, run, job, sha, [], source),
    ).rejects.toThrow(/CI/)
  }
  await expect(check({}, { ...run, display_title: '' })).rejects.toThrow(/CI/)
})

test('an outdated schema completion cannot start another production build', async () => {
  expect(await check({ SCHEMA_RUN: '123:2' })).toBe(4)
  await expect(check({ SCHEMA_RUN: '123:1' })).rejects.toThrow(/superseded/)
  await expect(check({ SCHEMA_RUN: '122:2' })).rejects.toThrow(/superseded/)
})

test('only the current migrated release builds for production', async () => {
  expect(await check()).toBe(4)
  expect(await check({ VERCEL_ENV: 'preview' })).toBe(0)
  expect(await check({ VERCEL_ENV: 'staging' })).toBe(0)
  await expect(check({ VERCEL_ENV: '' })).rejects.toThrow()
  await expect(check({ VERCEL_GIT_COMMIT_REF: 'staging' })).rejects.toThrow()
  await expect(check({ VERCEL_GIT_COMMIT_SHA: '' })).rejects.toThrow()
  await expect(check({}, run, job, 'b'.repeat(40))).rejects.toThrow()
  await expect(
    check({}, { ...run, head_sha: 'b'.repeat(40) }),
  ).rejects.toThrow()
  await expect(check({}, { ...run, id: 404 })).rejects.toThrow()
})

test('skipping migration requires explicit read-only proof for this attempt and commit', async () => {
  const skipped = { ...job, conclusion: 'skipped', steps: [] }
  const proof = {
    ...job,
    name: `Check production journal for ${sha}`,
    steps: [
      { name: 'Production journal matches release', conclusion: 'success' },
    ],
  }
  expect(await check({}, run, skipped, sha, [proof])).toBe(4)
  const unresolved = {
    ...skipped,
    name: 'Approve schema for ${{ needs.candidate.outputs.release-sha }}',
  }
  expect(await check({}, run, unresolved, sha, [proof])).toBe(4)
  await expect(check({}, run, unresolved)).rejects.toThrow()
  await expect(
    check({}, run, { ...job, name: unresolved.name }, sha, [proof]),
  ).rejects.toThrow()
  for (const invalid of [
    { ...proof, run_attempt: 1 },
    { ...proof, name: `Check production journal for ${'b'.repeat(40)}` },
    { ...proof, conclusion: 'failure' },
    { ...proof, steps: [{ ...proof.steps[0], conclusion: 'skipped' }] },
  ])
    await expect(check({}, run, skipped, sha, [invalid])).rejects.toThrow()
  await expect(
    check({}, run, { ...job, conclusion: 'failure' }, sha, [proof]),
  ).rejects.toThrow()
})

test('a green workflow without a successful apply for this release cannot ship', async () => {
  for (const conclusion of ['waiting', 'failure', 'cancelled', 'skipped']) {
    await expect(check({}, { ...run, conclusion })).rejects.toThrow()
    await expect(check({}, run, { ...job, conclusion })).rejects.toThrow()
    await expect(
      check({}, run, { ...job, steps: [{ ...job.steps[0], conclusion }] }),
    ).rejects.toThrow()
  }
  await expect(check({}, run, { ...job, run_attempt: 1 })).rejects.toThrow()
  await expect(
    check({}, run, { ...job, name: `Approve schema for ${'b'.repeat(40)}` }),
  ).rejects.toThrow()
})
