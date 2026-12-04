import { Pool, type PoolClient } from 'pg'
import { setTimeout as delay } from 'node:timers/promises'

const transientCodes = new Set<unknown>([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  '08001',
  '08003',
  '08006',
  '57P01',
  '57P02',
  '57P03',
])
const wrapperCodes = new Set<unknown>([
  'ENOSQLADMIN',
  'ENOSQLADMINEPH',
  'ENOACCESSTOKEN',
])
const transientStatuses = new Set<unknown>([429, 500, 502, 503, 504])
type Failure = {
  code?: unknown
  cause?: unknown
  errors?: unknown
  response?: { status?: unknown }
}

function failureKind({ code, response }: Failure) {
  if (
    code !== undefined &&
    !transientCodes.has(code) &&
    !wrapperCodes.has(code)
  )
    return 'permanent'
  const status = response?.status
  if (status !== undefined && !transientStatuses.has(status)) return 'permanent'
  return transientCodes.has(code) || transientStatuses.has(status)
    ? 'transient'
    : 'wrapper'
}

function isTransientConnectionError(error: unknown): boolean {
  const pending = [error]
  let inspected = 0
  let transient = false
  while (pending.length) {
    const value = pending.shift()
    if (!value || typeof value !== 'object') return false
    // Also bounds cyclic chains without needing to retain error objects.
    if (++inspected > 8) return false
    const failure = value as Failure
    // A permanent error anywhere in the chain vetoes a retry. Never classify
    // error messages, which can contain SQL, credentials or account details.
    const kind = failureKind(failure)
    if (kind === 'permanent') return false
    if (kind === 'transient') transient = true
    const { cause, errors } = failure
    if (cause !== undefined) pending.push(cause)
    if (Array.isArray(errors)) pending.push(...errors.slice(0, 9))
  }
  return transient
}

/** Only for setup/acquisition BEFORE any application SQL has been dispatched. */
export async function retryConnectionAcquisition<T>(
  acquire: () => Promise<T>,
  phase: 'initialize' | 'acquire',
): Promise<T> {
  try {
    return await acquire()
  } catch (error) {
    if (!isTransientConnectionError(error)) throw error
    console.warn(JSON.stringify({ event: 'database_connection_retry', phase }))
    await delay(200 + Math.floor(Math.random() * 100))
    return acquire() // Exactly one retry; no recursive retry or SQL replay.
  }
}

type AcquireCallback = Parameters<Pool['connect']>[0]

/** Keep pg's client eviction and query/transaction behavior unchanged. */
export class RecoveringPool extends Pool {
  override connect(): Promise<PoolClient>
  override connect(callback: AcquireCallback): void
  override connect(callback?: AcquireCallback): Promise<PoolClient> | void {
    const pending = retryConnectionAcquisition(() => super.connect(), 'acquire')
    if (!callback) return pending
    void pending.then(
      (client) => callback(undefined, client, client.release),
      (error) => callback(error, undefined, () => {}),
    )
  }
}
