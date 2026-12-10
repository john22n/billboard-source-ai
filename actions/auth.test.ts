import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  rateLimit: vi.fn(),
  resetRateLimit: vi.fn(),
  verifyPassword: vi.fn(),
  createSession: vi.fn(),
  getUserByEmail: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/auth', () => ({
  ...mocks,
  createUser: vi.fn(),
  deleteSession: vi.fn(),
  getSession: vi.fn(),
}))
vi.mock('@/lib/dal', () => ({ getUserByEmail: mocks.getUserByEmail }))
vi.mock('@/lib/rate-limit', () => ({
  ...mocks,
  unauthenticatedRateLimitIdentities: async () => ({
    source: 'private-source',
    account: 'private-account',
  }),
}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))

import { signIn } from './auth'

beforeEach(() => {
  vi.resetAllMocks()
  mocks.rateLimit.mockResolvedValue({ allowed: true })
  mocks.getUserByEmail.mockResolvedValue({
    id: 'private-user',
    email: 'private@billboardsource.com',
    password: 'private-hash',
  })
  mocks.verifyPassword.mockResolvedValue(true)
  mocks.createSession.mockResolvedValue(true)
})
afterEach(() => vi.restoreAllMocks())

function credentials() {
  const form = new FormData()
  form.set('email', 'private@billboardsource.com')
  form.set('password', 'private-password')
  return form
}

it.each([
  [
    'password.source-limit',
    () => mocks.rateLimit.mockRejectedValueOnce(failure()),
  ],
  [
    'password.account-limit',
    () =>
      mocks.rateLimit
        .mockResolvedValueOnce({ allowed: true })
        .mockRejectedValueOnce(failure()),
  ],
  [
    'password.authenticate',
    () => mocks.getUserByEmail.mockRejectedValueOnce(failure()),
  ],
  [
    'password.authenticate',
    () => mocks.verifyPassword.mockRejectedValueOnce(failure()),
  ],
  [
    'password.complete',
    () => mocks.resetRateLimit.mockRejectedValueOnce(failure()),
  ],
] as const)(
  'diagnoses %s without disclosing credentials or account data',
  async (stage, fail) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    fail()
    const response = await signIn(credentials())
    expect(response).toEqual({
      success: false,
      message: 'An error occured while signing in ',
      error: 'Failed to sign in',
    })
    expect(log.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'authentication_failure',
          stage,
          errors: [
            { name: 'Error', code: 'unrecognized' },
            { name: 'Error', code: 'ECONNRESET' },
          ],
        }),
      ],
    ])
  },
)

function failure() {
  const cause = Object.assign(
    new Error('private-password private@billboardsource.com'),
    {
      code: 'ECONNRESET',
      detail: 'private-hash',
    },
  )
  return Object.assign(
    new Error('SQL with private-user and private-password', { cause }),
    {
      code: 'private-token',
      query: 'private-query',
      params: ['private-account'],
    },
  )
}

it('does not log expected credential rejection or throttling', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.verifyPassword.mockResolvedValue(false)
  expect((await signIn(credentials())).message).toBe(
    'Invalid email or password',
  )
  mocks.rateLimit.mockResolvedValue({ allowed: false })
  expect((await signIn(credentials())).message).toBe(
    'Too many attempts. Please try again later.',
  )
  expect(log).not.toHaveBeenCalled()
})
