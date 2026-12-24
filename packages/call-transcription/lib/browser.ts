import type { TranscriptItem } from '@/types/sales-call'
import { liveSession, type Speaker } from './config'
import { createProjection, type CaptureGap, type RawTurn } from './integrity'
import { connectRealtime, monitorEnergy } from './browser-transport'
import { trackTurns } from './browser-turns'

type Sources = Partial<Record<Speaker, MediaStream | null | undefined>>
type Options = {
  connect?: typeof connectRealtime
  monitor?: typeof monitorEnergy
}

export function createLiveCallTranscription({
  connect = connectRealtime,
  monitor = monitorEnergy,
}: Options = {}) {
  const listeners = new Set<() => void>()
  const channels = new Map<
    AbortController,
    { capture: AbortSignal; drain: () => void }
  >()
  const partials = new Map<string, RawTurn>()
  const gaps: CaptureGap[] = []
  let projection = createProjection()
  let finalized = projection.initial
  let generation = 0
  let status = ''
  let isDraining = false

  function snapshot() {
    const visible: TranscriptItem[] = []
    for (const { id, rawText, speaker, timestamp } of partials.values()) {
      const text = projection.partialText(rawText, speaker, timestamp)
      if (text.trim())
        visible.push(
          Object.freeze({ id, text, speaker, timestamp, isFinal: false }),
        )
    }
    visible.sort((a, b) => a.timestamp - b.timestamp)
    const interim = visible.at(-1)
    Object.freeze(visible)
    return Object.freeze({
      ...finalized,
      status,
      isDraining,
      partials: visible,
      interimText: interim?.text ?? '',
      interimSpeaker: interim?.speaker ?? null,
      captureGaps: Object.freeze([...gaps, ...finalized.captureGaps]),
    })
  }
  let state = snapshot()
  function publish() {
    state = snapshot()
    listeners.forEach((listener) => listener())
  }
  function gap(speaker: Speaker, reason: CaptureGap['reason']) {
    if (gaps.some((item) => item.speaker === speaker && item.reason === reason))
      return
    gaps.push(Object.freeze({ speaker, reason }))
    publish()
  }
  function appendTurn(turn: RawTurn) {
    finalized = projection.append(turn)
    publish()
  }
  function clear() {
    for (const [channel, { capture }] of channels) {
      if (capture.aborted) channel.abort()
    }
    gaps.length = 0
    projection = createProjection()
    finalized = projection.initial
    partials.clear()
    publish()
  }
  function stop() {
    generation++
    channels.forEach(({ drain }) => drain())
    isDraining = channels.size > 0
    status = ''
    publish()
  }
  function cancel() {
    generation++
    for (const channel of channels.keys()) channel.abort()
    partials.clear()
    status = ''
    publish()
  }

  async function open(speaker: Speaker, stream: Sources[Speaker]) {
    const track = stream
      ?.getAudioTracks()
      .find((track) => track.readyState !== 'ended')
    if (!stream || !track) return gap(speaker, 'track-unavailable')
    const channel = new AbortController()
    const capture = new AbortController()
    const channelGeneration = generation
    const { signal } = channel
    const session = { capture: capture.signal, drain: () => channel.abort() }
    channels.set(channel, session)
    signal.addEventListener(
      'abort',
      () => {
        channels.delete(channel)
        capture.abort()
      },
      { once: true },
    )
    function disconnected() {
      if (signal.aborted) return
      channel.abort()
      if (channelGeneration === generation && !channels.size)
        status = 'Could not start transcription'
      gap(speaker, 'channel-failed')
    }
    const timeout = setTimeout(disconnected, 30000)
    signal.addEventListener('abort', () => clearTimeout(timeout), {
      once: true,
    })
    track.addEventListener?.('ended', () => session.drain(), {
      signal,
    })
    let sample: ReturnType<typeof monitor>
    try {
      sample = monitor(stream, capture.signal)
    } catch {
      sample = () => undefined
      gap(speaker, 'telemetry-unavailable')
    }
    const turns = trackTurns({
      sample,
      gap: (reason) => gap(speaker, reason),
      commit: (eventId) => {
        try {
          send({ type: 'input_audio_buffer.commit', event_id: eventId })
        } catch {
          disconnected()
        }
      },
      update({ id: item, window, rawText, state }) {
        const id = `${channelGeneration}:${speaker}:${item}`
        partials.delete(id)
        if (state !== 'partial')
          return appendTurn({
            id,
            speaker,
            ...window,
            rawText,
            interrupted: state === 'interrupted',
          })
        partials.set(id, { id, speaker, timestamp: window.timestamp, rawText })
        publish()
      },
    })
    signal.addEventListener(
      'abort',
      () => {
        turns.finish()
        if (isDraining && !channels.size) {
          isDraining = false
          publish()
        }
      },
      { once: true },
    )
    function drain() {
      if (capture.signal.aborted) return
      capture.abort()
      turns.flush()
      if (signal.aborted || !turns.pending()) return channel.abort()
      const deadline = setTimeout(() => channel.abort(), 2000)
      signal.addEventListener('abort', () => clearTimeout(deadline), {
        once: true,
      })
    }
    let send: Awaited<ReturnType<typeof connect>>
    try {
      send = await connect({
        speaker,
        stream,
        track,
        signal,
        captureSignal: capture.signal,
        disconnected,
        receive: (event) => {
          if (signal.aborted) return
          turns.receive(event)
          if (capture.signal.aborted && !turns.pending()) channel.abort()
        },
      })
      if (signal.aborted) return
      clearTimeout(timeout)
      send({ type: 'session.update', session: liveSession(speaker) })
      session.drain = drain
      const timer = setInterval(turns.tick, 40)
      capture.signal.addEventListener('abort', () => clearInterval(timer), {
        once: true,
      })
      status = 'Transcribing call...'
      publish()
    } catch {
      disconnected()
    }
  }

  async function start({ caller, agent: salesRep }: Sources) {
    cancel()
    status = 'Connecting transcription...'
    clear()
    const current = generation
    await Promise.all([open('caller', caller), open('agent', salesRep)])
    if (current === generation && !channels.size) {
      status = 'Could not start transcription'
      publish()
    }
  }

  return {
    start,
    stop,
    cancel,
    clear,
    appendTurn,
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
