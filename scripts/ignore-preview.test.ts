import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, test } from 'vitest'
import deployment from '../vercel.json'

test('only skips repeat previews with no deployable changes since the last successful build', () => {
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
  function decision(previous: string, branch = 'feature', target = 'preview') {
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
    expect(decision(base)).toBe(0)
    expect(decision(base, 'staging')).toBe(1)
    expect(decision(base, 'main')).toBe(1)
    expect(decision(base, 'release', 'production')).toBe(1)
    expect(decision('')).toBe(1)
    expect(decision('a'.repeat(40))).toBe(1)
    const app = commit('app/layout.tsx')
    commit('README.md')
    expect(decision(base)).toBe(1)
    expect(decision(app)).toBe(0)
    commit('vercel.json')
    expect(decision(app)).toBe(1)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
