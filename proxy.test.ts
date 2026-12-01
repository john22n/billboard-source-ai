import { afterEach, expect, test, vi } from 'vitest'
import { NextRequest } from 'next/server'

afterEach(() => vi.unstubAllEnvs())

test('maintenance blocks pages, server actions, APIs and cron without a bypass header', async () => {
  vi.stubEnv('CUTOVER_MAINTENANCE', 'true')
  const entry = './proxy'
  const { proxy } = await import(entry)
  for (const [method, path] of [
    ['GET', '/'],
    ['POST', '/dashboard'],
    ['POST', '/api/nutshell/create-lead'],
    ['GET', '/api/cron/process-lead-notifications'],
    ['POST', '/api/admin/cutover/replay'],
  ]) {
    const response = await proxy(
      new NextRequest(`https://app.test${path}`, {
        method,
        headers: { 'next-action': 'synthetic', 'x-cutover-bypass': 'true' },
      }),
    )
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
  }
  vi.stubEnv('CUTOVER_MAINTENANCE', '')
  expect(
    (await proxy(new NextRequest('https://app.test/'))).headers.get(
      'x-middleware-next',
    ),
  ).toBe('1')
})

test('operator credentials bypass only the replay route, which refuses Neon and disabled replay', async () => {
  const entry = './proxy'
  const { proxy } = await import(entry)
  const { POST } = await import('./app/api/admin/cutover/replay/route')
  vi.stubEnv('CUTOVER_MAINTENANCE', 'true')
  vi.stubEnv('CUTOVER_REPLAY_ENABLED', 'true')
  vi.stubEnv('CUTOVER_REPLAY_SECRET', 'synthetic-operator-secret-'.repeat(2))
  vi.stubEnv('DATABASE_DRIVER', 'neon')
  const headers = {
    authorization: `Bearer ${process.env.CUTOVER_REPLAY_SECRET}`,
  }
  const request = new NextRequest(
    `https://app.test/api/admin/cutover/replay?id=${'a'.repeat(64)}`,
    { method: 'POST', headers },
  )
  expect((await proxy(request)).headers.get('x-middleware-next')).toBe('1')
  expect(
    (
      await proxy(
        new NextRequest('https://app.test/api/nutshell/create-lead', {
          method: 'POST',
          headers,
        }),
      )
    ).status,
  ).toBe(503)
  expect((await POST(request)).status).toBe(503)
  vi.stubEnv('CUTOVER_REPLAY_ENABLED', 'false')
  expect((await proxy(request)).status).toBe(503)
  expect((await POST(request)).status).toBe(503)
  vi.stubEnv('CUTOVER_MAINTENANCE', 'tru')
  expect((await proxy(new NextRequest('https://app.test/'))).status).toBe(503)
})
