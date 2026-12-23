import { expect, it, vi } from 'vitest'
import { createLiveCallTranscription } from '../live'
import { sanitizeCallTranscript } from '../server'

function measure(samples: number[], run: () => void) {
  const start = performance.now()
  run()
  samples.push(performance.now() - start)
}

function budget(name: string, samples: number[], limit: number) {
  const p95 = samples.sort((a, b) => a - b)[
    Math.ceil(samples.length * 0.95) - 1
  ]
  console.log(`${name}: ${p95.toFixed(3)} ms p95 (${samples.length} samples)`)
  expect.soft(p95, name).toBeLessThan(limit)
}

it.runIf(process.env.TRANSCRIPT_BENCHMARK === '1')(
  'meets live integrity budgets over a 30-minute call',
  async () => {
    type Options = NonNullable<
      Parameters<typeof createLiveCallTranscription>[0]
    >
    let receive!: Parameters<NonNullable<Options['connect']>>[0]['receive']
    const call = createLiveCallTranscription({
      connect: async (channel) => {
        receive = channel.receive
        return () => undefined
      },
      monitor: () => () => 0.1,
    })
    const stream = { getAudioTracks: () => [{}] } as unknown as MediaStream
    vi.useFakeTimers({ toFake: ['Date'] })
    const deltas: number[] = []
    const finals: number[] = []
    const late: number[] = []
    const batch: number[] = []
    const lines = [
      'I want to advertise near the airport.',
      'Which part of Denver works best?',
      'We need the downtown area and Aurora.',
      'We have digital billboards available in April.',
      'Can you send me pricing for three months?',
      'Billboard Source, Nutshell, poster, bulletin, LED.',
      'Please send the details to our office.',
      'What is your budget for that location?',
    ]
    try {
      await call.start({ caller: stream })
      for (let i = 0; i < 600; i++) {
        const delayed = i % 6 === 5
        const onset = delayed ? i - 1 : i % 6 === 4 ? i + 1 : i
        const rawText = lines[onset % lines.length]
        const id = String(onset)
        vi.setSystemTime(onset * 3000)
        if (i % 2 === 0) {
          measure(deltas, () =>
            receive({
              type: 'conversation.item.input_audio_transcription.delta',
              item_id: id,
              delta: rawText.slice(0, 18),
            }),
          )
          measure(finals, () =>
            receive({
              type: 'conversation.item.input_audio_transcription.completed',
              item_id: id,
              transcript: rawText,
            }),
          )
        } else {
          measure(delayed ? late : finals, () =>
            call.appendTurn({
              id,
              speaker: 'agent',
              timestamp: Date.now(),
              rawText,
              peakRms: 0.1,
            }),
          )
        }
      }
      const transcript = call
        .getSnapshot()
        .sourceVersion.records.map((record) => record.rawText)
        .join('\n')
      for (let i = 0; i < 50; i++)
        measure(batch, () => sanitizeCallTranscript(transcript))
      budget('delta', deltas, 2)
      budget('final', finals, 5)
      budget('late final', late, 10)
      budget('complete call', batch, 25)
    } finally {
      call.stop()
      vi.useRealTimers()
    }
  },
  60000,
)
