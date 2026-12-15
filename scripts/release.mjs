import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { verifyProductionBuild } from './verify-production-build.mjs'

const repo = 'john22n/billboard-source-ai'
const projectId = 'prj_Kf3gkhf6EnJKEkC4WnJZfe723dVk'
const teamId = 'team_FBugBR74EEZc5vg6n78fLVSo'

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
  return github(
    `/actions/workflows/${workflow}.yml/runs?head_sha=${sha}&per_page=1`,
  ).workflow_runs[0]
}

function status(sha) {
  console.log('Staging:', github('/git/ref/heads/staging').object.sha)
  for (const name of ['ci-cd', 'promote-production-schema']) {
    const run = latest(name, sha)
    if (run) console.log(name, run.conclusion ?? run.status, run.html_url)
    else console.log(name, 'not started')
  }
}

function waitForSchema(sha, action) {
  if (!['release', 'migrate-prod'].includes(action)) return
  const schema = latest('promote-production-schema', sha)
  if (!schema) {
    const ci = latest('ci-cd', sha)
    assert(ci, 'Main CI has not started yet. Retry after the push is visible.')
    watch(ci)
  }
  const run = schema ?? latest('promote-production-schema', sha)
  assert(
    run,
    'Schema workflow has not started yet. Retry after GitHub queues it.',
  )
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
  await verifyProductionBuild({
    env: {
      VERCEL_ENV: 'production',
      VERCEL_GIT_COMMIT_REF: 'main',
      VERCEL_GIT_COMMIT_SHA: sha,
      SCHEMA_RUN: attempt,
    },
    fetch: async (url) => Response.json(JSON.parse(output('gh', ['api', url]))),
  })
  console.log('Production schema verified for', sha)
}

function vercel(args, cwd) {
  return output('vercel', [...args, '--scope', teamId], cwd, {
    ...process.env,
    VERCEL_ORG_ID: teamId,
    VERCEL_PROJECT_ID: projectId,
  })
}

function deployment(id, sha) {
  assert.match(id, /^(dpl_[a-zA-Z0-9]+|[a-zA-Z0-9-]+\.vercel\.app)$/)
  const result = JSON.parse(vercel(['api', `/v13/deployments/${id}`, '--raw']))
  assert.deepEqual(
    [
      result.projectId,
      result.target,
      result.readyState,
      result.meta?.githubCommitSha,
      result.meta?.githubCommitRef,
    ],
    [projectId, 'production', 'READY', sha, 'main'],
    `Deployment does not match ready production build for ${sha}`,
  )
  assert.match(result.id, /^dpl_[a-zA-Z0-9]+$/)
  return result.id
}

function build(sha) {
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
    const url = vercel(
      [
        'deploy',
        '--prod',
        '--skip-domain',
        '--yes',
        '--meta',
        'githubCommitRef=main',
        '--meta',
        `githubCommitSha=${sha}`,
      ],
      cwd,
    )
    console.log('Staged:', url)
    const id = deployment(new URL(url).hostname, sha)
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
  const attempt = waitForSchema(sha, action)
  await verify(sha, attempt)
  if (['check-prod', 'migrate-prod'].includes(action)) return
  if (action === 'promote-prod') return promote(id, sha, attempt)
  assert(['build-prod', 'release'].includes(action))
  await release(sha, attempt)
}

async function release(sha, attempt) {
  if (!attempt) return build(sha)
  if (!(await confirm(`Build ${sha} without changing traffic?`))) return
  await verify(sha, attempt)
  await promote(build(sha), sha, attempt)
}

async function promote(id, sha, attempt) {
  assert.match(id, /^dpl_[a-zA-Z0-9]+$/)
  assert.equal(deployment(id, sha), id)
  if (!(await confirm(`Promote ${id} (${sha}) to live production?`))) return
  await verify(sha, attempt)
  console.log(vercel(['promote', id, '--yes']))
}

main(...process.argv.slice(2)).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
