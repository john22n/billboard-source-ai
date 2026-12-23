import { expect, it } from 'vitest'
import { spokenBudget } from './lead-money'

it.each([
  'Caller: Our budget is $1,000, maybe $2,000.',
  'Caller: My budget is $1,000 for Dallas or $2,000 for Denver.',
  'Caller: My budget is $1,000.\nCaller: My budget is $2,000.',
  'Sales Rep: I can spend $500 per month.',
  'Caller: I can spend $500 per month?',
  'Caller: My budget is $900. Or maybe $1,500.',
  'Caller: My monthly budget is $2,500 per 4 weeks.',
  'Caller: My monthly budget is $2,500 for the entire campaign.',
  'Caller: My monthly budget is $2,500 for the year.',
  'Caller: I can spend $2,500 per month for the whole campaign.',
])('does not infer a definite budget from %s', (speech) => {
  expect(spokenBudget(speech)).toBeUndefined()
})

it.each([
  '$2,500 per market',
  '$2,500 per month per market',
  '$2,500 per market for Denver',
])('keeps the monthly period and market scope for %s', (value) => {
  expect(spokenBudget(`Caller: My monthly budget is ${value}.`)).toMatchObject({
    text: '$2,500 per month per market',
    low: '2500',
    currency: 'USD',
    period: 'month',
    scope: 'market',
  })
})

it('keeps missing currency unknown and preserves monetary ranges', () => {
  expect(spokenBudget('Caller: Our budget is 2500 per month.')).toEqual({
    text: '2500 per month',
    low: '2500',
    high: '2500',
    period: 'month',
  })
  expect(
    spokenBudget('Caller: We can spend $500 to $900 per 4 weeks per market.'),
  ).toMatchObject({
    low: '500',
    high: '900',
    period: 'four_week',
    scope: 'market',
    currency: 'USD',
  })
})
