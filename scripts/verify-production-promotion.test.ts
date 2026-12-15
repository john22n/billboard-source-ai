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
  'Verify staged release',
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
  const job = {
    id: 987,
    name: `Approve schema for ${sha}`,
    status: 'in_progress',
    run_attempt: 1,
    head_sha: sha,
  }
  const log_url = `https://github.com/${repository.full_name}/actions/runs/789/job/987`
  const statuses = ['in_progress', 'queued', 'waiting'].map((state) => ({
    state,
    log_url,
  }))
  const responses: Record<string, unknown> = {
    '/actions/runs/789/attempts/1/jobs': { jobs: [job] },
    [`/deployments?environment=cloud-sql-production&sha=${sha}&per_page=1`]: [
      {
        id: 777,
        sha,
        environment: 'cloud-sql-production',
        performed_via_github_app: { id: 15368 },
      },
    ],
    '/deployments/777/statuses': statuses,
    '/actions/workflows/ci-cd.yml': {
      id: 456,
      path: '.github/workflows/ci-cd.yml',
    },
    '/actions/runs/123': run,
    '/git/ref/heads/main': { object: { sha } },
    '/actions/runs/123/attempts/2/jobs?per_page=100&page=1': {
      total_count: jobs.length,
      jobs: jobs.slice(0, 3),
    },
    '/actions/runs/123/attempts/2/jobs?per_page=100&page=2': {
      total_count: jobs.length,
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
  return { env, event, fetch, run, jobs, responses, statuses, job }
}

test('a retry needs a fresh deployment gate for its own job and release', async () => {
  const { verifyProductionPromotion } = await import(entry)
  const f = fixture()
  f.env.GITHUB_RUN_ATTEMPT = '2'
  f.responses['/actions/runs/789/approvals'] = [
    {
      user: { login: 'john22n', id: 15069297 },
      state: 'approved',
      environments: [{ name: 'cloud-sql-production' }],
      comment: '',
    },
  ]
  f.job.run_attempt = 2
  f.responses['/actions/runs/789/attempts/2/jobs'] = { jobs: [f.job] }
  const verify = () =>
    verifyProductionPromotion({ ...f, requireApproval: true })
  await expect(verify()).resolves.toMatchObject({ releaseCommit: sha })
  f.job.id = 988
  await expect(verify()).rejects.toThrow(/approval/i)
  f.job.id = 987
  f.job.name = `Approve schema for ${'b'.repeat(40)}`
  await expect(verify()).rejects.toThrow(/approval/i)
  f.job.name = `Approve schema for ${sha}`
  f.job.run_attempt = 1
  await expect(verify()).rejects.toThrow(/approval/i)
  f.job.run_attempt = 2
  f.statuses.pop()
  await expect(verify()).rejects.toThrow(/approval/i)
})

test('backup check requires a successful production backup within 24 hours', async () => {
  const modulePath = './migrate-production-schema.mjs'
  const { verifyProductionBackup } = await import(modulePath)
  const now = Date.parse('2026-12-13T00:00:00Z')
  const backup = {
    instance: 'billboard-source-db-prod',
    id: '123',
    status: 'SUCCESSFUL',
    endTime: '2026-12-12T00:00:00Z',
  }
  const check = (items: unknown[]) =>
    verifyProductionBackup(
      {
        async request({ url }: { url: string }) {
          expect(url).toContain(
            '/projects/cs-poc-l0o7at4xalxqxcyxekiay2j/instances/billboard-source-db-prod/backupRuns',
          )
          return { data: { items } }
        },
      },
      now,
    )
  const running = { ...backup, status: 'RUNNING' }
  await expect(check([running, backup])).resolves.toEqual(backup)
  await expect(
    verifyProductionBackup({
      async request() {
        throw new Error('Forbidden')
      },
    }),
  ).rejects.toThrow(/cloudsql.backupRuns.list/)
  for (const items of [
    [],
    [running],
    [{ ...backup, status: 'FAILED' }],
    [{ ...backup, instance: 'billboard-source-db-dev' }],
    [{ ...backup, endTime: '2026-12-11T23:59:59Z' }],
    [{ ...backup, endTime: '2026-12-13T00:00:01Z' }],
    [{ ...backup, endTime: 'invalid' }],
  ])
    await expect(check(items)).rejects.toThrow(/backup/i)
})

test('promotion uses the tested source SHA and rejects skipped staging verification despite overall success', async () => {
  const { verifyProductionPromotion } = await import(entry)
  const f = fixture()
  expect(await verifyProductionPromotion(f)).toEqual({
    releaseCommit: sha,
    runId: 123,
    runAttempt: 2,
  })
  f.jobs[4].conclusion = 'skipped'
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
      f.jobs[4].name = f.jobs[3].name
    },
  ],
  [
    'incomplete pagination',
    (f: ReturnType<typeof fixture>) => {
      f.responses['/actions/runs/123/attempts/2/jobs?per_page=100&page=2'] = {
        total_count: f.jobs.length,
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

test('approved workflow_run CLI validates the reviewer and checkout without requiring a comment', () => {
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const dir = mkdtempSync(resolve('.amp/in/orb-backup/promotion-cli-'))
  const cwd = join(dir, 'checkout')
  mkdirSync(join(cwd, 'scripts'), { recursive: true })
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'dir')
  for (const file of [
    'migrate-production-schema.mjs',
    'release-policy.mjs',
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
    const approval = {
      user: { login: 'john22n', id: 15069297 },
      state: 'approved',
      environments: [{ name: 'cloud-sql-production' }],
      comment: '',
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
    expect(invoke([{ ...approval, comment: 'Looks good' }]).status).toBe(0)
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
    ]) {
      const rejected = invoke(reviews)
      expect(rejected.status).not.toBe(0)
      expect(rejected.stderr).toMatch(/approval/i)
      expect(rejected.stderr).not.toContain('authentication-boundary')
    }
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
