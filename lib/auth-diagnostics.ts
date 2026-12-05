import 'server-only'

export type AuthenticationStage =
  | 'password.input'
  | 'password.source-limit'
  | 'password.validation'
  | 'password.account-limit'
  | 'password.authenticate'
  | 'password.complete'
  | 'account.lookup'
  | 'session.create'
  | 'session.cookies'
  | 'session.database'
  | 'session.account'
  | 'passkey.input'
  | 'passkey.source-limit'
  | 'passkey.options'
  | 'passkey.challenge'
  | 'passkey.verify-limit'
  | 'passkey.verify'
  | 'passkey.clear-challenge'
  | 'passkey.account'
  | 'passkey.session'

// Do not accept arbitrary names/codes, even if they look identifier-shaped.
// Dependency errors can carry credentials in messages, stacks, SQL and config.
const names = new Map<unknown, string>(
  [
    'Error',
    'error',
    'TypeError',
    'RangeError',
    'SyntaxError',
    'AggregateError',
    'DrizzleQueryError',
    'DatabaseError',
    'GaxiosError',
    'CloudSQLConnectorError',
    'VercelOidcTokenError',
    'VercelOidcTokenValidationError',
    'AccessTokenMissingError',
    'RefreshAccessTokenFailedError',
    'JWTExpired',
    'JWTClaimValidationFailed',
    'JWSSignatureVerificationFailed',
    'ConfigError',
  ].map((name) => [name, name]),
)
const codes = new Map<unknown, string>(
  [
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EPIPE',
    'ERR_JWT_EXPIRED',
    'ERR_JWT_CLAIM_VALIDATION_FAILED',
    'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
    'ERR_VERCEL_OIDC_TOKEN_VALIDATION',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    '08001',
    '08003',
    '08006',
    '08P01',
    '28P01',
    '28000',
    '42501',
    '42P01',
    '42703',
    '53300',
    '57P01',
    '57P02',
    '57P03',
    '57014',
    '40001',
    '40P01',
    'ENOACCESSTOKEN',
    'ENOIAM',
    'ENOINSTANCEINFO',
    'ENOSQLADMIN',
    'ENOSQLADMINEPH',
    'ENOSQLADMINRESOLVE',
    'ENOSQLADMINVERIFYCERT',
    'EPARSESQLADMINEPH',
    'ERESOURCEEXHAUSTED',
    'ERRCLOSED',
  ].map((code) => [code, code]),
)

type DiagnosticError = {
  name?: unknown
  code?: unknown
  cause?: unknown
  errors?: unknown
  response?: { status?: unknown }
}

function safeErrorMetadata(value: DiagnosticError) {
  const name = names.get(value.name) ?? 'unrecognized'
  const code =
    value.code === undefined
      ? undefined
      : (codes.get(value.code) ?? 'unrecognized')
  const status = value.response?.status
  return {
    name,
    code,
    status:
      typeof status === 'number' &&
      Number.isInteger(status) &&
      status >= 400 &&
      status <= 599
        ? status
        : undefined,
  }
}

/** One bounded JSON event containing only static labels and HTTP status codes. */
export function logAuthenticationFailure(
  stage: AuthenticationStage,
  error: unknown,
) {
  const pending: unknown[] = [error]
  const exceptionChain: { name: string; code?: string; status?: number }[] = []
  while (pending.length && exceptionChain.length < 4) {
    const current = pending.shift()
    if (!current || typeof current !== 'object') {
      exceptionChain.push({ name: 'unrecognized' })
      continue
    }
    const value = current as DiagnosticError
    exceptionChain.push(safeErrorMetadata(value))
    if (value.cause !== undefined) pending.push(value.cause)
    const { errors: nestedExceptions } = value
    if (Array.isArray(nestedExceptions))
      pending.push(...nestedExceptions.slice(0, 4))
  }
  console.error(
    JSON.stringify({
      event: 'authentication_failure',
      stage,
      errors: exceptionChain,
    }),
  )
}
