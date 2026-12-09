import { Duplex } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { RecoveringPool } from './connection-recovery'

// Keep promise-based backoff on the same fake clock as pg's timeout timers.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}))

// Only the server transport is simulated. pg still owns handshake parsing,
// client timeouts, eviction, and release; assertions use the pool's public API.
class Handshake extends Duplex {
  constructor(private readonly respond: (socket: Handshake) => void) {
    super()
  }
  _read() {}
  _write(_data: Buffer, _encoding: string, done: () => void) {
    done()
  }
  _final(done: () => void) {
    this.push(null)
    done()
  }
  setNoDelay() {}
  setKeepAlive() {}
  connect() {
    this.emit('connect')
    this.respond(this)
    return this
  }
  ready() {
    // PostgreSQL AuthenticationOk followed by ReadyForQuery (idle).
    this.push(Buffer.from('5200000008000000005a0000000549', 'hex'))
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('shares the checkout deadline across admission, readiness, handshake and retry', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  let handshake = 0
  const sockets: Handshake[] = []
  let readiness = 0
  const pool = new RecoveringPool(
    {
      max: 1,
      idleTimeoutMillis: 0,
      stream: () => {
        const socket = new Handshake((stream) => {
          handshake++
          if (handshake === 2) {
            setTimeout(
              () =>
                stream.destroy(
                  Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
                ),
              1000,
            )
          } else if (handshake !== 3) stream.ready()
          // Third handshake stalls; its remaining budget is only 1800ms.
        })
        sockets.push(socket)
        return socket
      },
    },
    async () => {
      if (++readiness === 2)
        await new Promise((resolve) => setTimeout(resolve, 3000))
    },
  )
  const held = await pool.connect()
  let failure: unknown
  const pending = pool.connect().catch((error) => {
    failure = error
  })
  try {
    await vi.advanceTimersByTimeAsync(4000)
    held.release(true)
    await vi.advanceTimersByTimeAsync(5999)
    expect(failure).toBeUndefined()
    await vi.advanceTimersByTimeAsync(2)
    await pending
    expect(failure).toMatchObject({ code: 'ACQUISITION_DEADLINE' })
    expect(sockets).toHaveLength(3)
    expect(sockets.every((socket) => socket.destroyed)).toBe(true)
    const recovered = await pool.connect()
    recovered.release(true)
    expect(pool.totalCount).toBe(0)
  } finally {
    for (const socket of sockets) socket.destroy()
    await pool.end()
  }
})

it('removes expired admission waiters and discards a handshake completed after suspension', async () => {
  vi.useFakeTimers()
  const sockets: Handshake[] = []
  const pool = new RecoveringPool({
    max: 1,
    idleTimeoutMillis: 0,
    stream: () => {
      const socket = new Handshake((stream) => {
        if (sockets.length !== 2) stream.ready()
      })
      sockets.push(socket)
      return socket
    },
  })
  const held = await pool.connect()
  try {
    const expired = expect(pool.connect()).rejects.toMatchObject({
      code: 'ACQUISITION_DEADLINE',
    })
    await vi.advanceTimersByTimeAsync(10001)
    await expired
    held.release(true)
    const late = expect(pool.connect()).rejects.toMatchObject({
      code: 'ACQUISITION_DEADLINE',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(sockets).toHaveLength(2)
    // Wall clock advances while timers are suspended, then a late success arrives.
    vi.setSystemTime(Date.now() + 10001)
    sockets[1].ready()
    await late
    await vi.advanceTimersByTimeAsync(0)
    expect(sockets[1].destroyed).toBe(true)
    const recovered = await pool.connect()
    recovered.release(true)
  } finally {
    for (const socket of sockets) socket.destroy()
    await pool.end()
  }
})
