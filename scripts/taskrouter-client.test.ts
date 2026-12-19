import { spawnSync } from 'node:child_process'
import { expect, test } from 'vitest'

test.each([
  'simulate-call',
  'check-active',
  'check-queues',
  'check-contact-uris',
  'check-tasks',
  'check-workspace',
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
      taskRouterWorkspace.fetch = () => Promise.reject('Twilio request rejected')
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
          TWILIO_ACCOUNT_SID: 'ACtest',
          TWILIO_AUTH_TOKEN: 'test',
          TASKROUTER_WORKSPACE_SID: 'WStest',
        },
      },
    )

    expect(result.status).toBe(1)
    expect(result.stderr.trim()).toBe('❌ Error: Twilio request rejected')
  },
)
