import { AsyncLocalStorage } from 'node:async_hooks'
import {
  Client,
  Pool,
  type ClientConfig,
  type PoolClient,
  type PoolConfig,
} from 'pg'
import { setTimeout as delay } from 'node:timers/promises'
import { databaseDiagnostics } from './diagnostics'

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

function acquisitionDeadlineError() {
  return Object.assign(new Error('Database acquisition deadline exceeded'), {
    code: 'ACQUISITION_DEADLINE',
  })
}

/** Expiration also checks wall time when a suspended runtime resumes. */
export function beforeAcquisitionDeadline<T>(
  pending: Promise<T>,
  deadline: number,
  disposeLate?: (value: T) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let expired = false
    const timer = setTimeout(
      () => {
        expired = true
        reject(acquisitionDeadlineError())
      },
      Math.max(0, deadline - Date.now()),
    )
    void pending.then(
      (value) => {
        clearTimeout(timer)
        if (expired || Date.now() >= deadline) {
          disposeLate?.(value)
          reject(acquisitionDeadlineError())
        } else resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(Date.now() >= deadline ? acquisitionDeadlineError() : error)
      },
    )
  })
}

/** Keep pg's client eviction and query/transaction behavior unchanged. */
export class RecoveringPool extends Pool {
  private active = 0
  private readonly waiters = new Set<{
    wake: () => void
    cancel: () => void
  }>()
  private readonly deadlines: AsyncLocalStorage<number>

  constructor(
    config: PoolConfig,
    private readonly ready: () => Promise<void> = async () => {},
  ) {
    const deadlines = new AsyncLocalStorage<number>()
    super({
      ...config,
      Client: class extends Client {
        constructor(options?: ClientConfig) {
          const remaining = (deadlines.getStore() ?? 0) - Date.now()
          if (remaining <= 0) throw acquisitionDeadlineError()
          super({ ...options, connectionTimeoutMillis: remaining })
        }
      },
    })
    this.deadlines = deadlines
  }

  // Own the cancellable wait BEFORE pg constructs a stream. No access to pg's
  // private queue and no shared timeout mutation between concurrent callers.
  private async reserve(deadline: number): Promise<() => void> {
    if (this.ending) throw new Error('Database pool closed')
    if (this.active >= this.options.max) {
      await new Promise<void>((resolve, reject) => {
        const item = {
          wake: () => {
            clearTimeout(timer)
            resolve()
          },
          cancel: () => {
            clearTimeout(timer)
            reject(new Error('Database pool closed'))
          },
        }
        const timer = setTimeout(
          () => {
            this.waiters.delete(item)
            reject(acquisitionDeadlineError())
          },
          Math.max(0, deadline - Date.now()),
        )
        this.waiters.add(item)
      })
    } else this.active++
    const release = () => {
      const next = this.waiters.values().next().value
      if (next) {
        this.waiters.delete(next)
        next.wake()
      } else this.active--
    }
    if (this.ending || Date.now() >= deadline) {
      release()
      throw this.ending
        ? new Error('Database pool closed')
        : acquisitionDeadlineError()
    }
    return release
  }

  override end(): Promise<void>
  override end(callback: () => void): void
  override end(callback?: () => void): Promise<void> | void {
    for (const waiter of this.waiters) waiter.cancel()
    this.waiters.clear()
    return callback ? super.end(callback) : super.end()
  }

  override connect(): Promise<PoolClient>
  override connect(callback: AcquireCallback): void
  override connect(callback?: AcquireCallback): Promise<PoolClient> | void {
    const diagnostic = databaseDiagnostics.getStore()
    const startedAt = performance.now()
    const deadline = Date.now() + 10_000
    if (diagnostic) {
      diagnostic.phase = 'acquire'
      diagnostic.pool = {
        total: this.totalCount,
        idle: this.idleCount,
        waiting: this.waiters.size + this.waitingCount,
        max: this.options.max ?? 10,
      }
    }
    const acquisition = beforeAcquisitionDeadline(
      retryConnectionAcquisition(async () => {
        const free = await this.reserve(deadline)
        try {
          await beforeAcquisitionDeadline(this.ready(), deadline)
          if (this.ending) throw new Error('Database pool closed')
          if (Date.now() >= deadline) throw acquisitionDeadlineError()
          const client = await this.deadlines.run(deadline, () =>
            super.connect(),
          )
          const release = client.release.bind(client)
          let released = false
          client.release = (error) => {
            if (released) return release(error)
            released = true
            try {
              release(error)
            } finally {
              free()
            }
          }
          return client
        } catch (error) {
          free()
          throw Date.now() >= deadline ? acquisitionDeadlineError() : error
        }
      }, 'acquire'),
      deadline,
      (client) => client.release(true),
    )
    const pending = diagnostic
      ? acquisition
          .finally(() => {
            diagnostic.acquireMs = Math.round(performance.now() - startedAt)
          })
          .then((client) => {
            diagnostic.phase = 'query'
            return client
          })
      : acquisition
    if (!callback) return pending
    void pending.then(
      (client) => callback(undefined, client, client.release),
      (error) => callback(error, undefined, () => {}),
    )
  }
}
