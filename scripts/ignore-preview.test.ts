import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, test } from 'vitest'
import deployment from '../vercel.json'

test('Vercel keeps the Git history and preview command but excludes local secrets', () => {
  const ignored = execFileSync(
    'git',
    [
      '-c',
      `core.excludesFile=${resolve('.vercelignore')}`,
      'check-ignore',
      '--no-index',
      '.git/HEAD',
      '.git/objects/pack/history.pack',
      'scripts/ignore-preview.sh',
      '.env.local',
      '.github/workflows/ci-cd.yml',
    ],
    { encoding: 'utf8' },
  )
  expect(ignored.trim().split('\n')).toEqual([
    '.env.local',
    '.github/workflows/ci-cd.yml',
  ])
})

test('skips ordinary preview branches while keeping production, staging, main, and preview/* opt-ins', () => {
  const scratch = resolve('.amp/in/orb-backup')
  mkdirSync(scratch, { recursive: true })
  const cwd = mkdtempSync(`${scratch}/preview-`)
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  function commit(file: string) {
    const path = resolve(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'fixture')
    git('add', file)
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      file,
    )
    return git('rev-parse', 'HEAD')
  }
  function decision(
    previous: string,
    branch = 'preview/demo',
    target = 'preview',
  ) {
    const command =
      'ignoreCommand' in deployment
        ? String(deployment.ignoreCommand)
        : 'exit 1'
    return spawnSync('sh', ['-c', command], {
      env: {
        ...env,
        GIT_DIR: resolve(cwd, '.git'),
        GIT_WORK_TREE: cwd,
        VERCEL_ENV: target,
        VERCEL_GIT_COMMIT_REF: branch,
        VERCEL_GIT_PREVIOUS_SHA: previous,
      },
    }).status
  }
  try {
    git('init', '-q', '-b', 'feature')
    const base = commit('app/page.tsx')
    commit('docs/setup.md')
    commit('lib/example.test.ts')
    commit('.github/workflows/check.yml')
    commit('justfile')
    commit('mise.toml')
    commit('.fallowrc.json')
    commit('.husky/pre-commit')
    commit('scripts/open-pr.sh')
    commit('scripts/verify-staging.mjs')
    commit('scripts/release-policy.mjs')

    // Ordinary branches skip preview builds even on first push or app changes.
    for (const branch of [
      'feature',
      'fix/login',
      'chore/docs',
      'refactor/auth',
      'preview/',
    ]) {
      expect(decision('', branch), `${branch} first push`).toBe(0)
      expect(decision(base, branch), `${branch} docs`).toBe(0)
      expect(decision('a'.repeat(40), branch), `${branch} missing sha`).toBe(0)
    }

    // Production, staging, main, and unset refs always build.
    expect(decision(base, 'staging')).toBe(1)
    expect(decision(base, 'main')).toBe(1)
    expect(decision(base, '')).toBe(1)
    expect(decision(base, 'release', 'production')).toBe(1)
    expect(decision(base, 'feature', 'production')).toBe(1)

    // Opt-in preview/* branches skip non-deployable repeats and build real changes.
    expect(decision(base, 'preview/demo')).toBe(0)
    expect(decision('', 'preview/demo')).toBe(1)
    expect(decision('a'.repeat(40), 'preview/demo')).toBe(1)

    const app = commit('app/layout.tsx')
    expect(decision(base, 'feature')).toBe(0)
    expect(decision('', 'fix/login')).toBe(0)
    commit('README.md')
    expect(decision(base, 'preview/demo')).toBe(1)
    expect(decision(app, 'preview/demo')).toBe(0)
    for (const input of [
      'vercel.json',
      '.vercelignore',
      'scripts/ignore-preview.sh',
      'scripts/verify-production-build.mjs',
      'pnpm-lock.yaml',
      'new-runtime/entry.ts',
    ]) {
      const before = git('rev-parse', 'HEAD')
      commit(input)
      expect(decision(before, 'preview/demo'), `preview/* ${input}`).toBe(1)
      expect(decision(before, 'feature'), `feature ${input}`).toBe(0)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
