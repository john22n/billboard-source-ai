import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  fetchTask: vi.fn(),
  updateTask: vi.fn(),
  fetchReservation: vi.fn(),
  participants: vi.fn(),
  fetchCall: vi.fn(),
  updateCall: vi.fn(),
  missed: vi.fn(),
  httpClient: { lastResponse: { headers: { etag: '0' } } },
}))
vi.mock('@/lib/twilio-webhook', () => ({
  isValidTwilioWebhook: async () => true,
}))
vi.mock('@/lib/call-attempt-outcomes', () => ({
  recordAcceptedAttempt: vi.fn(),
  recordMissedAttempt: mocks.missed,
}))
vi.mock('@/db', () => ({ getDb: vi.fn() }))
vi.mock('@/lib/config', () => ({
  serverConfig: {
    taskRouter: {
      requireWorkspaceSid: () => 'WStest',
      requireActivitySid: () => 'WAbusy',
    },
    twilio: {
      requireAccountCredentials: () => ({
        accountSid: 'ACtest',
        authToken: 'test',
      }),
    },
    app: {
      baseUrlFromRequest: () => 'https://app.example',
      addVercelBypassToken: (url: URL) => url,
    },
  },
}))
vi.mock('twilio', () => ({
  default: () => ({
    httpClient: mocks.httpClient,
    taskrouter: {
      v1: {
        workspaces: () => ({
          tasks: () => ({
            fetch: mocks.fetchTask,
            update: mocks.updateTask,
            reservations: (sid: string) => ({
              fetch: () => mocks.fetchReservation(sid),
            }),
          }),
          workers: () => ({ update: vi.fn() }),
        }),
      },
    },
    conferences: () => ({ participants: { list: mocks.participants } }),
    calls: () => ({ fetch: mocks.fetchCall, update: mocks.updateCall }),
  }),
}))

import { POST } from './route'
import { POST as taskEvent } from '../events/route'

let attributes: Record<string, unknown>
let status: string
let version: number
let destination: URL | undefined
function request(event = 'conference-end', conferenceSid = 'CFtest') {
  return new Request(
    'https://app.example/api/taskrouter/call-complete?taskSid=WTtest&workspaceSid=WStest&workerSid=WKtest&reservationSid=WRtest',
    {
      method: 'POST',
      body: new URLSearchParams({
        StatusCallbackEvent: event,
        ConferenceSid: conferenceSid,
      }),
    },
  )
}

function acceptedEvent(reservationSid = 'WRaccepted') {
  return new Request('https://app.example/api/taskrouter/events', {
    method: 'POST',
    body: new URLSearchParams({
      EventType: 'reservation.accepted',
      TaskSid: 'WTtest',
      WorkspaceSid: 'WStest',
      WorkerSid: 'WKaccepted',
      ReservationSid: reservationSid,
      WorkerAttributes: JSON.stringify({ email: 'rep@example.test' }),
    }),
  })
}

