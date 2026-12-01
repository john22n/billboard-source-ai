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
