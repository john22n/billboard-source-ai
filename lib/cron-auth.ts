import { serverConfig } from './config'
import { secretsMatch } from './lead-notifications/store'

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }

/** Runs a CRON_SECRET-protected handler with constant-time auth and no-store responses. */
export async function runProtectedCron(
  request: Request,
  handler: () => Promise<unknown>,
  options: { missingSecretError: string; failureError: string },
) {
  const secret = serverConfig.cron.secret
  if (!secret)
    return Response.json(
      { error: options.missingSecretError },
      { status: 503, headers: NO_STORE_HEADERS },
    )
  const header = request.headers.get('authorization') ?? ''
  if (!secretsMatch(header, `Bearer ${secret}`))
    return Response.json(
      { error: 'Unauthorized' },
      { status: 401, headers: NO_STORE_HEADERS },
    )
  try {
    return Response.json(await handler(), { headers: NO_STORE_HEADERS })
  } catch {
    return Response.json(
      { error: options.failureError },
      { status: 503, headers: NO_STORE_HEADERS },
    )
  }
}
