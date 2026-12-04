import { afterEach, expect, it, vi } from 'vitest'
vi.mock('server-only', () => ({}))
import { logAuthenticationFailure } from './auth-diagnostics'

afterEach(() => vi.restoreAllMocks())

it('logs only allowlisted metadata from nested provider failures', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  logAuthenticationFailure('passkey.verify', {
    name: 'CloudSQLConnectorError',
    code: 'ENOSQLADMINEPH',
    message: 'credential-secret',
    stack: 'account-secret',
    errors: [
      {
        name: 'GaxiosError',
        code: 'credential-secret',
        response: {
          status: 403,
          data: { error: 'account-secret' },
          headers: { authorization: 'credential-secret' },
        },
        config: { url: 'credential-secret' },
      },
    ],
  })
  expect(log.mock.calls).toEqual([
    [
      JSON.stringify({
        event: 'authentication_failure',
        stage: 'passkey.verify',
        errors: [
          { name: 'CloudSQLConnectorError', code: 'ENOSQLADMINEPH' },
          { name: 'GaxiosError', code: 'unrecognized', status: 403 },
        ],
      }),
    ],
  ])
})

it('bounds cyclic causes and excludes unrecognized names, statuses, and thrown strings', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const error = {
    name: 'account-secret',
    response: { status: 123456 },
    cause: undefined as unknown,
  }
  error.cause = error
  logAuthenticationFailure('session.create', error)
  logAuthenticationFailure('account.lookup', 'credential-secret')
  expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    {
      event: 'authentication_failure',
      stage: 'session.create',
      errors: Array.from({ length: 4 }, () => ({ name: 'unrecognized' })),
    },
    {
      event: 'authentication_failure',
      stage: 'account.lookup',
      errors: [{ name: 'unrecognized' }],
    },
  ])
})
