import { speechRmsFloor } from './config'

export type AudioWindow = {
  timestamp: number
  peakRms?: number
  windowMs?: number
  trailingSilenceMs?: number
}

const warmupSamples = 25
const backgroundSamples = 100

function createSpeechDetector() {
  const levels: number[] = []
  return (rms: number) => {
    levels.push(rms)
    if (levels.length > backgroundSamples) levels.shift()
    if (levels.length < warmupSamples) return rms >= speechRmsFloor
    const background = Math.min(...levels)
    const threshold = Math.max(0.0025, Math.min(0.012, background * 2))
    return rms >= threshold
  }
}

export function trackAudioWindows(
  sample: () => number | undefined,
  commit: (eventId: string) => void,
  unavailable: () => void,
  playbackTime: () => number,
) {
  const pending = new Map<string, AudioWindow>()
  const acknowledged = new Map<string, AudioWindow>()
  const awaitingResponseSince = new WeakMap<AudioWindow, number>()
  const speechWindows = new WeakSet<AudioWindow>()
  const isSpeech = createSpeechDetector()
  let sequence = 0
  let windowStartedAt = playbackTime()
  let captureOffset = 0
  let speechStartedAt: number | undefined
  let lastVoiceAt: number | undefined
  let peakRms: number | undefined
  let missingSamples = false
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
    if (isSpeech(value)) {
      speechStartedAt ??= playbackTime() + captureOffset
      lastVoiceAt = playbackTime()
    }
  }

  function current(): AudioWindow {
    const now = playbackTime()
    const window = {
      timestamp: speechStartedAt ?? now + captureOffset,
      peakRms: missingSamples ? undefined : peakRms,
      windowMs: now - windowStartedAt,
      trailingSilenceMs:
        missingSamples || lastVoiceAt === undefined
          ? undefined
          : now - lastVoiceAt,
    }
    if (lastVoiceAt !== undefined) speechWindows.add(window)
    return window
  }

  function reset() {
    windowStartedAt = playbackTime()
    speechStartedAt = lastVoiceAt = peakRms = undefined
    missingSamples = false
  }

  function tick(offset = 0) {
    captureOffset = offset
    measure()
    const now = playbackTime()
    const elapsed = now - windowStartedAt
    const pauseMs = elapsed >= 10000 ? 400 : 1000
    const paused = lastVoiceAt !== undefined && now - lastVoiceAt >= pauseMs
    if (!paused && elapsed < (missingSamples ? 4000 : 15000)) return
    commitWindow()
  }

  function commitWindow() {
    const eventId = `commit-${++sequence}`
    const window = current()
    awaitingResponseSince.set(window, Date.now())
    pending.set(eventId, window)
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
    if (error?.event_id) {
      const window = pending.get(error.event_id)
      pending.delete(error.event_id)
      return window
    }
    if (error?.code === 'input_audio_buffer_commit_empty') return takePending()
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
    heardSpeech: (window: AudioWindow) => speechWindows.has(window),
    setupSpeech() {
      measure()
      const heardSpeech = speechStartedAt !== undefined
      reset()
      return heardSpeech
    },
    stalled() {
      const cutoff = Date.now() - 20000
      return [...pending.values(), ...acknowledged.values()].some(
        (window) => (awaitingResponseSince.get(window) ?? Infinity) <= cutoff,
      )
    },
    flush() {
      capturing = false
      if (speechStartedAt !== undefined || missingSamples) commitWindow()
    },
    reject,
    acknowledge,
    complete,
    speechStarted() {
      reset()
      speechStartedAt = playbackTime() + captureOffset
    },
    partial(id: string) {
      const window = acknowledged.get(id) ?? pending.values().next().value
      if (window) return window
      speechStartedAt ??= playbackTime() + captureOffset
      return current()
    },
    hasUnfinishedAudio: () =>
      speechStartedAt !== undefined ||
      acknowledged.size > 0 ||
      pending.size > 0,
  }
}
