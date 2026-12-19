import { spawnSync } from 'node:child_process'
import { expect, test } from 'vitest'

test('the call simulator fails before querying Twilio without a workspace', () => {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/simulate-call.ts'],
    {
      encoding: 'utf8',
      env: {
        NODE_ENV: 'test',
        TWILIO_ACCOUNT_SID: 'ACtest',
        TWILIO_AUTH_TOKEN: 'test',
      },
    },
  )

  expect(result.status).toBe(1)
  expect(result.stderr).toContain('TASKROUTER_WORKSPACE_SID is required')
})
