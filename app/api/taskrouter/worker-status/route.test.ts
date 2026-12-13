import { SignJWT } from 'jose'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ cookies: vi.fn(), limit: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ cookies: mocks.cookies }))
vi.mock('@/lib/config', () => ({
  serverConfig: { auth: { jwtSecret: 'local-session-test-secret' } },
  isMissingConfig: () => false,
}))
vi.mock('@/db', () => ({
  getDb: async () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: mocks.limit }) }) }),
  }),
}))

import { GET, POST } from './route'

afterEach(() => vi.restoreAllMocks())

it('keeps a valid login usable after a failed account lookup without authorizing the failed request', async () => {
  const token = await new SignJWT({ userId: 'local-session-test' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode('local-session-test-secret'))
  mocks.cookies.mockResolvedValue({ get: () => ({ value: token }) })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.limit.mockRejectedValue(new Error('private database details'))

  const failedRead = await GET()
  expect(failedRead.status).toBe(503)
  expect(await failedRead.json()).toEqual({
    error: 'Session verification unavailable',
  })
  const failedWrite = await POST(
    new Request('http://localhost/api/taskrouter/worker-status', {
      method: 'POST',
      body: JSON.stringify({ status: 'offline' }),
    }),
  )
  expect(failedWrite.status).toBe(503)

  mocks.limit.mockResolvedValue([
    {
      email: 'local@billboardsource.com',
      role: 'user',
      workerActivity: 'available',
      taskRouterWorkerSid: 'WK-local',
    },
  ])
  mocks.limit.mockClear()
  const recovered = await GET()
  expect(recovered.status).toBe(200)
  expect(await recovered.json()).toEqual({
    status: 'available',
    hasWorker: true,
  })
  expect(mocks.limit).toHaveBeenCalledTimes(1)
  expect(recovered.headers.get('Cache-Control')).toBe('no-store')

  mocks.cookies.mockResolvedValue({ get: () => undefined })
  expect((await GET()).status).toBe(401)
  mocks.cookies.mockResolvedValue({ get: () => ({ value: 'invalid-token' }) })
  expect((await GET()).status).toBe(401)
  mocks.cookies.mockResolvedValue({ get: () => ({ value: token }) })
  mocks.limit.mockResolvedValue([])
  expect((await GET()).status).toBe(401)
})
