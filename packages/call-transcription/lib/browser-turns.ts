import type { RealtimeEvent } from './browser-transport'
import { speechRmsFloor } from './config'
import type { CaptureGap } from './integrity'

type Window = { timestamp: number; peakRms?: number }
type Options = {
  sample: () => number | undefined
  commit: () => void
  gap: (reason: CaptureGap['reason']) => void
  update: (
    id: string,
    window: Window,
    text: string,
    state: 'partial' | 'final' | 'interrupted',
  ) => void
}

export function trackTurns({ sample, commit, gap, update }: Options) {
  const awaitingAck: Window[] = []
  const windows = new Map<string, Window>()
  const completed = new Set<string>()
  const deltas = new Map<string, string>()
  let since = Date.now()
  let started: number | undefined
  let lastVoice: number | undefined
  let peakRms: number | undefined
  let unavailable = false

  function measure() {
    let value
    try {
      value = sample()
    } catch {
      value = undefined
    }
    if (value === undefined || !Number.isFinite(value)) {
      if (!unavailable) gap('telemetry-unavailable')
      unavailable = true
      return
    }
    peakRms = Math.max(peakRms ?? 0, value)
    if (value >= speechRmsFloor) {
      started ??= Date.now()
      lastVoice = Date.now()
    }
  }

  function current(): Window {
    return {
      timestamp: started ?? Date.now(),
      peakRms: unavailable ? undefined : peakRms,
    }
  }

  function reset() {
    since = Date.now()
    started = lastVoice = peakRms = undefined
    unavailable = false
  }

  function tick() {
    measure()
    const elapsed = Date.now() - since
    const paused = lastVoice !== undefined && Date.now() - lastVoice >= 600
    if (!paused && elapsed < (unavailable ? 4000 : 15000)) return
    awaitingAck.push(current())
    reset()
    commit()
  }

  function partial(id: string, delta?: string) {
    if (typeof delta !== 'string') return
    const text = (deltas.get(id) ?? '') + delta
    deltas.set(id, text)
    if (!windows.has(id)) started ??= Date.now()
    update(id, windows.get(id) ?? current(), text, 'partial')
  }

  function complete(id: string, transcript?: string) {
    completed.add(id)
    const window = windows.get(id) ?? awaitingAck.shift()
    if (!window) measure()
    const timing = window ?? current()
    update(
      id,
      timing,
      transcript ?? deltas.get(id) ?? '',
      transcript === undefined ? 'interrupted' : 'final',
    )
    deltas.delete(id)
    windows.delete(id)
    if (!window) reset()
  }

  function acknowledge(id: string) {
    const pending = awaitingAck.shift()
    windows.set(id, pending ?? current())
    if (!pending) reset()
  }

  function receive({ type, item_id: id, delta, transcript }: RealtimeEvent) {
    if (type === 'error') return gap('realtime-error')
    if (!id || completed.has(id)) return
    switch (type) {
      case 'input_audio_buffer.committed':
        return acknowledge(id)
      case 'input_audio_buffer.speech_started':
        reset()
        started = Date.now()
        return
      case 'conversation.item.input_audio_transcription.delta':
        return partial(id, delta)
      case 'conversation.item.input_audio_transcription.failed':
        gap('transcription-failed')
        return complete(id)
      case 'conversation.item.input_audio_transcription.completed':
        return complete(id, transcript)
    }
  }

  function finish() {
    for (const [id, text] of deltas) {
      update(id, windows.get(id) ?? current(), text, 'interrupted')
    }
    if (
      started !== undefined ||
      deltas.size ||
      windows.size ||
      awaitingAck.length
    )
      gap('turn-interrupted')
  }

  return { tick, receive, finish }
}
