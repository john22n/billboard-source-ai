import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'

function run(base: string, overrides = {}) {
  const root = resolve('.amp/in/orb-backup')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(`${root}/open-pr-`)
  const log = `${dir}/calls`
  try {
    for (const [name, script] of Object.entries({
      git: `case "$1" in branch) echo "$BRANCH";; push) exit "$PUSH_STATUS";; *) exit 2;; esac`,
      gh: `case "$1 $2" in api*) echo abc;; 'pr list') echo "$EXISTING";; 'pr create') echo created;; *) exit 2;; esac`,
      node: `test "$GITHUB_SHA" = abc && test "$*" = 'scripts/verify-staging.mjs release' || exit 2; exit "$VERIFY_STATUS"`,
    })) {
      writeFileSync(
        `${dir}/${name}`,
        `#!/bin/sh\necho "${name} $*" >> "$LOG"\n${script}`,
        { mode: 0o755 },
      )
    }
    const result = spawnSync('bash', ['scripts/open-pr.sh', base], {
      encoding: 'utf8',
      env: {
        NODE_ENV: 'test',
        PATH: `${dir}:${process.env.PATH}`,
        LOG: log,
        BRANCH: 'fix/example',
        PUSH_STATUS: '0',
        VERIFY_STATUS: '0',
        ...overrides,
      },
    })
    return { ...result, calls: readFileSync(log, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('feature PRs refuse protected branches, detached HEAD and failed pushes', () => {
  for (const BRANCH of ['main', 'staging', '']) {
    const result = run('staging', { BRANCH })
    expect(result.status).not.toBe(0)
    expect(result.calls).not.toMatch(/git push|gh pr/)
  }
  expect(run('staging', { PUSH_STATUS: '1' }).calls).not.toContain('gh pr')
})

test('feature pushes reuse the existing PR or open one to staging', () => {
  const result = run('staging', { EXISTING: 'https://example.org/pr/1' })
  expect(result.status).toBe(0)
  expect(result.stdout.trim()).toBe('https://example.org/pr/1')
  expect(result.calls).toContain(
    'git push -u origin HEAD:refs/heads/fix/example',
  )
  expect(result.calls).not.toContain('gh pr create')
  expect(run('staging').calls).toMatch(
    /gh pr create .*--base staging --head fix\/example/,
  )
})

test('release PRs require successful verification of remote staging and never push', () => {
  const failed = run('main', { VERIFY_STATUS: '1' })
  expect(failed.status).not.toBe(0)
  expect(failed.calls).not.toMatch(/git push|gh pr/)
  const result = run('main')
  expect(result.status).toBe(0)
  expect(result.calls).not.toContain('git push')
  expect(result.calls).toMatch(/gh pr create .*--base main --head staging/)
})
