import { spawnSync } from 'node:child_process'
import { expect, test } from 'vitest'

const credentials = {
  TWILIO_ACCOUNT_SID: 'ACtest',
  TWILIO_AUTH_TOKEN: 'test',
}

test('the call simulator fails before querying Twilio without a workspace', () => {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/simulate-call.ts'],
    {
      encoding: 'utf8',
      env: { NODE_ENV: 'test', ...credentials },
    },
  )

  expect(result.status).toBe(1)
  expect(result.stderr).toContain('TASKROUTER_WORKSPACE_SID is required')
})

test('the call simulator exits unsuccessfully when Twilio rejects the worker lookup', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
      import { taskRouterWorkspace } from './scripts/taskrouter-client.ts'
      taskRouterWorkspace.workers.list = async () => {
        throw new Error('Worker lookup rejected')
      }
      await import('./scripts/simulate-call.ts')
    `,
    ],
    {
      encoding: 'utf8',
      env: {
        NODE_ENV: 'test',
        ...credentials,
        TASKROUTER_WORKSPACE_SID: 'WStest',
      },
    },
  )

  expect(result.stderr).toContain('Worker lookup rejected')
  expect(result.status).toBe(1)
})
