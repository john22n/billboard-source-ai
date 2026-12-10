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
    'DOMException',
    'AbortError',
    'TimeoutError',
    'FetchError',
    'SocketError',
    'ConnectTimeoutError',
    'HeadersTimeoutError',
    'BodyTimeoutError',
    'DrizzleError',
    'DrizzleQueryError',
    'DatabaseError',
    'GaxiosError',
    'CloudSQLConnectorError',
    'VercelOidcTokenError',
    'VercelOidcTokenValidationError',
    'AccessTokenMissingError',
    'RefreshAccessTokenFailedError',
    'JOSEError',
    'JOSEAlgNotAllowed',
    'JOSENotSupported',
    'JWSInvalid',
    'JWTInvalid',
    'JWKInvalid',
    'JWKSInvalid',
    'JWKSNoMatchingKey',
    'JWKSMultipleMatchingKeys',
    'JWKSTimeout',
    'JWTExpired',
    'JWTClaimValidationFailed',
    'JWSSignatureVerificationFailed',
    'ConfigError',
  ].map((name) => [name, name]),
)
const codes = new Map<unknown, string>([
  ...[
    'ACQUISITION_DEADLINE',
    'REFRESH_UNAVAILABLE',
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EPIPE',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ERR_SOCKET_CLOSED',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_ABORTED',
    'UND_ERR_CLOSED',
    'UND_ERR_DESTROYED',
    'ERR_JOSE_GENERIC',
    'ERR_JOSE_ALG_NOT_ALLOWED',
    'ERR_JOSE_NOT_SUPPORTED',
    'ERR_JWS_INVALID',
    'ERR_JWT_INVALID',
    'ERR_JWK_INVALID',
    'ERR_JWKS_INVALID',
    'ERR_JWKS_NO_MATCHING_KEY',
    'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
    'ERR_JWKS_TIMEOUT',
    'ERR_JWT_EXPIRED',
    'ERR_JWT_CLAIM_VALIDATION_FAILED',
    'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
    'ERR_VERCEL_OIDC_TOKEN_VALIDATION',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'ERR_TLS_CERT_EXPIRED',
    'ERR_TLS_HANDSHAKE_TIMEOUT',
    'ERR_SSL_SSLV3_ALERT_CERTIFICATE_EXPIRED',
    'ERR_SSL_TLSV1_ALERT_EXPIRED_CERTIFICATE',
    'ERR_SSL_WRONG_VERSION_NUMBER',
    'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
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
    'EBADINSTANCEINFO',
    'ENOSQLADMIN',
    'ENOSQLADMINEPH',
    'ENOSQLADMINRESOLVE',
    'ENOSQLADMINVERIFYCERT',
    'EBADSQLADMINVERIFYCERT',
    'ENOSQLADMINREGION',
    'EBADSQLADMINREGION',
    'ENOPUBLICSQLADMINIPADDRESS',
    'ENOPRIVATESQLADMINIPADDRESS',
    'ENOPSCSQLADMINIPADDRESS',
    'ENOSQLADMINIPADDRESS',
    'EPARSESQLADMINEPH',
    'ERESOURCEEXHAUSTED',
    'ERRCLOSED',
  ].map((code): [unknown, string] => [code, code]),
  [20, 'ABORT_ERR'],
  [23, 'TIMEOUT_ERR'],
])

type DiagnosticError = {
  name?: unknown
  code?: unknown
  status?: unknown
  cause?: unknown
  errors?: unknown
  response?: { status?: unknown }
}

function safeHttpStatus(value: DiagnosticError) {
  const status = value.response?.status ?? value.status
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 599
    ? status
    : undefined
}

function safeErrorMetadata(value: DiagnosticError) {
  const name = names.get(value.name) ?? 'unrecognized'
  const code =
    value.code === undefined
      ? undefined
      : (codes.get(value.code) ?? 'unrecognized')
  return { name, code, status: safeHttpStatus(value) }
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
