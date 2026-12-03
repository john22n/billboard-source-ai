import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  create: vi.fn(),
  connect: vi.fn(),
  query: vi.fn(),
  release: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ getSession: mocks.session }))
vi.mock('@/lib/config', () => ({
  serverConfig: { database: { cloudSql: {} } },
}))
vi.mock('@/db/cloud-sql', () => ({ createCloudSqlPool: mocks.create }))
const entry = './route'

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  mocks.session.mockResolvedValue({ userId: 'admin', role: 'admin' })
  mocks.create.mockResolvedValue({ pool: { connect: mocks.connect } })
  mocks.connect.mockResolvedValue({
    query: mocks.query,
    release: mocks.release,
  })
  mocks.query.mockResolvedValue({ rows: [{ ok: 1 }] })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each([
  [null, 401],
  [{ userId: 'rep', role: 'user' }, 403],
])(
  'rejects unauthorized probes without opening a connection',
  async (session, status) => {
    mocks.session.mockResolvedValue(session)
    const { GET } = await import(entry)
    const response = await GET()
    expect(response.status).toBe(status)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(mocks.create).not.toHaveBeenCalled()
  },
)

it('keeps an opaque generation across idle and fails privately without poisoning recovery', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-03T00:00:00Z'))
  const { GET } = await import(entry)
  const response = await GET()
  const first = await response.json()
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(first).toEqual({
    connected: true,
    probeId: expect.any(String),
    startedAt: Date.now(),
    checkedAt: Date.now(),
  })
  vi.setSystemTime(new Date('2026-12-03T01:05:00Z'))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.query.mockRejectedValueOnce(new Error('password account sql token'))
  const failed = await GET()
  expect(failed.status).toBe(503)
  expect(await failed.json()).toEqual({
    ...first,
    connected: false,
    checkedAt: Date.now(),
  })
  expect(log.mock.calls).toEqual([['Database connection probe failed']])
  const recovered = await GET()
  expect(recovered.status).toBe(200)
  expect(await recovered.json()).toEqual({ ...first, checkedAt: Date.now() })
  // Even a successful probe discards its own client, requiring a new handshake
  // next time; it must never close the application's shared pool.
  expect(mocks.release.mock.calls).toEqual([[true], [true], [true]])
})

it('allows a later probe after initialization fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.create.mockRejectedValueOnce(new Error('configuration failure'))
  const { GET } = await import(entry)
  expect((await GET()).status).toBe(503)
  expect((await GET()).status).toBe(200)
})
