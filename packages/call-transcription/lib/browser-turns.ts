import { z } from 'zod/mini'
import { trackAudioWindows, type AudioWindow } from './audio-windows'
import type { CaptureGap } from './integrity'

const itemId = z.string().check(z.minLength(1))
const realtimeEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('error'),
    error: z.nullish(
      z.object({
        event_id: z.nullish(z.string()),
        code: z.nullish(z.string()),
      }),
    ),
  }),
  z.object({
    type: z.enum([
      'input_audio_buffer.committed',
      'input_audio_buffer.speech_started',
      'conversation.item.input_audio_transcription.failed',
    ]),
    item_id: itemId,
  }),
  z.object({
    type: z.literal('conversation.item.input_audio_transcription.delta'),
    item_id: itemId,
    delta: z.string(),
  }),
  z.object({
    type: z.literal('conversation.item.input_audio_transcription.completed'),
    item_id: itemId,
    transcript: z.string(),
  }),
])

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

  function partial(id: string, delta: string) {
    const text = (deltas.get(id) ?? '') + delta
    deltas.set(id, text)
    update(id, audio.partial(id), text, 'partial')
  }

  function receive(message: unknown) {
    const { data: event } = realtimeEvent.safeParse(message)
    if (!event) return
    if (event.type === 'error') {
      audio.reject(event.error)
      return gap('realtime-error')
    }
    const id = event.item_id
    if (completed.has(id)) return
    switch (event.type) {
      case 'input_audio_buffer.committed':
        return audio.acknowledge(id)
      case 'input_audio_buffer.speech_started':
        return audio.speechStarted()
      case 'conversation.item.input_audio_transcription.delta':
        return partial(id, event.delta)
      case 'conversation.item.input_audio_transcription.failed':
        gap('transcription-failed')
        return complete(id)
      case 'conversation.item.input_audio_transcription.completed':
        return complete(id, event.transcript)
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
