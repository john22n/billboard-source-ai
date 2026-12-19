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

test.each([
  'simulate-call',
  'check-active',
  'check-queues',
  'check-contact-uris',
  'check-tasks',
])(
  '%s reports a rejected Twilio request and exits unsuccessfully',
  (script) => {
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `
      import { taskRouterWorkspace, voiceCalls } from './scripts/taskrouter-client.ts'
      const { workers, taskQueues, events } = taskRouterWorkspace
      for (const resource of [voiceCalls, workers, taskQueues, events]) {
        resource.list = async () => { throw new Error('Twilio request rejected') }
      }
      await import('./scripts/${script}.ts')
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

    expect(result.status).toBe(1)
    expect(result.stderr.trim()).toBe('❌ Error: Twilio request rejected')
  },
)
