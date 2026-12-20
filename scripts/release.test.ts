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
const staged = { id: 'dpl_fixture', url: 'https://fixture.vercel.app' }

function run(command: string, overrides = {}, stageFirst = false) {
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
    writeFileSync(
      `${dir}/clock.mjs`,
      `import timers from 'node:timers/promises'
       import { syncBuiltinESMExports } from 'node:module'
       import { PassThrough } from 'node:stream'
       timers.setTimeout = async ms => console.log('wait', ms)
       syncBuiltinESMExports()
       globalThis.fetch = async (url, options) => {
         if (options.redirect !== 'manual') throw Error('Unexpected redirect policy')
         console.log('GET', String(url))
         switch (String(url)) {
           case 'https://billboard-source-ai.vercel.app/login':
             return new Response('<html data-dpl-id="' + process.env.LIVE_ID + '">' + process.env.LOGIN_HTML + '</html>')
           case 'https://billboard-source-ai.vercel.app/dashboard':
             return Response.redirect(process.env.DASHBOARD_LOCATION, Number(process.env.DASHBOARD_STATUS))
           case 'https://billboard-source-ai.vercel.app/api/passkey/list':
             return new Response(null, { status: Number(process.env.PROTECTED_STATUS) })
           default: throw Error('Unexpected production probe')
         }
       }
       if (process.env.ANSWERS) {
         const input = new PassThrough()
         input.isTTY = true
         Object.defineProperty(process, 'stdin', { value: input })
         const answers = process.env.ANSWERS.split(',')
         const write = process.stdout.write.bind(process.stdout)
         process.stdout.write = (text, ...args) => {
           if (String(text).endsWith('[y/N] ')) {
             if (!answers.length) throw Error('Unexpected prompt')
             if (text.startsWith('Promote ') && process.env.RERUN) process.env.CI_ATTEMPT = '3'
             queueMicrotask(() => input.write(answers.shift() + '\\n'))
           }
           return write(text, ...args)
         }
       }`,
    )
    stub(
      'gh',
      `if [ "$EMPTY_READS" -gt 0 ] && echo "$*" | grep -q promote-production-schema.yml &&
          [ "$(grep -c promote-production-schema.yml "$LOG")" -le "$EMPTY_READS" ]; then
        echo '{"workflow_runs":[]}'
        exit 0
      fi
      case "$*" in
      'api user') echo "{\\"id\\":$OWNER}";;
      *git/ref/heads/main*) echo '{"object":{"sha":"${sha}"}}';;
      *build-production.yml*) echo '{"workflow_runs":[{"id":789,"run_attempt":1,"event":"workflow_run","head_branch":"main","head_sha":"${sha}","conclusion":"success","display_title":"Production build for schema 123:1"}]}';;
      *runs/789/attempts/1/jobs*) printf '{"jobs":[{"name":"Staged %s","conclusion":"success","run_attempt":1}]}' "$RECEIPT";;
      *ci-cd.yml*) printf '{"workflow_runs":[{"id":456,"run_attempt":%s,"event":"push","head_branch":"main","head_sha":"${sha}","status":"completed","conclusion":"%s","html_url":"ci-url"}]}' "$CI_ATTEMPT" "$CI_RESULT";;
      *promote-production-schema.yml*)
        attempt=2
        if [ "$(grep -c promote-production-schema.yml "$LOG")" -le "$STALE_READS" ]; then
          attempt=1
          RESULT=failure
          RUN_ID=122
        fi
        printf '{"workflow_runs":[{"id":%s,"run_attempt":1,"display_title":"Production schema for CI 456 attempt %s","event":"workflow_run","head_branch":"main","head_sha":"${sha}","status":"completed","conclusion":"%s"}]}' "$RUN_ID" "$attempt" "$RESULT";;
      *attempts/1/jobs*) echo '{"jobs":[{"name":"Approve schema for ${sha}","run_attempt":1,"conclusion":"success","steps":[{"name":"Check production backup and apply approved schema (no data import)","conclusion":"success"}]}]}';;
      *) exit 2;; esac`,
    )
    stub(
      'git',
      `case "$1" in clone) exit 0;; rev-parse) echo "$HEAD_SHA";; *) exit 2;; esac`,
    )
    stub(
      'vercel',
      `case "$1 $2" in
        'api /v13/deployments/billboard-source-ai.vercel.app') printf '{"id":"%s","projectId":"${projectId}"}' "$PREVIOUS_ID";;
        'deploy '*) echo "$OUTPUT";; 'api '*) echo "$DEPLOYMENT";; 'promote '*) echo promoted;; *) exit 2;; esac`,
    )
    const invoke = (action: string, options: object) =>
      spawnSync(
        process.execPath,
        [
          '--import',
          `${dir}/clock.mjs`,
          'scripts/release.mjs',
          action,
          ...(action === 'promote-prod' ? ['dpl_fixture'] : []),
        ],
        {
          encoding: 'utf8',
          timeout: 10000,
          env: {
            NODE_ENV: 'test',
            EMPTY_READS: '0',
            STALE_READS: '0',
            CI_ATTEMPT: '2',
            CI_RESULT: 'success',
            HOME: dir,
            GITHUB_OUTPUT: log,
            OWNER: '15069297',
            OUTPUT: JSON.stringify(staged),
            PREVIOUS_ID: 'dpl_previous',
            LIVE_ID: staged.id,
            LOGIN_HTML:
              '<h1>Sign in</h1><form><input required type="email"></form>',
            DASHBOARD_STATUS: '307',
            DASHBOARD_LOCATION: 'https://billboard-source-ai.vercel.app/login',
            PROTECTED_STATUS: '401',
            PATH: `${dir}:${process.env.PATH}`,
            LOG: log,
            RESULT: 'success',
            RUN_ID: '123',
            HEAD_SHA: sha,
            DEPLOYMENT: JSON.stringify({
              id: 'dpl_fixture',
              projectId,
              readyState: 'READY',
              target: 'production',
              meta: { githubCommitSha: sha, githubCommitRef: 'main' },
            }),
            ...options,
          },
        },
      )
    if (stageFirst) {
      const build = invoke('build-prod', {})
      expect(build.status, build.stderr).toBe(0)
    }
    const result = invoke(command, overrides)
    return { ...result, calls: readFileSync(log, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('release waits through delayed schema scheduling before requesting approval', () => {
  const result = run('release', { EMPTY_READS: '3' })
  expect(result.stderr).toContain('interactive terminal')
  expect(result.stdout).toContain(`Production schema verified for ${sha}`)
  expect(result.calls).not.toContain('vercel')
})

test('migrate-prod accepts the final retry but stops if GitHub never queues the run', () => {
  const last = run('migrate-prod', { EMPTY_READS: '13' })
  expect(last.status, last.stderr).toBe(0)
  expect(last.stdout.match(/wait 5000/g)).toHaveLength(12)
  const missing = run('migrate-prod', { EMPTY_READS: '14' })
  expect(missing.status).toBe(1)
  expect(missing.stderr).toContain('Schema workflow has not started')
  expect(missing.calls).not.toContain('vercel')
})

test('failed main CI stops release without polling for schema approval', () => {
  const failed = run('release', { EMPTY_READS: '1', CI_RESULT: 'failure' })
  expect(failed.stderr).toContain('Check ci-url')
  expect(failed.calls.match(/promote-production-schema.yml/g)).toHaveLength(1)
  expect(failed.calls).not.toContain('vercel')
})

test('release waits for the new schema workflow instead of reporting an earlier failure', () => {
  const result = run('migrate-prod', { STALE_READS: '3' })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('wait 5000')
  expect(result.calls).toContain('/runs/123/attempts/1/jobs')
})

test('interactive release switches traffic only after separate promotion consent', () => {
  const declined = run('release', { ANSWERS: 'yes,no' })
  expect(declined.status, declined.stderr).toBe(0)
  expect(declined.calls).toContain('vercel deploy --prod --skip-domain')
  expect(declined.stdout).toContain('Promote dpl_fixture')
  expect(declined.calls).not.toContain('vercel promote')
  const approved = run('release', { ANSWERS: 'yes,y' })
  expect(approved.status, approved.stderr).toBe(0)
  expect(
    approved.calls.match(/vercel promote dpl_fixture --yes/g),
  ).toHaveLength(1)
})

test('a same-commit CI rerun during the promotion prompt invalidates approval', () => {
  const result = run('release', { ANSWERS: 'y,y', RERUN: '1' })
  expect(result.stdout).toContain('Promote dpl_fixture')
  expect(result.stderr).toMatch(/CI/)
  expect(result.calls).not.toContain('vercel promote')
})

test('local production builds stage the verified checkout without changing traffic', () => {
  const result = run('build-prod')
  expect(result.status, result.stderr).toBe(0)
  expect(result.calls).toContain('git clone')
  expect(result.calls).toContain('vercel deploy --prod --skip-domain')
  expect(result.calls).toContain('--json')
  expect(result.stdout).toContain('just promote-prod dpl_fixture')
  expect(result.calls).not.toContain('vercel promote')
  for (const options of [{ RESULT: 'failure' }, { HEAD_SHA: 'b'.repeat(40) }]) {
    const blocked = run('build-prod', options)
    expect(blocked.status).not.toBe(0)
    expect(blocked.calls).not.toContain('vercel deploy')
  }
})

test('the automatic build stages only the triggering verified main and never promotes', () => {
  const env = {
    GITHUB_SHA: sha,
    SCHEMA_RUN: '123:1',
    VERCEL_TOKEN: 'fixture',
    PROD_MIGRATIONS_ENABLED: '',
  }
  const result = run('build-ci', env)
  expect(result.status, result.stderr).toBe(0)
  expect(result.calls).toContain('vercel deploy --prod --skip-domain')
  expect(result.calls).toContain('--build-env SCHEMA_RUN=123:1')
  expect(result.calls).toContain('deployment=dpl_fixture\n')
  expect(result.calls).not.toContain('vercel promote')
  for (const override of [
    { GITHUB_SHA: 'b'.repeat(40) },
    { SCHEMA_RUN: '123:2' },
    { SCHEMA_RUN: '' },
    { VERCEL_TOKEN: '' },
    { RESULT: 'failure' },
  ]) {
    const blocked = run('build-ci', { ...env, ...override })
    expect(blocked.status).not.toBe(0)
    expect(blocked.calls).not.toContain('vercel deploy')
  }
})

const promotion = {
  GITHUB_WORKFLOW_REF:
    'john22n/billboard-source-ai/.github/workflows/build-production.yml@refs/heads/main',
  GITHUB_SHA: sha,
  SCHEMA_RUN: '123:1',
  VERCEL_TOKEN: 'fixture',
  DEPLOYMENT_ID: staged.id,
  PROD_MIGRATIONS_ENABLED: 'true',
}

test.each(['build-ci', 'promote-ci'])(
  'a production pause blocks %s retries before Vercel access',
  (action) => {
    const result = run(action, {
      ...promotion,
      GITHUB_RUN_ATTEMPT: '2',
      PROD_MIGRATIONS_ENABLED: 'false',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('PROD_MIGRATIONS_ENABLED')
    expect(result.calls).not.toContain('vercel ')
  },
)

test('CI promotes the verified build once and retries live checks without rebuilding', () => {
  const result = run('promote-ci', promotion)
  expect(result.status, result.stderr).toBe(0)
  expect(result.calls).not.toContain('vercel deploy')
  expect(result.calls.match(/vercel promote dpl_fixture --yes/g)).toHaveLength(
    1,
  )
  expect(result.stdout).toContain('dpl_previous')
  expect(result.stdout).toContain(
    'GET https://billboard-source-ai.vercel.app/dashboard',
  )
  const retry = run('promote-ci', { ...promotion, PREVIOUS_ID: staged.id })
  expect(retry.status, retry.stderr).toBe(0)
  expect(retry.calls).not.toMatch(/vercel (deploy|promote)/)
  expect(retry.stdout).toContain(
    'GET https://billboard-source-ai.vercel.app/login',
  )
})

test('CI rejects stale or untrusted promotions before switching traffic', () => {
  for (const override of [
    { GITHUB_WORKFLOW_REF: 'another workflow' },
    { GITHUB_SHA: 'b'.repeat(40) },
    { SCHEMA_RUN: '123:2' },
    { SCHEMA_RUN: '' },
    { CI_ATTEMPT: '3' },
    { DEPLOYMENT_ID: 'dpl_other' },
    { VERCEL_TOKEN: '' },
  ]) {
    const result = run('promote-ci', { ...promotion, ...override })
    expect(result.status).toBe(1)
    expect(result.calls).not.toMatch(/vercel (deploy|promote)/)
  }
})

test.each([
  '<h1>Login to your account</h1><form></form><input type="email">',
  '<template><form><input type="email"></form></template>',
  '<!-- <form><input type="email"></form> -->',
  '<div hidden><form><input type="email"></form></div>',
  '<form inert><input type="email"></form>',
])('rejects inactive or missing login markup: %s', (markup) => {
  const result = run('promote-ci', {
    ...promotion,
    LOGIN_HTML: markup,
  })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Missing production login form')
  expect(result.calls).not.toContain('vercel deploy')
})

test.each([
  { DASHBOARD_STATUS: '302' },
  { DASHBOARD_LOCATION: 'https://other.example/login' },
])('rejects an unexpected dashboard redirect: %o', (override) => {
  const result = run('promote-ci', { ...promotion, ...override })
  expect(result.status).toBe(1)
  expect(result.stdout).toContain(
    'GET https://billboard-source-ai.vercel.app/dashboard',
  )
  expect(result.stdout).not.toContain(
    'GET https://billboard-source-ai.vercel.app/api/passkey/list',
  )
  expect(result.calls).not.toContain('vercel deploy')
})

test.each([
  {
    override: { LIVE_ID: 'dpl_previous' },
    probe: '/login',
    diagnostic: `Production login is not serving ${staged.id}`,
  },
  {
    override: { PROTECTED_STATUS: '200' },
    probe: '/api/passkey/list',
    diagnostic: 'Expected passkey access denied',
  },
])(
  'rejects a failed $probe check without redeploying',
  ({ override, probe, diagnostic }) => {
    const result = run('promote-ci', { ...promotion, ...override })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain(
      `GET https://billboard-source-ai.vercel.app${probe}`,
    )
    expect(result.stderr).toContain(diagnostic)
    expect(result.calls.match(/vercel promote /g)).toHaveLength(1)
    expect(result.calls).not.toContain('vercel deploy')
  },
)

test('owner can confirm the exact automatic build for this schema attempt', () => {
  const env = { RECEIPT: staged.id, ANSWERS: 'y' }
  const result = run('promote-prod', env)
  expect(result.status, result.stderr).toBe(0)
  expect(result.calls).toContain('vercel promote dpl_fixture')
  for (const override of [
    { RECEIPT: 'dpl_other' },
    { RUN_ID: '124' },
    { ANSWERS: 'n' },
    { OWNER: '1234' },
  ]) {
    expect(run('promote-prod', { ...env, ...override }).calls).not.toContain(
      'vercel promote',
    )
  }
})

test('noninteractive Vercel output identifies the staged deployment by ID', () => {
  const result = run('build-prod', {
    OUTPUT: JSON.stringify({ status: 'ok', deployment: staged }),
  })
  expect(result.status, result.stderr).toBe(0)
  expect(result.calls).toContain('vercel api /v13/deployments/dpl_fixture')
  expect(result.stdout).toContain(staged.url)
  expect(run('build-prod', { OUTPUT: '{}' }).status).not.toBe(0)
})

test('matching Vercel labels alone cannot authorize an unrelated upload', () => {
  const result = run('promote-prod')
  expect(result.stderr).toMatch(/receipt/i)
  expect(result.calls).not.toContain('vercel promote')
  const stale = run('promote-prod', { RUN_ID: '124' }, true)
  expect(stale.stderr).toMatch(/receipt|superseded/i)
  expect(stale.calls).not.toContain('vercel promote')
})

test('only the owner can approve a recorded build, and approval still requires a terminal', () => {
  const denied = run('promote-prod', { OWNER: '1234' }, true)
  expect(denied.stderr).toMatch(/owner/i)
  expect(denied.calls).not.toContain('vercel promote')
  const allowed = run('promote-prod', {}, true)
  expect(allowed.stderr).toContain('interactive terminal')
  expect(allowed.calls).not.toContain('vercel promote')
  const release = run('release')
  expect(release.stderr).toContain('interactive terminal')
  expect(release.calls).not.toContain('vercel deploy')
})

test('local promotion rejects a different project, stale commit, preview or unfinished build before approval', () => {
  for (const override of [
    { id: 'dpl_other' },
    { projectId: 'other' },
    { meta: { githubCommitSha: 'b'.repeat(40), githubCommitRef: 'main' } },
    { target: 'preview' },
    { readyState: 'BUILDING' },
  ]) {
    const result = run(
      'promote-prod',
      {
        DEPLOYMENT: JSON.stringify({
          id: 'dpl_fixture',
          projectId,
          readyState: 'READY',
          target: 'production',
          meta: { githubCommitSha: sha, githubCommitRef: 'main' },
          ...override,
        }),
      },
      true,
    )
    expect(result.stderr).toContain('Deployment does not match')
    expect(result.calls).not.toContain('vercel promote')
  }
})
