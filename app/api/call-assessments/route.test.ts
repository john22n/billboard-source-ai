import { beforeEach, expect, it, vi } from 'vitest'
import { POST, GET } from './route'
const mocks = vi.hoisted(() => ({
  enabled: true,
  session: vi.fn(),
  call: vi.fn(),
  save: vi.fn(),
  get: vi.fn(),
  process: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/auth', () => ({ getSession: mocks.session }))
vi.mock('@/lib/config', () => ({
  serverConfig: {
    callAssessments: {
      get enabled() {
        return mocks.enabled
      },
    },
    twilio: {
      requireAccountCredentials: () => ({
        accountSid: 'test',
        authToken: 'test',
      }),
    },
  },
}))
vi.mock('twilio', () => ({
  default: () => ({ calls: () => ({ fetch: mocks.call }) }),
}))
vi.mock('@/lib/call-assessment-store', () => ({
  saveCallAssessment: mocks.save,
  getCallAssessment: mocks.get,
}))
vi.mock('@/lib/call-assessment-worker', () => ({
  processCallAssessments: mocks.process,
}))
vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.enabled = true
  mocks.session.mockResolvedValue({ userId: 'rep', email: 'rep@example.test' })
  mocks.call.mockResolvedValue({
    to: 'client:rep@example.test',
    startTime: new Date(),
    endTime: new Date(),
    status: 'completed',
  })
  mocks.save.mockResolvedValue({ status: 'pending' })
  mocks.get.mockResolvedValue(null)
  mocks.process.mockResolvedValue(1)
})

it('disables reads and uploads before touching assessment storage or external services', async () => {
  mocks.enabled = false
  expect(
    (
      await POST(
        new Request('http://localhost/api/call-assessments', {
          method: 'POST',
          body: 'not even JSON',
        }),
      )
    ).status,
  ).toBe(404)
  expect(
    (await GET(new Request('http://localhost/api/call-assessments'))).status,
  ).toBe(404)
  expect(mocks.get).not.toHaveBeenCalled()
  expect(mocks.save).not.toHaveBeenCalled()
  expect(mocks.call).not.toHaveBeenCalled()
  expect(mocks.process).not.toHaveBeenCalled()
})

it('rejects unauthenticated or foreign calls and attributes an accepted call to the session, not submitted identity', async () => {
  const request = () =>
    new Request('http://localhost/api/call-assessments', {
      method: 'POST',
      body: JSON.stringify({
        callSid: `CA${'a'.repeat(32)}`,
        transcript: { turns: [], incomplete: true },
      }),
    })
  mocks.session.mockResolvedValueOnce(null)
  expect((await POST(request())).status).toBe(401)
  mocks.call.mockResolvedValueOnce({
    to: 'client:other@example.test',
    status: 'completed',
  })
  expect((await POST(request())).status).toBe(403)
  expect(mocks.save).not.toHaveBeenCalled()
  expect((await POST(request())).status).toBe(202)
  expect(mocks.save.mock.calls[0][0].userId).toBe('rep')
  expect(
    (
      await GET(
        new Request(
          `http://localhost/api/call-assessments?callSid=CA${'a'.repeat(32)}`,
        ),
      )
    ).status,
  ).toBe(404)
})
