import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { ownerId } from './release-policy.mjs'
import {
  mainCiPath,
  matchesCiAttempt,
  verifyProductionBuild,
} from './verify-production-build.mjs'

const repo = 'john22n/billboard-source-ai'
const projectId = 'prj_Kf3gkhf6EnJKEkC4WnJZfe723dVk'
const teamId = 'team_FBugBR74EEZc5vg6n78fLVSo'
const receipts = resolve(homedir(), '.local/state/billboard-source-ai/receipts')

function output(command, args, cwd, env) {
  return execFileSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim()
}

function github(path) {
  return JSON.parse(output('gh', ['api', `repos/${repo}${path}`]))
}

function latest(workflow, sha) {
  const path =
    workflow === 'ci-cd'
      ? mainCiPath(sha)
      : `/actions/workflows/${workflow}.yml/runs?head_sha=${sha}&per_page=1`
  return github(path).workflow_runs[0]
}

function status(sha) {
  console.log('Staging:', github('/git/ref/heads/staging').object.sha)
  for (const name of ['ci-cd', 'promote-production-schema']) {
    const run = latest(name, sha)
    if (run) console.log(name, run.conclusion ?? run.status, run.html_url)
    else console.log(name, 'not started')
  }
}

async function findSchemaRun(sha) {
  let run = latest('promote-production-schema', sha)
  const ci = latest('ci-cd', sha)
  assert(ci, 'Main CI has not started yet. Retry after the push is visible.')
  watch(ci)
  if (matchesCiAttempt(run, ci)) return run

  // GitHub queues workflow_run asynchronously after CI completes.
  console.log('Checking for the production schema workflow…')
  run = latest('promote-production-schema', sha)
  for (let retry = 0; !matchesCiAttempt(run, ci) && retry < 12; retry++) {
    await delay(5_000)
    run = latest('promote-production-schema', sha)
  }
  assert(
    matchesCiAttempt(run, ci),
    `Schema workflow has not started for ${sha}, CI ${ci.id} attempt ${ci.run_attempt}. Check GitHub Actions and retry.`,
  )
  return run
}

async function waitForSchema(sha, action) {
  if (!['release', 'migrate-prod'].includes(action)) return
  const run = await findSchemaRun(sha)
  console.log('Approve pending SQL only if GitHub requests it:', run.html_url)
  watch(run)
  return `${run.id}:${run.run_attempt}`
}

function watch(run) {
  if (run.status === 'completed') {
    assert.equal(run.conclusion, 'success', `Check ${run.html_url}`)
    return
  }
  execFileSync(
    'gh',
    [
      'run',
      'watch',
      String(run.id),
      '-R',
      repo,
      '--exit-status',
      '--interval',
      '15',
    ],
    { stdio: 'inherit' },
  )
}

async function verify(sha, attempt) {
  const verified = await verifyProductionBuild({
    env: {
      VERCEL_ENV: 'production',
      VERCEL_GIT_COMMIT_REF: 'main',
      VERCEL_GIT_COMMIT_SHA: sha,
      SCHEMA_RUN: attempt,
    },
    fetch: async (url) => Response.json(JSON.parse(output('gh', ['api', url]))),
  })
  console.log('Production schema verified for', sha)
  return verified
}

function vercel(args, cwd) {
  return output('vercel', [...args, '--scope', teamId], cwd, {
    ...process.env,
    VERCEL_ORG_ID: teamId,
    VERCEL_PROJECT_ID: projectId,
  })
}

function requireOwner() {
  const user = JSON.parse(output('gh', ['api', 'user']))
  assert.equal(user.id, ownerId, 'Sign in with the repository owner account')
}

function verifyDeployment(id, sha) {
  assert.match(id, /^dpl_[a-zA-Z0-9]+$/)
  const result = JSON.parse(vercel(['api', `/v13/deployments/${id}`, '--raw']))
  assert.deepEqual(
    [
      result.id,
      result.projectId,
      result.target,
      result.readyState,
      result.meta?.githubCommitSha,
      result.meta?.githubCommitRef,
    ],
    [id, projectId, 'production', 'READY', sha, 'main'],
    `Deployment does not match ready production build for ${sha}`,
  )
}

