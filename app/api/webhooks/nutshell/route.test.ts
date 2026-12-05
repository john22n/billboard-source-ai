import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  returning: vi.fn(),
  requestCapture: vi.fn(),
}))
vi.mock('next/server', () => ({ after: mocks.after }))
vi.mock('@/db', () => ({
  getDb: async () => ({
    select: () => ({ from: () => ({ where: async () => [{ id: 101 }] }) }),
    update: () => ({ set: () => ({ where: mocks.requestCapture }) }),
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({ returning: mocks.returning }),
      }),
    }),
  }),
}))
import { POST } from './route'

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NUTSHELL_WEBHOOK_SECRET', 'a'.repeat(32))
  vi.stubEnv('NUTSHELL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('NUTSHELL_LEAD_TRACKING_ENABLED', 'false')
  vi.stubEnv('NUTSHELL_EMAIL_CAPTURE_ENABLED', 'false')
  vi.stubEnv('LEAD_NOTIFICATIONS_LAUNCH_CUTOFF', '2026-11-09T00:00:00Z')
  vi.stubEnv('NUTSHELL_API_KEY', 'synthetic')
  vi.stubEnv('LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST', 'rep@example.test')
  mocks.returning.mockResolvedValue([{ id: 1 }])
  mocks.requestCapture.mockResolvedValue(undefined)
})
const request = () =>
  new Request(
    `http://localhost/api/webhooks/nutshell?token=${'a'.repeat(32)}`,
    {
      method: 'POST',
      body: JSON.stringify({
        events: [
          {
            id: '1-events',
            payloadType: 'leads',
            action: 'create',
            links: { payloads: ['101-leads'] },
          },
        ],
      }),
    },
  )
it('schedules processing only after durable intake and when enabled', async () => {
  expect((await POST(request())).status).toBe(202)
  expect(mocks.after).toHaveBeenCalledOnce()
  vi.stubEnv('LEAD_NOTIFICATIONS_LAUNCH_CUTOFF', '')
  mocks.after.mockClear()
  expect((await POST(request())).status).toBe(202)
  expect(mocks.after).not.toHaveBeenCalled()
})
it('does not schedule failed intake', async () => {
  mocks.returning.mockRejectedValue(new Error('unavailable'))
  expect((await POST(request())).status).toBe(503)
  expect(mocks.after).not.toHaveBeenCalled()
})

it('does not acknowledge or schedule email capture when its durable request write fails', async () => {
  vi.stubEnv('NUTSHELL_EMAIL_CAPTURE_ENABLED', 'true')
  mocks.requestCapture.mockRejectedValue(new Error('unavailable'))
  expect((await POST(request())).status).toBe(503)
  expect(mocks.after).not.toHaveBeenCalled()
})

it('durably accepts lead changes for tracking independently of notifications', async () => {
  vi.stubEnv('NUTSHELL_LEAD_TRACKING_ENABLED', 'true')
  vi.stubEnv('NUTSHELL_NOTIFICATIONS_ENABLED', 'false')
  const changed = new Request(request(), {
    body: JSON.stringify({
      events: [
        {
          id: '2-events',
          payloadType: 'leads',
          action: 'update',
          createdTime: 1796212800,
          links: { payloads: ['101-leads'] },
        },
      ],
    }),
  })
  const response = await POST(changed)
  expect(response.status).toBe(202)
  expect(await response.json()).toMatchObject({ trackingAccepted: 1 })
  expect(mocks.after).toHaveBeenCalledOnce()
})

it('keeps valid web-lead create notifications durable when a batch also contains an oversized non-create lead ID', async () => {
  vi.stubEnv('NUTSHELL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('NUTSHELL_LEAD_TRACKING_ENABLED', 'true')
  const mixed = new Request(request(), {
    body: JSON.stringify({
      events: [
        {
          id: '10-events',
          payloadType: 'leads',
          action: 'create',
          links: { payloads: ['101-leads'] },
        },
        {
          id: '11-events',
          payloadType: 'leads',
          action: 'update',
          links: { payloads: ['9999999999-leads'] },
        },
      ],
    }),
  })
  const response = await POST(mixed)
  expect(response.status).toBe(202)
  expect(await response.json()).toMatchObject({ accepted: 1 })

  const updateOnly = new Request(request(), {
    body: JSON.stringify({
      events: [
        {
          id: '12-events',
          payloadType: 'leads',
          action: 'update',
          links: { payloads: ['9999999999-leads'] },
        },
      ],
    }),
  })
  expect((await POST(updateOnly)).status).toBe(400)
})

it('schedules platform email capture from lead updates independently of outcome tracking', async () => {
  vi.stubEnv('NUTSHELL_NOTIFICATIONS_ENABLED', 'false')
  vi.stubEnv('NUTSHELL_LEAD_TRACKING_ENABLED', 'false')
  vi.stubEnv('NUTSHELL_EMAIL_CAPTURE_ENABLED', 'true')
  const updated = new Request(request(), {
    body: JSON.stringify({
      events: [
        {
          id: '20-events',
          payloadType: 'leads',
          action: 'update',
          links: { payloads: ['101-leads'] },
        },
      ],
    }),
  })
  const response = await POST(updated)
  expect(response.status).toBe(202)
  expect(await response.json()).toEqual({
    accepted: 0,
    emailCaptureScheduled: 1,
  })
  expect(mocks.after).toHaveBeenCalledOnce()

  vi.stubEnv('NUTSHELL_EMAIL_CAPTURE_ENABLED', 'false')
  mocks.after.mockClear()
  const disabled = await POST(
    new Request(request(), {
      body: JSON.stringify({
        events: [
          {
            id: '21-events',
            payloadType: 'leads',
            action: 'update',
            links: { payloads: ['101-leads'] },
          },
        ],
      }),
    }),
  )
  expect(disabled.status).toBe(200)
  expect(mocks.after).not.toHaveBeenCalled()
})
