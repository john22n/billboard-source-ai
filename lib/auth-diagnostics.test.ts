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

it('preserves expanded connector, OIDC/JOSE, transport, and top-level HTTP status metadata', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  logAuthenticationFailure('session.account', {
    name: 'DrizzleQueryError',
    cause: {
      name: 'CloudSQLConnectorError',
      code: 'REFRESH_UNAVAILABLE',
      cause: {
        name: 'FetchError',
        code: 'UND_ERR_CONNECT_TIMEOUT',
        status: 503,
        cause: new DOMException('timed out', 'TimeoutError'),
      },
    },
  })
  logAuthenticationFailure('session.account', {
    name: 'Error',
    code: 'ACQUISITION_DEADLINE',
    cause: {
      name: 'JWKSTimeout',
      code: 'ERR_JWKS_TIMEOUT',
      cause: {
        name: 'Error',
        code: 'ERR_SSL_SSLV3_ALERT_CERTIFICATE_EXPIRED',
      },
    },
  })
  expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    {
      event: 'authentication_failure',
      stage: 'session.account',
      errors: [
        { name: 'DrizzleQueryError' },
        { name: 'CloudSQLConnectorError', code: 'REFRESH_UNAVAILABLE' },
        { name: 'FetchError', code: 'UND_ERR_CONNECT_TIMEOUT', status: 503 },
        { name: 'TimeoutError', code: 'TIMEOUT_ERR' },
      ],
    },
    {
      event: 'authentication_failure',
      stage: 'session.account',
      errors: [
        { name: 'Error', code: 'ACQUISITION_DEADLINE' },
        { name: 'JWKSTimeout', code: 'ERR_JWKS_TIMEOUT' },
        { name: 'Error', code: 'ERR_SSL_SSLV3_ALERT_CERTIFICATE_EXPIRED' },
      ],
    },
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
