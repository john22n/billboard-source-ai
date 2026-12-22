import { trackAudioWindows, type AudioWindow } from './audio-windows'
import type { RealtimeEvent } from './browser-transport'
import type { CaptureGap } from './integrity'

type Options = {
  sample: () => number | undefined
  commit: (eventId: string) => void
  gap: (reason: CaptureGap['reason']) => void
  update: (
    id: string,
    window: AudioWindow,
    text: string,
    state: 'partial' | 'final' | 'interrupted',
  ) => void
}

export function trackTurns({ sample, commit, gap, update }: Options) {
  const audio = trackAudioWindows(sample, commit, () =>
    gap('telemetry-unavailable'),
  )
  const completed = new Set<string>()
  const deltas = new Map<string, string>()

  function complete(id: string, transcript?: string) {
    completed.add(id)
    update(
      id,
      audio.complete(id),
      transcript ?? deltas.get(id) ?? '',
      transcript === undefined ? 'interrupted' : 'final',
    )
    deltas.delete(id)
  }

  function partial(id: string, delta?: string) {
    if (typeof delta !== 'string') return
    const text = (deltas.get(id) ?? '') + delta
    deltas.set(id, text)
    update(id, audio.partial(id), text, 'partial')
  }

  function receive({
    type,
    item_id: id,
    delta,
    transcript,
    error,
  }: RealtimeEvent) {
    if (type === 'error') {
      audio.reject(error)
      return gap('realtime-error')
    }
    if (!id || completed.has(id)) return
    switch (type) {
      case 'input_audio_buffer.committed':
        return audio.acknowledge(id)
      case 'input_audio_buffer.speech_started':
        return audio.speechStarted()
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
      update(id, audio.partial(id), text, 'interrupted')
    }
    if (deltas.size || audio.hasUnfinishedAudio()) gap('turn-interrupted')
  }

  return { tick: audio.tick, receive, finish }
}
