export function retryAt(value: string | null, fallback: number) {
  if (!value) return fallback
  const text = value.trim()
  const httpDate =
    /^(?:[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/
  if (!/^\d+$/.test(text) && !httpDate.test(text)) return fallback
  const millis = /^\d+$/.test(text)
    ? Date.now() + Number(text) * 1000
    : Date.parse(text)
  return Number.isFinite(millis) && millis <= 8.64e15
    ? Math.max(fallback, millis)
    : fallback
}

export class NutshellIdentityError extends Error {}
export class NutshellPagingError extends Error {}

export class NutshellHttpError extends Error {
  readonly status: number
  readonly retryAt?: string
  readonly hasRetryAfter: boolean

  constructor(response: Response) {
    super(`Nutshell request failed (HTTP ${response.status}).`)
    this.status = response.status
    this.hasRetryAfter = response.headers.has('retry-after')
    if (this.status === 429 || this.status === 503)
      this.retryAt = new Date(
        retryAt(response.headers.get('retry-after'), Date.now() + 60_000),
      ).toISOString()
  }
}

export function workerRetryAt(error: unknown, historical: boolean) {
  if (
    historical &&
    (error instanceof NutshellIdentityError ||
      error instanceof NutshellPagingError)
  )
    return new Date(Date.now() + 60_000).toISOString()
  if (
    error instanceof NutshellHttpError &&
    (historical || error.status === 429 || error.hasRetryAfter)
  )
    return error.retryAt
}

export async function nutshellRequest(
  method: string,
  params: Record<string, unknown>,
  credentials: string,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(20_000)
  const response = await fetch('https://app.nutshell.com/api/v1/json', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method,
      params,
    }),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    cache: 'no-store',
    redirect: 'error',
  })
  if (!response.ok) throw new NutshellHttpError(response)
  return response.json()
}
