import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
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
    GITHUB_ACTOR: 'john22n',
    GITHUB_ACTOR_ID: '15069297',
    GITHUB_RUN_ID: '789',
    GITHUB_RUN_ATTEMPT: '1',
    GH_TOKEN: 'synthetic-token',
    PROD_MIGRATIONS_ENABLED: '',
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

test.each([
  [
    'untrusted context',
    (f: ReturnType<typeof fixture>) => {
      f.env.GITHUB_EVENT_NAME = 'push'
    },
  ],
  [
    'disabled promotion',
    (f: ReturnType<typeof fixture>) => {
      f.env.PROD_MIGRATIONS_ENABLED = 'false'
    },
  ],
  [
    'PR source',
    (f: ReturnType<typeof fixture>) => {
      f.run.event = 'pull_request'
    },
  ],
  [
    'other branch',
    (f: ReturnType<typeof fixture>) => {
      f.run.head_branch = 'preview'
    },
  ],
  [
    'foreign repository',
    (f: ReturnType<typeof fixture>) => {
      f.run.head_repository = { ...repository, id: 42 }
    },
  ],
  [
    'wrong workflow',
    (f: ReturnType<typeof fixture>) => {
      f.run.workflow_id = 42
    },
  ],
  [
    'failed run',
    (f: ReturnType<typeof fixture>) => {
      f.run.conclusion = 'failure'
    },
  ],
  [
    'incomplete run',
    (f: ReturnType<typeof fixture>) => {
      f.run.status = 'in_progress'
    },
  ],
  [
    'newer attempt',
    (f: ReturnType<typeof fixture>) => {
      f.run.run_attempt = 3
    },
  ],
  [
    'different source SHA',
    (f: ReturnType<typeof fixture>) => {
      f.run.head_sha = 'c'.repeat(40)
    },
  ],
  [
    'main advanced during approval',
    (f: ReturnType<typeof fixture>) => {
      f.responses['/git/ref/heads/main'] = { object: { sha: 'd'.repeat(40) } }
    },
  ],
  [
    'duplicate required job',
    (f: ReturnType<typeof fixture>) => {
      f.jobs[5].name = f.jobs[4].name
    },
  ],
  [
    'incomplete pagination',
    (f: ReturnType<typeof fixture>) => {
      f.responses['/actions/runs/123/attempts/2/jobs?per_page=100&page=2'] = {
        total_count: 6,
        jobs: [],
      }
    },
  ],
])('rejects %s without admitting a release', async (_name, mutate) => {
  const { verifyProductionPromotion } = await import(entry)
  const f = fixture()
  mutate(f)
  await expect(verifyProductionPromotion(f)).rejects.toThrow()
})

test('approved workflow_run CLI validates release evidence and checkout before authentication, without a TTY', () => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = mkdtempSync(resolve('.amp/in/orb-backup/promotion-cli-'))
  const cwd = join(dir, 'checkout')
  mkdirSync(join(cwd, 'scripts'), { recursive: true })
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'dir')
  for (const file of [
    'migrate-production-schema.mjs',
    'verify-production-promotion.mjs',
  ]) {
    copyFileSync(join('scripts', file), join(cwd, 'scripts', file))
  }
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  try {
    git('init')
    git('config', 'commit.gpgsign', 'false')
    git('add', 'scripts')
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      'commit',
      '-m',
      'Synthetic release',
    )
    const release = git('rev-parse', 'HEAD')
    const f = fixture()
    const eventPath = join(dir, 'event.json')
    writeFileSync(eventPath, JSON.stringify(f.event).replaceAll(sha, release))
    const loader = join(dir, 'http.mjs')
    writeFileSync(
      loader,
      `const responses = ${JSON.stringify(f.responses).replaceAll(sha, release)};
globalThis.fetch = async (url) => {
 const key = url.replace('https://api.github.com/repos/john22n/billboard-source-ai', '');
 if (key === '/actions/runs/789/approvals') return Response.json(JSON.parse(process.env.TEST_REVIEWS));
 if (!(key in responses)) throw new Error('Unexpected network request');
 return new Response(JSON.stringify(responses[key]), {status: 200});
};`,
    )
    const evidence = {
      releaseCommit: release,
      backupReference: 'fixture-backup',
      restoreEvidence: 'fixture-restore',
      rollbackPlan: 'fixture-rollback',
    }
    const approval = {
      user: { login: 'john22n', id: 15069297 },
      state: 'approved',
      environments: [{ name: 'cloud-sql-production' }],
      comment: JSON.stringify(evidence),
    }
    const invoke = (reviews: unknown[], verifyOnly = true) =>
      spawnSync(
        process.execPath,
        [
          '--import',
          loader,
          'scripts/migrate-production-schema.mjs',
          '--github-release',
          ...(verifyOnly ? ['--verify-only'] : []),
        ],
        {
          cwd,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            NODE_ENV: 'test',
            HOME: dir,
            ...f.env,
            GITHUB_EVENT_PATH: eventPath,
            TEST_REVIEWS: JSON.stringify(reviews),
            GOOGLE_APPLICATION_CREDENTIALS: join(
              dir,
              'authentication-boundary.json',
            ),
          },
        },
      )
    const admitted = invoke([approval])
    expect(admitted.stderr).toBe('')
    expect(admitted.status).toBe(0)
    f.env.GITHUB_ACTOR = 'other-developer'
    f.env.GITHUB_ACTOR_ID = '1234'
    expect(invoke([approval]).status).toBe(0)
    for (const reviews of [
      [],
      [approval, approval],
      [{ ...approval, state: 'pending' }],
      [{ ...approval, state: 'rejected' }],
      [{ ...approval, user: { login: 'other-developer', id: 1234 } }],
      [{ ...approval, environments: [{ name: 'dev' }] }],
      [{ ...approval, comment: 'approved' }],
      [{ ...approval, comment: '{}' }],
      [
        {
          ...approval,
          comment: JSON.stringify({
            ...evidence,
            releaseCommit: 'e'.repeat(40),
          }),
        },
      ],
    ]) {
      const rejected = invoke(reviews)
      expect(rejected.status).not.toBe(0)
      expect(rejected.stderr).toMatch(/approval/i)
      expect(rejected.stderr).not.toContain('authentication-boundary')
    }
    f.env.GITHUB_RUN_ATTEMPT = '2'
    expect(invoke([approval]).stderr).toMatch(/approval/i)
    f.env.GITHUB_RUN_ATTEMPT = '1'
    f.env.PROD_MIGRATIONS_ENABLED = 'true'
    const authentication = invoke([approval], false)
    expect(authentication.status).not.toBe(0)
    expect(authentication.stderr).toContain('authentication-boundary.json')
    writeFileSync(join(cwd, 'unreviewed.txt'), 'unreviewed')
    expect(invoke([approval]).stderr).toContain('clean reviewed checkout')
    git('add', 'unreviewed.txt')
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      'commit',
      '-m',
      'Different checkout',
    )
    expect(invoke([approval]).stderr).toContain('Checkout differs')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
