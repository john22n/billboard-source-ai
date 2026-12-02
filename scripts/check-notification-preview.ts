import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const projectId = 'prj_Kf3gkhf6EnJKEkC4WnJZfe723dVk'
const teamId = 'team_FBugBR74EEZc5vg6n78fLVSo'
const alias =
  'billboard-source-ai-git-integration-l-fc11fa-billboardsource-ai.vercel.app'
const branch = 'integration/lead-notifications'

type Deployment = {
  id?: string
  projectId?: string
  readyState?: string
  target?: string | null
  meta?: { githubCommitSha?: string; githubCommitRef?: string }
}

export function verifyPreviewDeployment(deployment: Deployment, sha: string) {
  assert.match(sha, /^[a-f0-9]{40}$/, 'Supply the full expected Git SHA')
  assert.equal(deployment.projectId, projectId, 'Wrong Vercel project')
  assert.equal(deployment.readyState, 'READY', 'Deployment is not Ready')
  assert.equal(deployment.target, null, 'Deployment is not a preview')
  assert.equal(deployment.meta?.githubCommitRef, branch, 'Wrong Git branch')
  assert.equal(deployment.meta?.githubCommitSha, sha, 'Wrong Git SHA')
  assert.ok(deployment.id?.startsWith('dpl_'), 'Missing deployment ID')
  return deployment.id
}

async function main() {
  const sha = process.argv[2]
  assert.match(
    sha ?? '',
    /^[a-f0-9]{40}$/,
    'Usage: pnpm exec tsx scripts/check-notification-preview.ts <full-integration-sha>',
  )
  const token = process.env.VERCEL_TOKEN
  assert.ok(
    token,
    'VERCEL_TOKEN must be supplied through the secret environment; no live check was performed',
  )
  async function get(path: string) {
    const response = await fetch(
      `https://api.vercel.com${path}?teamId=${teamId}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30000),
        redirect: 'error',
      },
    )
    assert.ok(response.ok, `Vercel read failed: HTTP ${response.status}`)
    // Never print raw responses: deployment/alias metadata can contain secrets.
    return response.json()
  }
  const current = await get(`/v4/aliases/${alias}`)
  assert.equal(
    current.projectId,
    projectId,
    'Alias points to a different project',
  )
  assert.equal(current.alias, alias, 'Unexpected alias response')
  assert.ok(!current.redirect, 'Alias is a redirect, not a deployment')
  assert.match(
    current.deploymentId ?? '',
    /^dpl_[a-zA-Z0-9]+$/,
    'Alias has no deployment',
  )
  const deployment = await get(`/v13/deployments/${current.deploymentId}`)
  const id = verifyPreviewDeployment(deployment, sha)
  assert.equal(id, current.deploymentId, 'Deployment ID mismatch')
  console.log(
    JSON.stringify(
      {
        result: 'PASS',
        alias,
        deploymentId: id,
        branch,
        sha,
        checkedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  )
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