function build(sha, attempt, automatic = false) {
  if (automatic)
    assert(process.env.VERCEL_TOKEN, 'Missing production-build VERCEL_TOKEN')
  else requireOwner()
  const root = resolve('.amp/in/orb-backup')
  mkdirSync(root, { recursive: true })
  const cwd = mkdtempSync(`${root}/production-`)
  try {
    output('git', [
      'clone',
      '--depth=1',
      '--branch',
      'main',
      `https://github.com/${repo}.git`,
      cwd,
    ])
    assert.equal(
      output('git', ['rev-parse', 'HEAD'], cwd),
      sha,
      'Main advanced during checkout',
    )
    const response = JSON.parse(
      vercel(
        [
          'deploy',
          '--prod',
          '--skip-domain',
          '--yes',
          '--json',
          '--build-env',
          `SCHEMA_RUN=${attempt}`,
          '--meta',
          'githubCommitRef=main',
          '--meta',
          `githubCommitSha=${sha}`,
        ],
        cwd,
      ),
    )
    const { id, url } = response.deployment ?? response
    verifyDeployment(id, sha)
    console.log('Staged:', url)
    if (automatic) {
      appendFileSync(process.env.GITHUB_OUTPUT, `deployment=${id}\n`)
      return id
    }
    // Only this clean checkout can issue a receipt. Vercel metadata alone is caller-supplied.
    mkdirSync(receipts, { recursive: true, mode: 0o700 })
    writeFileSync(
      resolve(receipts, id),
      JSON.stringify({ id, projectId, sha, attempt }),
      { mode: 0o600 },
    )
    console.log(`To promote later: just promote-prod ${id}`)
    return id
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

async function confirm(question) {
  assert(process.stdin.isTTY, 'Approval requires an interactive terminal')
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  try {
    return /^y(es)?$/i.test(
      (await terminal.question(`${question} [y/N] `)).trim(),
    )
  } finally {
    terminal.close()
  }
}

async function main(action, id) {
  const sha = github('/git/ref/heads/main').object.sha
  console.log('Main:', sha)
  if (action === 'status') return status(sha)
  if (action === 'build-ci') {
    assert.equal(process.env.GITHUB_SHA, sha, 'Main advanced before build')
    assert(process.env.SCHEMA_RUN, 'Missing triggering schema attempt')
    return build(sha, await verify(sha, process.env.SCHEMA_RUN), true)
  }
  const attempt = await verify(sha, await waitForSchema(sha, action))
  if (['check-prod', 'migrate-prod'].includes(action)) return
  await release(action, sha, attempt, id)
}

async function release(action, sha, attempt, id) {
  if (action === 'promote-prod') return promote(id, sha, attempt)
  if (action === 'build-prod') return build(sha, attempt)
  assert.equal(action, 'release')
  if (!(await confirm(`Build ${sha} without changing traffic?`))) return
  await verify(sha, attempt)
  await promote(build(sha, attempt), sha, attempt)
}

function verifyReceipt(id, sha, attempt) {
  const path = resolve(receipts, id)
  if (existsSync(path)) {
    assert.deepEqual(
      JSON.parse(readFileSync(path, 'utf8')),
      { id, projectId, sha, attempt },
      'Build receipt does not match this release. Run just build-prod again.',
    )
    return
  }
  const run = latest('build-production', sha)
  assert(run, 'Missing GitHub build receipt')
  assert.deepEqual(
    [
      run.event,
      run.head_branch,
      run.head_sha,
      run.conclusion,
      run.display_title,
    ],
    [
      'workflow_run',
      'main',
      sha,
      'success',
      `Production build for schema ${attempt}`,
    ],
    'Missing successful build receipt for this schema attempt',
  )
  const { jobs } = github(
    `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`,
  )
  assert(
    jobs.some(
      (job) =>
        job.name === `Staged ${id}` &&
        job.run_attempt === run.run_attempt &&
        job.conclusion === 'success',
    ),
    'Missing GitHub receipt for this deployment',
  )
}

async function promote(id, sha, attempt) {
  requireOwner()
  assert.match(id, /^dpl_[a-zA-Z0-9]+$/)
  verifyReceipt(id, sha, attempt)
  verifyDeployment(id, sha)
  if (!(await confirm(`Promote ${id} (${sha}) to live production?`))) return
  requireOwner()
  verifyReceipt(id, sha, attempt)
  verifyDeployment(id, sha)
  await verify(sha, attempt)
  console.log(vercel(['promote', id, '--yes']))
}

main(...process.argv.slice(2)).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
