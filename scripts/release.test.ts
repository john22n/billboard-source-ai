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

const sha = 'a'.repeat(40)
const projectId = 'prj_Kf3gkhf6EnJKEkC4WnJZfe723dVk'

function run(command: string, overrides = {}) {
  const root = resolve('.amp/in/orb-backup')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(`${root}/release-test-`)
  const log = `${dir}/calls`
  writeFileSync(log, '')
  function stub(name: string, script: string) {
    writeFileSync(
      `${dir}/${name}`,
      `#!/bin/sh\necho "${name} $*" >> "$LOG"\n${script}`,
      { mode: 0o755 },
    )
  }
  try {
    stub(
      'gh',
      `case "$*" in
      *git/ref/heads/main*) echo '{"object":{"sha":"${sha}"}}';;
      *promote-production-schema.yml*) echo "{\\"workflow_runs\\":[{\\"id\\":123,\\"run_attempt\\":1,\\"event\\":\\"workflow_run\\",\\"head_branch\\":\\"main\\",\\"head_sha\\":\\"${sha}\\",\\"status\\":\\"completed\\",\\"conclusion\\":\\"$RESULT\\"}]}";;
      *attempts/1/jobs*) echo '{"jobs":[{"name":"Approve schema for ${sha}","run_attempt":1,"conclusion":"success","steps":[{"name":"Check production backup and apply approved schema (no data import)","conclusion":"success"}]}]}';;
      *) exit 2;; esac`,
    )
    stub(
      'git',
      `case "$1" in clone) exit 0;; rev-parse) echo "$HEAD_SHA";; *) exit 2;; esac`,
    )
    stub(
      'vercel',
      `case "$1" in deploy) echo https://fixture.vercel.app;; api) echo "$DEPLOYMENT";; *) exit 2;; esac`,
    )
    const result = spawnSync(
      process.execPath,
      [
        'scripts/release.mjs',
        command,
        ...(command === 'promote-prod' ? ['dpl_fixture'] : []),
      ],
      {
        encoding: 'utf8',
        env: {
          NODE_ENV: 'test',
          PATH: `${dir}:${process.env.PATH}`,
          LOG: log,
          RESULT: 'success',
          HEAD_SHA: sha,
          DEPLOYMENT: JSON.stringify({
            id: 'dpl_fixture',
            projectId,
            readyState: 'READY',
            target: 'production',
            meta: { githubCommitSha: sha, githubCommitRef: 'main' },
          }),
          ...overrides,
        },
      },
    )
    return { ...result, calls: readFileSync(log, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('local production builds stage the verified checkout without changing traffic', () => {
  const result = run('build-prod')
  expect(result.status, result.stderr).toBe(0)
  expect(result.calls).toContain('git clone')
  expect(result.calls).toContain('vercel deploy --prod --skip-domain')
  expect(result.calls).not.toContain('vercel promote')
  for (const options of [{ RESULT: 'failure' }, { HEAD_SHA: 'b'.repeat(40) }]) {
    const blocked = run('build-prod', options)
    expect(blocked.status).not.toBe(0)
    expect(blocked.calls).not.toContain('vercel deploy')
  }
})

test('local promotion rejects a different project, stale commit, preview or unfinished build before approval', () => {
  for (const override of [
    { projectId: 'other' },
    { meta: { githubCommitSha: 'b'.repeat(40), githubCommitRef: 'main' } },
    { target: 'preview' },
    { readyState: 'BUILDING' },
  ]) {
    const result = run('promote-prod', {
      DEPLOYMENT: JSON.stringify({
        id: 'dpl_fixture',
        projectId,
        readyState: 'READY',
        target: 'production',
        meta: { githubCommitSha: sha, githubCommitRef: 'main' },
        ...override,
      }),
    })
    expect(result.stderr).toContain('Deployment does not match')
    expect(result.calls).not.toContain('vercel promote')
  }
})
