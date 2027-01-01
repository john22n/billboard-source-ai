import type { TranscriptItem } from '@/types/sales-call'
import { liveSession, type Speaker } from './config'
import {
  createProjection,
  speakerNames,
  type CaptureGap,
  type RawTurn,
} from './integrity'
import { connectRealtime, monitorEnergy } from './browser-transport'
import { bufferAudio } from './browser-audio'
import { trackTurns } from './browser-turns'

type Sources = Partial<Record<Speaker, MediaStream | null | undefined>>
type Options = {
  buffer?: typeof bufferAudio
  connect?: typeof connectRealtime
  monitor?: typeof monitorEnergy
}

function liveTrack(stream: Sources[Speaker]) {
  return stream?.getAudioTracks().find((track) => track.readyState !== 'ended')
}

export function createLiveCallTranscription({
  buffer = bufferAudio,
  connect = connectRealtime,
  monitor = monitorEnergy,
}: Options = {}) {
  const listeners = new Set<() => void>()
  const connected = new Set<Speaker>()
  const senders = new Map<Speaker, Promise<void>>()
  const channels = new Map<AbortController, { drain: () => void }>()
  const partials = new Map<string, RawTurn>()
  const gaps: CaptureGap[] = []
  let projection = createProjection()
  let finalized = projection.initial
  let generation = 0
  let connectionId = 0
  let sources: Sources | undefined
  const retries = new Set<ReturnType<typeof setTimeout>>()
  let status = ''
  let isDraining = false

  function connectionStatus() {
    if (!sources || !connected.size) return status
    return connected.size === Object.keys(sources).length
      ? 'Transcribing call...'
      : 'Connecting transcription...'
  }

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
      status: connectionStatus(),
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
    cancel()
    gaps.length = 0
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
    isDraining = channels.size > 0
    channels.forEach(({ drain }) => drain())
    isDraining = channels.size > 0
    status = ''
    publish()
  }
  function cancel() {
    stopRecovery()
    for (const channel of channels.keys()) channel.abort()
    senders.clear()
    partials.clear()
    status = ''
    publish()
  }

  async function open(
    speaker: Speaker,
    { attempt = 0, backoff = 0, direct = false } = {},
  ) {
    const channelGeneration = generation
    const stream = sources?.[speaker]
    function retry(delay: number, connectionBackoff = 0) {
      if (channelGeneration !== generation || !sources || !(speaker in sources))
        return
      const timer = setTimeout(() => {
        retries.delete(timer)
        void open(speaker, {
          attempt: attempt + 1,
          backoff: connectionBackoff,
          direct,
        })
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
    const input = new AbortController()
    input.signal.addEventListener('abort', () => {
      connected.delete(speaker)
    })
    const sessionId = ++connectionId
    const { signal } = channel
    channels.set(channel, { drain })
    signal.addEventListener(
      'abort',
      () => {
        channels.delete(channel)
        input.abort()
        capture.abort()
      },
      { once: true },
    )
    function disconnected() {
      if (signal.aborted) return
      if (!input.signal.aborted) retry(0, Math.min(30000, 1000 * 2 ** attempt))
      gap(speaker, 'channel-failed')
      channel.abort()
      if (channelGeneration === generation && !channels.size)
        status = 'Could not start transcription'
      publish()
    }
    function replaceTrack() {
      if (input.signal.aborted) return
      drain()
      gap(speaker, 'channel-failed')
      retry(0)
    }
    track.addEventListener?.('ended', replaceTrack, { signal: input.signal })
    let failedTurns = 0
    function whileCapturing(callback: () => void, interval: number) {
      const timer = setInterval(callback, interval)
      input.signal.addEventListener('abort', () => clearInterval(timer), {
        once: true,
      })
    }
    whileCapturing(() => {
      if (failedTurns >= 3 || turns.stalled()) return replaceTrack()
      const current = liveTrack(sources?.[speaker])
      if (track.readyState === 'ended' || current?.id !== track.id)
        replaceTrack()
    }, 250)
    let timestamp: number | undefined
    let rms = 0
    let sample: ReturnType<typeof monitor> = () => rms
    const turns = trackTurns({
      sample: () => sample(),
      playbackTime: () => timestamp ?? Date.now(),
      gap: (reason) => {
        if (reason === 'transcription-failed') failedTurns++
        gap(speaker, reason)
      },
      commit: (eventId) => {
        try {
          send({ type: 'input_audio_buffer.commit', event_id: eventId })
        } catch {
          disconnected()
        }
      },
      update({ id: item, window, rawText, state }) {
        const id = `${sessionId}:${speaker}:${item}`
        if (state === 'final' && rawText.trim()) {
          failedTurns = 0
          attempt = 0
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
    function flush() {
      if (capture.signal.aborted) return
      capture.abort()
      turns.flush()
      if (signal.aborted || !turns.pending()) return channel.abort()
    }
    function drain() {
      if (input.signal.aborted) return
      input.abort()
      const deadline = setTimeout(() => {
        if (!capture.signal.aborted) gap(speaker, 'turn-interrupted')
        channel.abort()
      }, 20000)
      signal.addEventListener('abort', () => clearTimeout(deadline), {
        once: true,
      })
      audio.stop()
    }
    let ready = false
    function prepareAudio(source: MediaStream, original: MediaStreamTrack) {
      try {
        const buffered = direct
          ? undefined
          : buffer({
              track: original,
              signal: capture.signal,
              drained: flush,
              overflow: () => gap(speaker, 'turn-interrupted'),
              failed() {
                if (capture.signal.aborted) return
                direct = true
                disconnected()
              },
              level(block) {
                rms = block.rms
                timestamp = block.playedThrough
                turns.tick(block.capturedFrom - block.playedThrough)
              },
            })
        if (buffered) return buffered
      } catch {
        gap(speaker, 'channel-failed')
      }
      direct = true
      try {
        sample = monitor(source, capture.signal)
      } catch {
        sample = () => undefined
        gap(speaker, 'telemetry-unavailable')
      }
      whileCapturing(() => {
        if (ready) turns.tick()
        else if (turns.setupSpeech()) gap(speaker, 'turn-interrupted')
      }, 40)
      return {
        stream: source,
        track: original,
        stop: () => (ready ? flush() : disconnected()),
        play: () => undefined,
      }
    }
    const audio = prepareAudio(stream, track)
    let send: Awaited<ReturnType<typeof connect>>
    async function negotiate(wait: number) {
      if (wait && !input.signal.aborted)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resume, wait)
          function resume() {
            clearTimeout(timer)
            input.signal.removeEventListener('abort', resume)
            resolve()
          }
          input.signal.addEventListener('abort', resume)
        })
      if (signal.aborted) return
      const peer = new AbortController()
      const transport = AbortSignal.any([signal, peer.signal])
      const timeout = setTimeout(lost, 30000)
      transport.addEventListener('abort', () => clearTimeout(timeout), {
        once: true,
      })
      function lost() {
        if (transport.aborted) return
        peer.abort()
        if (direct || ready || input.signal.aborted) return disconnected()
        void negotiate(Math.min(30000, 1000 * 2 ** attempt++))
      }
      try {
        const transmit = await connect({
          speaker,
          stream: audio.stream,
          track: audio.track,
          signal: transport,
          captureSignal: AbortSignal.any([capture.signal, peer.signal]),
          disconnected: lost,
          receive: (event) => {
            if (transport.aborted) return
            turns.receive(event)
            if (capture.signal.aborted && !turns.pending()) channel.abort()
          },
        })
        if (transport.aborted) return
        send = transmit
        send({ type: 'session.update', session: liveSession(speaker) })
        ready = true
        await audio.play()
        transport.throwIfAborted()
        clearTimeout(timeout)
        if (!input.signal.aborted) connected.add(speaker)
        publish()
      } catch {
        lost()
      }
    }
    const previous = senders.get(speaker)
    const released = new Promise<void>((resolve) => {
      capture.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    senders.set(speaker, previous ? previous.then(() => released) : released)
    if (previous) await previous
    await negotiate(backoff)
  }

  async function start(streams: Sources) {
    clear()
    sources = streams
    status = 'Connecting transcription...'
    publish()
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
