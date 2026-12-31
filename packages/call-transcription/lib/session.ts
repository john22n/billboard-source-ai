import { createLiveCallTranscription as createOpenAI } from './browser'
import { followTwilio, type Snapshot } from './twilio-client'

type BrowserSession = ReturnType<typeof createOpenAI>
type Start =
  | { provider: 'twilio'; sessionId: string }
  | (Parameters<BrowserSession['start']>[0] & {
      provider?: 'openai'
      sessionId?: string
    })
type Options = NonNullable<Parameters<typeof createOpenAI>[0]> & {
  subscribeTwilio?: (
    sessionId: string,
    publish: (snapshot: Snapshot) => void,
    signal: AbortSignal,
  ) => void | Promise<void>
}

export function createLiveCallTranscription({
  subscribeTwilio,
  ...options
}: Options = {}) {
  const openAI = createOpenAI(options)
  const listeners = new Set<() => void>()
  const empty = openAI.getSnapshot()
  let state: Snapshot = empty
  let sessionId: string | undefined
  let subscription: AbortController | undefined

  function publish(snapshot: Snapshot) {
    state = snapshot
    listeners.forEach((listener) => listener())
  }
  openAI.subscribe(() => {
    if (!subscription) publish(openAI.getSnapshot())
  })

  async function start(input: Start) {
    if (input.sessionId && input.sessionId === sessionId) return
    sessionId = input.sessionId
    subscription?.abort()
    subscription = undefined
    if (input.provider !== 'twilio') return openAI.start(input)

    subscription = new AbortController()
    const { signal } = subscription
    openAI.cancel()
    openAI.clear()
    publish(
      Object.freeze({
        ...empty,
        sessionId,
        status: 'Connecting transcription...',
      }),
    )
    try {
      if (!sessionId) throw new Error('Unavailable subscription')
      const receive = (snapshot: Snapshot) => {
        if (!signal.aborted) publish(snapshot)
      }
      if (subscribeTwilio) await subscribeTwilio(sessionId, receive, signal)
      else followTwilio(sessionId, receive, signal, empty)
    } catch {
      if (signal.aborted) return
      subscription?.abort()
      publish(
        Object.freeze({
          ...state,
          status: 'Could not start transcription',
          captureGaps: Object.freeze([
            ...state.captureGaps,
            { reason: 'channel-failed' as const },
          ]),
        }),
      )
    }
  }

  function disconnect() {
    subscription?.abort()
    sessionId = undefined
    publish(
      Object.freeze({
        ...state,
        status: '',
        isDraining: false,
        partials: empty.partials,
        interimText: '',
        interimSpeaker: null,
      }),
    )
  }

  return {
    start,
    stop: () => (subscription ? disconnect() : openAI.stop()),
    cancel: () => (subscription ? disconnect() : openAI.cancel()),
    clear: () => {
      if (!subscription) return openAI.clear()
      subscription.abort()
      sessionId = undefined
      publish(empty)
    },
    appendTurn: openAI.appendTurn,
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