function normalConference() {
  attributes.call_offer = {
    workerSid: 'WKaccepted',
    reservationSid: 'WRaccepted',
    mode: 'conference',
    status: 'ringing',
    channel: null,
  }
  attributes.conference = {
    sid: 'CFtest',
    participants: { worker: 'CAworker', customer: 'CAcaller' },
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  status = 'assigned'
  version = 0
  mocks.httpClient.lastResponse.headers.etag = '0'
  destination = undefined
  attributes = {
    call_sid: 'CAcaller',
    call_offer: {
      workerSid: 'WKtest',
      reservationSid: 'WRtest',
      status: 'ringing',
      channel: null,
    },
  }
  mocks.fetchTask.mockImplementation(async () => {
    mocks.httpClient.lastResponse.headers.etag = String(version)
    return { assignmentStatus: status, attributes: JSON.stringify(attributes) }
  })
  // Twilio disallows changing attributes and completing a task in one request.
  mocks.updateTask.mockImplementation(async (update) => {
    if (update.ifMatch !== undefined && update.ifMatch !== String(version))
      throw { status: 412 }
    if (update.attributes && update.assignmentStatus)
      throw Object.assign(new Error('Separate updates required'), {
        status: 400,
        code: 400,
      })
    if (update.attributes) attributes = JSON.parse(update.attributes)
    if (update.assignmentStatus) status = update.assignmentStatus
    mocks.httpClient.lastResponse.headers.etag = String(++version)
    return {}
  })
  mocks.participants.mockResolvedValue([])
  mocks.fetchReservation.mockImplementation(async (sid) => {
    // Reservation responses have their own version, not the task's ETag.
    mocks.httpClient.lastResponse.headers.etag = 'reservation-version'
    return sid === 'WRaccepted'
      ? { sid, workerSid: 'WKaccepted', reservationStatus: 'accepted' }
      : { sid, workerSid: 'WKtest', reservationStatus: 'canceled' }
  })
  mocks.fetchCall.mockResolvedValue({ status: 'in-progress' })
  mocks.updateCall.mockImplementation(async ({ url }) => {
    destination = new URL(url)
    return {}
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

it('records the accepted normal offer after an early start callback with stale URL identity', async () => {
  normalConference()
  status = 'reserved'
  mocks.fetchReservation.mockResolvedValueOnce({
    workerSid: 'WKaccepted',
    reservationStatus: 'pending',
  })
  expect((await POST(request('conference-start'))).status).toBe(200)
  expect(attributes.call_offer).toMatchObject({ status: 'ringing' })

  status = 'assigned'
  expect((await taskEvent(acceptedEvent())).status).toBe(204)
  expect(attributes.call_offer).toMatchObject({
    workerSid: 'WKaccepted',
    reservationSid: 'WRaccepted',
    status: 'answered',
    channel: 'browser',
  })
  expect((await POST(request())).status).toBe(200)
  expect(status).toBe('completed')
  expect(destination).toBeUndefined()
  expect(mocks.missed).not.toHaveBeenCalled()
})

it.each([
  { snapshotStatus: 'reserved', offerStatus: 'answered', channel: 'browser' },
  { snapshotStatus: 'canceled', offerStatus: 'ringing', channel: null },
])(
  'reconciles authoritative acceptance with a $snapshotStatus task snapshot without changing its lifecycle',
  async ({ snapshotStatus, offerStatus, channel }) => {
    normalConference()
    status = snapshotStatus
    expect((await taskEvent(acceptedEvent())).status).toBe(204)
    expect(attributes.call_offer).toMatchObject({
      status: offerStatus,
      channel,
    })
    expect(status).toBe(snapshotStatus)
  },
)

it.each(['conference-start', 'conference-end'])(
  'reconciles %s from the current accepted reservation, not the stale callback URL',
  async (event) => {
    normalConference()
    // Offers already in flight when the mode tag is deployed still reconcile.
    attributes.call_offer = {
      workerSid: 'WKaccepted',
      reservationSid: 'WRaccepted',
      status: 'ringing',
      channel: null,
    }
    expect((await POST(request(event))).status).toBe(200)
    expect(attributes.call_offer).toMatchObject({
      reservationSid: 'WRaccepted',
      status: 'answered',
      channel: 'browser',
    })
    expect(destination).toBeUndefined()
    expect(mocks.missed).not.toHaveBeenCalled()
  },
)

it('does not treat early simultaneous-ring acceptance as a screened human answer', async () => {
  normalConference()
  attributes.call_offer = {
    workerSid: 'WKaccepted',
    reservationSid: 'WRaccepted',
    mode: 'simultaneous',
    status: 'ringing',
    channel: null,
  }
  expect((await taskEvent(acceptedEvent())).status).toBe(204)
  expect((await POST(request('conference-start'))).status).toBe(200)
  expect(attributes.call_offer).toMatchObject({
    status: 'ringing',
    channel: null,
  })
})

it('ignores an accepted event for an older reservation', async () => {
  normalConference()
  expect((await taskEvent(acceptedEvent('WRold'))).status).toBe(204)
  expect(attributes.call_offer).toMatchObject({ status: 'ringing' })
})

it('preserves a screened cell answer when an accepted event arrives late', async () => {
  normalConference()
  attributes.call_offer = {
    workerSid: 'WKaccepted',
    reservationSid: 'WRaccepted',
    mode: 'simultaneous',
    status: 'answered',
    channel: 'cell',
  }
  expect((await taskEvent(acceptedEvent())).status).toBe(204)
  expect(attributes.call_offer).toMatchObject({
    status: 'answered',
    channel: 'cell',
  })
})

it.each(['pending', 'canceled'])(
  'does not infer an answer from a %s reservation',
  async (reservationStatus) => {
    normalConference()
    mocks.fetchReservation.mockResolvedValue({
      workerSid: 'WKaccepted',
      reservationStatus,
    })
    expect((await POST(request('conference-start'))).status).toBe(200)
    expect(attributes.call_offer).toMatchObject({ status: 'ringing' })
  },
)

it('ignores a callback from another conference', async () => {
  normalConference()
  expect((await POST(request('conference-start', 'CFother'))).status).toBe(200)
  expect(attributes.call_offer).toMatchObject({ status: 'ringing' })
})

it('does not overwrite a replacement offer after a version conflict', async () => {
  normalConference()
  const update = mocks.updateTask.getMockImplementation()!
  mocks.updateTask.mockImplementationOnce(async (input) => {
    attributes.call_offer = {
      workerSid: 'WKreplacement',
      reservationSid: 'WRreplacement',
      mode: 'simultaneous',
      status: 'ringing',
      channel: null,
    }
    attributes.concurrent_value = 'preserved'
    version++
    return update(input)
  })
  expect((await taskEvent(acceptedEvent())).status).toBe(204)
  expect(attributes.call_offer).toMatchObject({
    reservationSid: 'WRreplacement',
    status: 'ringing',
  })
  expect(attributes.concurrent_value).toBe('preserved')
})

it('reconciles an ended normal call even if wrap-up already completed the task', async () => {
  normalConference()
  status = 'completed'
  mocks.fetchReservation.mockResolvedValue({
    workerSid: 'WKaccepted',
    reservationStatus: 'completed',
  })
  expect((await POST(request())).status).toBe(200)
  expect(status).toBe('completed')
  expect(attributes.call_offer).toMatchObject({ status: 'answered' })
  expect(destination).toBeUndefined()
  expect(mocks.missed).not.toHaveBeenCalled()
})

it('persists retry routing, completes the task and redirects the live caller only once', async () => {
  expect((await POST(request())).status).toBe(200)
  expect(status).toBe('completed')
  expect(attributes).toMatchObject({
    excluded_workers: ['WKtest'],
    attempt_count: 1,
  })
  expect(destination?.pathname).toBe('/api/taskrouter/retry-or-overflow')
  expect(destination?.searchParams.get('callSid')).toBe('CAcaller')
  await POST(request())
  expect(mocks.updateCall).toHaveBeenCalledTimes(1)
})

it('does not retry an answered conference after its participants have left', async () => {
  attributes.call_offer = {
    workerSid: 'WKtest',
    reservationSid: 'WRtest',
    status: 'answered',
    channel: 'browser',
  }
  expect((await POST(request())).status).toBe(200)
  expect(status).toBe('completed')
  expect(destination).toBeUndefined()
  expect(mocks.missed).not.toHaveBeenCalled()
})

it('acknowledges a caller hanging up during redirect without an error', async () => {
  mocks.updateCall.mockRejectedValue({ status: 400, code: 21220 })
  expect((await POST(request())).status).toBe(200)
  expect(status).toBe('completed')
  expect(console.error).not.toHaveBeenCalled()
})

it.each(['completed', 'canceled'])(
  'acknowledges a task concurrently becoming %s without redirecting',
  async (terminalStatus) => {
    mocks.updateTask.mockImplementationOnce(async () => {
      status = terminalStatus
      throw { status: 400, code: 401 }
    })
    expect((await POST(request())).status).toBe(200)
    expect(destination).toBeUndefined()
    expect(console.error).not.toHaveBeenCalled()
  },
)

it('does not mistake an invalid redirect for a concurrent task completion', async () => {
  mocks.updateCall.mockRejectedValue({ status: 400, code: 21205 })
  expect((await POST(request())).status).toBe(500)
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('21205')
})

it('resumes a failed redirect on redelivery without counting a new attempt', async () => {
  mocks.updateCall.mockRejectedValueOnce({ status: 503, code: 20500 })
  expect((await POST(request())).status).toBe(500)
  expect((await POST(request())).status).toBe(200)
  expect(destination?.pathname).toBe('/api/taskrouter/retry-or-overflow')
  expect(attributes.attempt_count).toBe(1)
  await POST(request())
  expect(mocks.updateCall).toHaveBeenCalledTimes(2)
})

it('re-reads an answer saved while the end callback was updating the task', async () => {
  const update = mocks.updateTask.getMockImplementation()!
  mocks.updateTask.mockImplementationOnce(async (input) => {
    attributes.call_offer = {
      workerSid: 'WKtest',
      reservationSid: 'WRtest',
      status: 'answered',
      channel: 'browser',
    }
    version++
    return update(input)
  })
  expect((await POST(request())).status).toBe(200)
  expect(attributes.call_offer).toMatchObject({ status: 'answered' })
  expect(status).toBe('completed')
  expect(destination).toBeUndefined()
})

it('resumes after the attributes update succeeds but completion fails', async () => {
  const update = mocks.updateTask.getMockImplementation()!
  mocks.updateTask
    .mockImplementationOnce(update)
    .mockRejectedValueOnce({ status: 503 })
  expect((await POST(request())).status).toBe(500)
  expect((await POST(request())).status).toBe(200)
  expect(status).toBe('completed')
  expect(attributes.attempt_count).toBe(1)
  expect(destination?.pathname).toBe('/api/taskrouter/retry-or-overflow')
})

it.each(['completed', 'answered', 'canceled'])(
  'recovers a claimed handoff after a concurrent %s update without losing newer attributes',
  async (change) => {
    const update = mocks.updateTask.getMockImplementation()!
    mocks.updateTask
      .mockImplementationOnce(update)
      .mockImplementationOnce(async (input) => {
        if (change === 'answered') {
          attributes.call_offer = {
            workerSid: 'WKtest',
            reservationSid: 'WRtest',
            status: 'answered',
            channel: 'browser',
          }
        } else {
          status = change
        }
        attributes.concurrent_value = 'preserved'
        version++
        return update(input)
      })
    expect((await POST(request())).status).toBe(200)
    expect(attributes.concurrent_value).toBe('preserved')
    expect(console.error).not.toHaveBeenCalled()
    if (change === 'completed') {
      expect(destination?.pathname).toBe('/api/taskrouter/retry-or-overflow')
      expect(attributes.conference_handoff).toMatchObject({ delivered: true })
      await POST(request())
      expect(mocks.updateCall).toHaveBeenCalledTimes(1)
    } else {
      expect(destination).toBeUndefined()
      expect(mocks.missed).not.toHaveBeenCalled()
      if (change === 'answered')
        expect(attributes.call_offer).toMatchObject({ status: 'answered' })
    }
  },
)

it('does not release a handoff lease replaced while completion was in flight', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(100_000)
  const update = mocks.updateTask.getMockImplementation()!
  const replacement = {
    conferenceSid: 'CFtest',
    delivered: false,
    leaseUntil: 220_000,
  }
  mocks.updateTask
    .mockImplementationOnce(update)
    .mockImplementationOnce(async (input) => {
      attributes.conference_handoff = replacement
      version++
      return update(input)
    })
  expect((await POST(request())).status).toBe(500)
  expect(attributes.conference_handoff).toEqual(replacement)
  expect(destination).toBeUndefined()
  expect(mocks.missed).not.toHaveBeenCalled()
})

it('reports unexpected Twilio failures without leaking provider messages', async () => {
  mocks.updateTask.mockRejectedValue({
    status: 503,
    code: 20500,
    message: 'private caller information',
  })
  expect((await POST(request())).status).toBe(500)
  expect(destination).toBeUndefined()
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('20500')
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
    'private caller information',
  )
})

it('waits for an in-flight handoff and resumes only after its lease expires', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(100_000)
  status = 'completed'
  attributes.conference_handoff = {
    conferenceSid: 'CFtest',
    delivered: false,
    leaseUntil: 160_000,
  }
  expect((await POST(request())).status).toBe(500)
  expect(mocks.updateCall).not.toHaveBeenCalled()
  now.mockReturnValue(160_001)
  expect((await POST(request())).status).toBe(200)
  expect(destination?.pathname).toBe('/api/taskrouter/retry-or-overflow')
  await POST(request())
  expect(mocks.updateCall).toHaveBeenCalledTimes(1)
})

it('does not immediately repeat a successful redirect if acknowledgement fails', async () => {
  const update = mocks.updateTask.getMockImplementation()!
  mocks.updateTask
    .mockImplementationOnce(update)
    .mockImplementationOnce(update)
    .mockRejectedValueOnce({ status: 503 })
  expect((await POST(request())).status).toBe(500)
  expect(destination?.pathname).toBe('/api/taskrouter/retry-or-overflow')
  expect((await POST(request())).status).toBe(500)
  expect(mocks.updateCall).toHaveBeenCalledTimes(1)
})
