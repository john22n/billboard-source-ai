import { speechRmsFloor } from './config'

export type AudioWindow = { timestamp: number; peakRms?: number }

export function trackAudioWindows(
  sample: () => number | undefined,
  commit: (eventId: string) => void,
  unavailable: () => void,
) {
  const pending = new Map<string, AudioWindow>()
  const acknowledged = new Map<string, AudioWindow>()
  let sequence = 0
  let windowStartedAt = Date.now()
  let speechStartedAt: number | undefined
  let lastVoiceAt: number | undefined
  let peakRms: number | undefined
  let missingSamples = false
  let streaming = false
  let capturing = true

  function measure() {
    let value
    try {
      value = sample()
    } catch {
      value = undefined
    }
    if (value === undefined || !Number.isFinite(value)) {
      if (!missingSamples) unavailable()
      missingSamples = true
      return
    }
    peakRms = Math.max(peakRms ?? 0, value)
    if (value >= speechRmsFloor) {
      speechStartedAt ??= Date.now()
      lastVoiceAt = Date.now()
    }
  }

  function current(): AudioWindow {
    return {
      timestamp: speechStartedAt ?? Date.now(),
      peakRms: missingSamples ? undefined : peakRms,
    }
  }

  function reset() {
    windowStartedAt = Date.now()
    speechStartedAt = lastVoiceAt = peakRms = undefined
    missingSamples = false
    streaming = false
  }

  function tick() {
    measure()
    const elapsed = Date.now() - windowStartedAt
    const paused = lastVoiceAt !== undefined && Date.now() - lastVoiceAt >= 600
    if (!paused && elapsed < (missingSamples ? 4000 : 15000)) return
    commitWindow()
  }

  function commitWindow() {
    const eventId = `commit-${++sequence}`
    pending.set(eventId, current())
    reset()
    commit(eventId)
  }

  function takePending() {
    const first = pending.keys().next()
    if (first.done) return
    const window = pending.get(first.value)
    pending.delete(first.value)
    return window
  }

  function reject(
    error?: { event_id?: string | null; code?: string | null } | null,
  ) {
    if (error?.event_id) pending.delete(error.event_id)
    else if (error?.code === 'input_audio_buffer_commit_empty') takePending()
  }

  function acknowledge(id: string) {
    const window = takePending()
    acknowledged.set(id, window ?? current())
    if (!window) reset()
  }

  function complete(id: string) {
    const window = acknowledged.get(id) ?? takePending()
    acknowledged.delete(id)
    if (window) return window
    if (capturing) measure()
    const timing = current()
    reset()
    return timing
  }

  return {
    tick,
    flush() {
      capturing = false
      if (!streaming && (speechStartedAt !== undefined || missingSamples))
        commitWindow()
    },
    reject,
    acknowledge,
    complete,
    speechStarted() {
      reset()
      speechStartedAt = Date.now()
    },
    partial(id: string) {
      const window = acknowledged.get(id) ?? pending.values().next().value
      if (window) return window
      streaming = true
      speechStartedAt ??= Date.now()
      return current()
    },
    hasUnfinishedAudio: () =>
      speechStartedAt !== undefined ||
      acknowledged.size > 0 ||
      pending.size > 0,
  }
}
