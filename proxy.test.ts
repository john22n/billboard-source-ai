import { afterEach, expect, test, vi } from 'vitest'
import { NextRequest } from 'next/server'

afterEach(() => vi.unstubAllEnvs())

test('after-hours maintenance rejects all requests, including callbacks and former replay credentials', async () => {
  vi.stubEnv('CUTOVER_MAINTENANCE', 'true')
  vi.stubEnv('CUTOVER_REPLAY_ENABLED', 'true')
  vi.stubEnv(
    'CUTOVER_REPLAY_SECRET',
    'synthetic-former-operator-secret-'.repeat(2),
  )
  const entry = './proxy'
  const { proxy } = await import(entry)
  for (const [method, path] of [
    ['GET', '/'],
    ['POST', '/dashboard'],
    ['POST', '/api/nutshell/create-lead'],
    ['GET', '/api/cron/process-lead-notifications'],
    ['POST', '/api/webhooks/nutshell'],
    ['POST', '/api/twilio-inbound'],
    ['POST', '/api/taskrouter/events'],
    ['POST', '/api/admin/cutover/replay'],
  ]) {
    const response = await proxy(
      new NextRequest(`https://app.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${process.env.CUTOVER_REPLAY_SECRET}`,
          'next-action': 'synthetic',
          'x-cutover-bypass': 'true',
        },
      }),
    )
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('retry-after')).toBe('60')
  }
})

test('maintenance stays opt-in and rejects an unrecognized nonempty setting', async () => {
  const entry = './proxy'
  const { proxy } = await import(entry)
  for (const mode of ['', 'false']) {
    vi.stubEnv('CUTOVER_MAINTENANCE', mode)
    expect(
      (await proxy(new NextRequest('https://app.test/'))).headers.get(
        'x-middleware-next',
      ),
    ).toBe('1')
  }
  vi.stubEnv('CUTOVER_MAINTENANCE', 'tru')
  expect((await proxy(new NextRequest('https://app.test/'))).status).toBe(503)
})
