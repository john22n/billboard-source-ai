import { expect, it } from 'vitest'
import {
  calculateOpenAIDurationCost,
  calculateOpenAITokenCost,
  REALTIME_TRANSCRIPTION_MODEL,
} from './openai-pricing'

it.each([
  ['gpt-6-luna', 0.35],
  ['gpt-5.4-mini', 3],
  ['gpt-4o-mini', 0.45],
] as const)(
  'charges Standard input and output rates for %s snapshots',
  (model, cost) => {
    expect(
      calculateOpenAITokenCost(`${model}-2026-12-01`, {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
      }),
    ).toBeCloseTo(cost, 8)
  },
)

it('charges live and recorded calls by elapsed seconds, including historical logs', () => {
  expect(REALTIME_TRANSCRIPTION_MODEL).toBe('gpt-live-transcribe')
  expect(
    calculateOpenAIDurationCost('gpt-live-transcribe-2026-12-01', 90),
  ).toBeCloseTo(0.0255, 8)
  expect(
    calculateOpenAIDurationCost('gpt-transcribe-2026-12-01', 90),
  ).toBeCloseTo(0.00675, 8)
  expect(calculateOpenAIDurationCost('whisper-1', 90)).toBeCloseTo(0.009, 8)
})
