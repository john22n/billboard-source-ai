import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerConfig } from '@/lib/config-core'

const twilioConfig = vi.hoisted<Partial<ServerConfig['twilio']>>(() => ({
  overflowNumber: '+15551234567',
  mainNumber: '+15557654321',
  requireAccountCredentials: () => ({
    accountSid: 'ACtest',
    authToken: 'test',
  }),
}))

const mocks = vi.hoisted(() => ({
  valid: vi.fn(),
  record: vi.fn(),
  fetch: vi.fn(),
  update: vi.fn(),
}))

vi.mock('@/lib/twilio-webhook', () => ({ isValidTwilioWebhook: mocks.valid }))
vi.mock('@/lib/call-attempt-outcomes', () => ({
  recordOverflowAttempt: mocks.record,
}))
vi.mock(
  '@/lib/voice-agent-routing',
  () => import('../../../../lib/voice-agent-routing'),
)
vi.mock('@/lib/config', () => ({ serverConfig: { twilio: twilioConfig } }))
vi.mock('twilio', async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof import('twilio') }>()
  const client = Object.assign(
    () => ({
      taskrouter: {
        v1: {
          workspaces: () => ({
            tasks: () => ({
              fetch: mocks.fetch,
              update: mocks.update,
            }),
          }),
        },
      },
    }),
    { twiml: actual.default.twiml },
  )
  return { default: client }
})

import { POST } from './route'

const request = () =>
  new Request(
    'https://app.example/api/taskrouter/overflow?taskSid=WT123&workspaceSid=WS123&callerFrom=%2B15559876543',
    { method: 'POST' },
  )

describe('terminal overflow routing', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    mocks.valid.mockResolvedValue(true)
    mocks.fetch.mockResolvedValue({
      assignmentStatus: 'assigned',
      attributes: '{"call_sid":"CA123"}',
    })
    mocks.update.mockResolvedValue({})
    twilioConfig.overflowNumber = '+15551234567'
  })
  afterEach(() => vi.useRealTimers())

  it.each([
    ['2026-09-12T10:59:59Z', false],
    ['2026-09-12T11:00:00Z', true],
    ['2026-09-13T02:59:59Z', true],
    ['2026-09-13T03:00:00Z', false],
    ['2026-09-13T10:59:59Z', false],
    ['2026-09-13T11:00:00Z', true],
    ['2026-09-14T02:59:59Z', true],
    ['2026-09-14T03:00:00Z', false],
    ['2026-09-11T15:00:00Z', false],
    ['2026-09-14T15:00:00Z', false],
    ['2026-01-10T11:59:59Z', false],
    ['2026-01-10T12:00:00Z', true],
    ['2026-01-11T03:59:59Z', true],
    ['2026-01-11T04:00:00Z', false],
    ['2026-01-11T11:59:59Z', false],
    ['2026-01-11T12:00:00Z', true],
    ['2026-01-12T03:59:59Z', true],
    ['2026-01-12T04:00:00Z', false],
    ['2026-03-08T10:59:59Z', false],
    ['2026-03-08T11:00:00Z', true],
    ['2026-11-01T11:59:59Z', false],
    ['2026-11-01T12:00:00Z', true],
  ])('routes at %s (voice agent: %s)', async (time, voiceAgent) => {
    vi.setSystemTime(new Date(time))
    const response = await POST(request())
    const xml = await response.text()
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/xml')
    expect(mocks.update).toHaveBeenCalledWith({
      assignmentStatus: 'completed',
      reason: voiceAgent
        ? 'Routed to voicemail AI agent'
        : 'Routed to overflow number',
    })
    if (voiceAgent) {
      expect(xml).toContain(
        '<Redirect method="POST">https://voicemail-agent-gcp-789243463553.us-east1.run.app/twilio/voice</Redirect>',
      )
      expect(xml).not.toContain('<Dial')
      expect(xml).toContain('<Recording channels="dual" track="both"')
      expect(mocks.record).not.toHaveBeenCalled()
    } else {
      expect(xml).toContain('<Dial callerId="+15559876543">+15551234567</Dial>')
      expect(xml).not.toContain('<Redirect')
      expect(xml).not.toContain('<Recording')
      expect(mocks.record).toHaveBeenCalledWith({
        callSid: 'CA123',
        taskSid: 'WT123',
      })
    }
  })

  it('can redirect without an overflow number even if task cleanup fails', async () => {
    vi.setSystemTime(new Date('2026-09-13T16:00:00Z'))
    twilioConfig.overflowNumber = null
    mocks.fetch.mockRejectedValue(new Error('Twilio unavailable'))
    expect(await (await POST(request())).text()).toContain(
      '<Redirect method="POST">',
    )
  })

  it('rejects unauthenticated requests before routing or side effects', async () => {
    mocks.valid.mockResolvedValue(false)
    expect((await POST(request())).status).toBe(403)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.record).not.toHaveBeenCalled()
  })
})
