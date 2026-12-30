import type { TranscriptItem } from '@/types/sales-call'
import { liveSession, type Speaker } from './config'
import {
  createProjection,
  speakerNames,
  type CaptureGap,
  type RawTurn,
} from './integrity'
import { connectRealtime, monitorEnergy } from './browser-transport'
import { trackTurns } from './browser-turns'

type Sources = Partial<Record<Speaker, MediaStream | null | undefined>>
type Options = {
  connect?: typeof connectRealtime
  monitor?: typeof monitorEnergy
}

function liveTrack(stream: Sources[Speaker]) {
  return stream?.getAudioTracks().find((track) => track.readyState !== 'ended')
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
  const unanswered = { agent: 0, caller: 0 }
  let projection = createProjection()
  let finalized = projection.initial
  let generation = 0
  let connectionId = 0
  let sources: Sources | undefined
  const retries = new Set<ReturnType<typeof setTimeout>>()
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
      isCapturing: !!sources,
      isDraining,
      affectedSpeakers: Object.freeze(
        (['agent', 'caller'] as const)
          .filter((speaker) =>
            gaps.some(
              (gap) =>
                gap.speaker === speaker &&
                gap.reason !== 'telemetry-unavailable',
            ),
          )
          .map((speaker) => speakerNames[speaker]),
      ),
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
    unanswered.agent = unanswered.caller = 0
    projection = createProjection()
    finalized = projection.initial
    partials.clear()
    publish()
  }
  function stopRecovery() {
    generation++
    sources = undefined
    retries.forEach(clearTimeout)
    retries.clear()
  }
  function stop() {
    stopRecovery()
    channels.forEach(({ drain }) => drain())
    isDraining = channels.size > 0
    status = ''
    publish()
  }
  function cancel() {
    stopRecovery()
    for (const channel of channels.keys()) channel.abort()
    partials.clear()
    status = ''
    publish()
  }

  async function open(speaker: Speaker, attempt = 0) {
    const channelGeneration = generation
    const stream = sources?.[speaker]
    function retry(delay: number) {
      if (channelGeneration !== generation || !sources || !(speaker in sources))
        return
      const timer = setTimeout(() => {
        retries.delete(timer)
        void open(speaker, attempt + 1)
      }, delay)
      retries.add(timer)
    }
    const track = liveTrack(stream)
    if (!stream || !track) {
      retry(250)
      return gap(speaker, 'track-unavailable')
    }
    const channel = new AbortController()
    const capture = new AbortController()
    const sessionId = ++connectionId
    const { signal } = channel
    const session = {
      capture: capture.signal,
      drain() {
        channel.abort()
        gap(speaker, 'channel-failed')
      },
    }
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
      if (!capture.signal.aborted) retry(Math.min(30000, 1000 * 2 ** attempt))
      channel.abort()
      if (channelGeneration === generation && !channels.size)
        status = 'Could not start transcription'
      gap(speaker, 'channel-failed')
    }
    const timeout = setTimeout(disconnected, 30000)
    signal.addEventListener('abort', () => clearTimeout(timeout), {
      once: true,
    })
    function replaceTrack() {
      if (capture.signal.aborted) return
      gap(speaker, 'channel-failed')
      session.drain()
      retry(0)
    }
    track.addEventListener?.('ended', replaceTrack, { signal })
    let emptyResults = 0
    const oneSided = () => emptyResults >= 3 && unanswered[speaker] >= 3
    const watchTrack = setInterval(() => {
      if (turns.stalled()) return replaceTrack()
      const current = liveTrack(sources?.[speaker])
      if (track.readyState === 'ended' || current?.id !== track.id)
        replaceTrack()
    }, 250)
    capture.signal.addEventListener('abort', () => clearInterval(watchTrack), {
      once: true,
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
        const id = `${sessionId}:${speaker}:${item}`
        if (state === 'final') {
          if (rawText.trim()) {
            emptyResults = 0
            unanswered[speaker] = 0
            unanswered[speaker === 'agent' ? 'caller' : 'agent']++
            attempt = 0
          } else if (
            window.trailingSilenceMs !== undefined ||
            window.peakRms === undefined
          ) {
            emptyResults++
            if (window.trailingSilenceMs !== undefined || oneSided())
              gap(speaker, 'transcription-failed')
          }
        }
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
      const deadline = setTimeout(() => channel.abort(), 10000)
      signal.addEventListener('abort', () => clearTimeout(deadline), {
        once: true,
      })
    }
    const setupTimer = setInterval(() => {
      if (turns.setupSpeech()) gap(speaker, 'turn-interrupted')
    }, 40)
    capture.signal.addEventListener('abort', () => clearInterval(setupTimer), {
      once: true,
    })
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
          if (oneSided() && !turns.pending() && !capture.signal.aborted) {
            unanswered[speaker] = 0
            return replaceTrack()
          }
          if (capture.signal.aborted && !turns.pending()) channel.abort()
        },
      })
      if (signal.aborted) return
      clearInterval(setupTimer)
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

  async function start(streams: Sources) {
    cancel()
    sources = streams
    status = 'Connecting transcription...'
    clear()
    const current = generation
    await Promise.all([open('caller'), open('agent')])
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
