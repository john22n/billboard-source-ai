import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  getDb: vi.fn(),
  jwtVerify: vi.fn(),
  limit: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ cookies: mocks.cookies }))
vi.mock('@/db', () => ({ getDb: mocks.getDb }))
vi.mock('jose', () => ({ jwtVerify: mocks.jwtVerify }))
vi.mock('@/lib/config', () => ({
  serverConfig: { auth: { jwtSecret: 'test-session-diagnostics' } },
}))

import { getSession } from './auth'

beforeEach(() => {
  vi.resetAllMocks()
  mocks.cookies.mockResolvedValue({
    get: () => ({ value: 'private-cookie' }),
  })
  mocks.jwtVerify.mockResolvedValue({
    payload: { userId: 'private-user', iat: 123 },
  })
  mocks.getDb.mockResolvedValue({
    select: () => ({
      from: () => ({ where: () => ({ limit: mocks.limit }) }),
    }),
  })
  mocks.limit.mockResolvedValue([])
})
afterEach(() => vi.restoreAllMocks())

it.each([
  ['session.cookies', mocks.cookies],
  ['session.database', mocks.getDb],
  ['session.account', mocks.limit],
] as const)(
  'diagnoses %s without exposing session or database details',
  async (stage, operation) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    operation.mockRejectedValueOnce(
      Object.assign(new Error('private-cookie private-user private-query'), {
        name: 'DrizzleQueryError',
        query: 'private-query',
        params: ['private-user'],
        cause: Object.assign(new Error('private-connection-string'), {
          code: 'ECONNRESET',
        }),
      }),
    )
    await expect(getSession()).rejects.toThrow(
      'Session verification unavailable',
    )
    expect(log.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'authentication_failure',
          stage,
          errors: [
            { name: 'DrizzleQueryError' },
            { name: 'Error', code: 'ECONNRESET' },
          ],
        }),
      ],
    ])
  },
)

it('keeps missing cookies and missing accounts quiet', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.cookies.mockResolvedValueOnce({ get: () => undefined })
  expect(await getSession()).toBeNull()
  expect(await getSession()).toBeNull()
  expect(log).not.toHaveBeenCalled()
})

it('preserves the prerendering exception without logging a failure', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  mocks.cookies.mockRejectedValueOnce(
    new Error('During prerendering, `cookies()` rejects'),
  )
  expect(await getSession()).toBeNull()
  expect(log).not.toHaveBeenCalled()
})
