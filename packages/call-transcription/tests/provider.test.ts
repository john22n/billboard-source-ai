import { expect, it, vi } from 'vitest'
import { createLiveCallTranscription } from '../live'

type Snapshot = ReturnType<
  ReturnType<typeof createLiveCallTranscription>['getSnapshot']
>

it('resumes from the last revision and replaces dialogue without promoting partials or losing repeated replies', async () => {
  vi.useFakeTimers()
  const call = createLiveCallTranscription()
  const yes = {
    id: '1',
    speaker: 'caller',
    timestamp: 1,
    text: 'Yes.',
    isFinal: true,
  }
  const turns = [
    yes,
    { ...yes, id: '2', timestamp: 2 },
    { ...yes, id: '3', speaker: 'agent', text: 'How much?', isFinal: false },
  ]
  const sessionId = 'WRone'
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ sessionId, revision: 3, status: 'active', turns }),
    )
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(
      Response.json({
        sessionId,
        revision: 5,
        status: 'complete',
        completedVersion: 2,
        orderingUncertain: true,
        turns: [{ ...yes, speaker: 'agent', text: 'Confirmed.' }],
      }),
    )
    .mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', request)
  try {
    await call.start({ provider: 'twilio', sessionId })
    await vi.advanceTimersByTimeAsync(0)
    expect(call.getSnapshot()).toMatchObject({
      formatted: 'Caller: Yes.\nCaller: Yes.',
      interimText: 'How much?',
    })
    await vi.advanceTimersByTimeAsync(6000)
    expect(String(request.mock.calls[2][0])).toContain('after=3')
    expect(call.getSnapshot()).toMatchObject({
      formatted: 'Sales Rep: Confirmed.',
      interimText: '',
      completedVersion: 2,
      status: 'Transcript complete · Speaker order is approximate',
      orderingUncertain: true,
      captureGaps: [],
      sessionId,
    })
    call.clear()
    const reads = request.mock.calls.length
    await vi.advanceTimersByTimeAsync(6000)
    expect(request).toHaveBeenCalledTimes(reads)
    expect(call.getSnapshot().formatted).toBe('')
  } finally {
    call.cancel()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('pins capture through reconnect and isolates the next call from late Twilio snapshots', async () => {
  const remote = createLiveCallTranscription()
  remote.appendTurn({
    id: 'one',
    speaker: 'agent',
    rawText: 'Which city?',
    timestamp: 1,
  })
  const deliveries: ((snapshot: Snapshot) => void)[] = []
  const subscriptions: AbortSignal[] = []
  const options = {
    subscribeTwilio(
      sessionId: string,
      publish: (snapshot: Snapshot) => void,
      signal: AbortSignal,
    ) {
      expect(sessionId).toBe('first')
      subscriptions.push(signal)
      deliveries.push(publish)
      publish(remote.getSnapshot())
    },
    monitor: () => () => 0,
    connect: vi.fn(async () => vi.fn()),
  }
  const call = createLiveCallTranscription(options)
  const stream = { getAudioTracks: () => [{}] } as unknown as MediaStream
  const first = {
    sessionId: 'first',
    provider: 'twilio' as const,
    caller: stream,
    agent: stream,
  }
  const updated = { ...first, provider: 'openai' as const }
  try {
    await call.start(first)
    await call.start(updated)
    expect(call.getSnapshot()).toEqual(remote.getSnapshot())
    expect(options.connect).not.toHaveBeenCalled()
    expect(subscriptions).toHaveLength(1)
    call.stop()
    expect(subscriptions[0].aborted).toBe(true)

    const second = { ...updated, sessionId: 'second' }
    await call.start(second)
    await call.start(second)
    expect(options.connect).toHaveBeenCalledTimes(2)
    deliveries[0](remote.getSnapshot())
    expect(call.getSnapshot()).toMatchObject({
      status: 'Transcribing call...',
      formatted: '',
      partials: [],
      captureGaps: [],
      sourceVersion: { records: [] },
      extractionReady: false,
    })
  } finally {
    call.cancel()
  }
})
