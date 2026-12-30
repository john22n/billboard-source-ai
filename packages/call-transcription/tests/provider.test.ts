import { expect, it, vi } from 'vitest'
import { createLiveCallTranscription } from '../live'

type Snapshot = ReturnType<
  ReturnType<typeof createLiveCallTranscription>['getSnapshot']
>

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
