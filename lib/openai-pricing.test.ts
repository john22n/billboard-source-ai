import { expect, it } from 'vitest'
import { calculateOpenAITokenCost } from './openai-pricing'

it('prices the assessment snapshot without changing historical GPT-4o usage', () => {
  const usage = { prompt_tokens: 2000, completion_tokens: 3000 }
  expect(calculateOpenAITokenCost('gpt-5.4-2026-03-05', usage)).toBeCloseTo(
    0.05,
  )
  expect(calculateOpenAITokenCost('gpt-4o-2024-08-06', usage)).toBeCloseTo(
    0.035,
  )
})
