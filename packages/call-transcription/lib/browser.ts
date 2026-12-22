import type { TranscriptItem } from '@/types/sales-call'
import { liveSession } from './config'
import { project, type CaptureGap, type RawTurn } from './integrity'
import { connectRealtime, monitorEnergy } from './browser-transport'
import { trackTurns } from './browser-turns'

type Speaker = RawTurn['speaker']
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
  const channels = new Set<AbortController>()
  const partials = new Map<string, TranscriptItem>()
  const records: RawTurn[] = []
  const gaps: CaptureGap[] = []
  let projection = project(records)
  let generation = 0
  let status = ''

  function snapshot() {
    const visible = [...partials.values()].sort(
      (a, b) => a.timestamp - b.timestamp,
    )
    const interim = visible.at(-1)
    Object.freeze(visible)
    return Object.freeze({
      ...projection.snapshot,
      status,
      partials: visible,
      interimText: interim?.text ?? '',
      interimSpeaker: interim?.speaker ?? null,
      captureGaps: Object.freeze([...gaps, ...projection.snapshot.captureGaps]),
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
    records.push({ ...turn })
    projection = project(records)
    publish()
  }
  function clear() {
    records.length = gaps.length = 0
    projection = project(records)
    partials.clear()
    publish()
  }
  function stop() {
    generation++
    channels.forEach((channel) => channel.abort())
    channels.clear()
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
    const channelGeneration = generation
    const { signal } = channel
    channels.add(channel)
    function disconnected() {
      if (signal.aborted) return
      channel.abort()
      channels.delete(channel)
      if (!channels.size) status = 'Could not start transcription'
      gap(speaker, 'channel-failed')
    }
    const timeout = setTimeout(disconnected, 30000)
    signal.addEventListener('abort', () => clearTimeout(timeout), {
      once: true,
    })
    track.addEventListener?.('ended', disconnected, { signal })
    let sample: ReturnType<typeof monitor>
    try {
      sample = monitor(stream, signal)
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
      update(item, window, rawText, state) {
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
        const text = projection.partialText(rawText, speaker, window.timestamp)
        if (text.trim())
          partials.set(
            id,
            Object.freeze({
              id,
              speaker,
              text,
              timestamp: window.timestamp,
              isFinal: false,
            }),
          )
        publish()
      },
    })
    signal.addEventListener('abort', turns.finish, { once: true })
    let send: Awaited<ReturnType<typeof connect>>
    try {
      send = await connect({
        stream,
        track,
        signal,
        disconnected,
        receive: (event) => {
          if (!signal.aborted) turns.receive(event)
        },
      })
      if (signal.aborted) return
      clearTimeout(timeout)
      send({ type: 'session.update', session: liveSession })
      const timer = setInterval(turns.tick, 40)
      signal.addEventListener('abort', () => clearInterval(timer), {
        once: true,
      })
      status = 'Transcribing call...'
      publish()
    } catch {
      disconnected()
    }
  }

  async function start({ caller, agent }: Sources) {
    stop()
    status = 'Connecting transcription...'
    clear()
    const current = generation
    await Promise.all([open('caller', caller), open('agent', agent)])
    if (current === generation && !channels.size) {
      status = 'Could not start transcription'
      publish()
    }
  }

  return {
    start,
    stop,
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
