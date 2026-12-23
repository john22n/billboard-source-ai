import { NextRequest } from 'next/server'
import { generateText } from 'ai'
import { expect, it, vi } from 'vitest'
import { verifyMarketReceipt } from '@/lib/market-receipt'
import { POST } from './route'

const { session, row, embed } = vi.hoisted(() => ({
  session: { userId: 'rep', sessionStartedAt: 42 },
  embed: vi.fn(async () => ({ usage: {}, data: [{ embedding: [1] }] })),
  row: {
    id: 18,
    city: 'Dallas',
    state: 'TX',
    market: 'DFW',
    similarity: 1,
    four_week_range: '',
    market_range: '',
    general_range: '$0 - $100.50, $100 - $200, $200 - $1,000',
  },
}))
vi.mock('@/lib/auth', () => ({ getSession: async () => session }))
vi.mock('@/lib/config', () => ({
  serverConfig: {
    auth: { jwtSecret: 'test-secret' },
    openai: { requireApiKey: () => 'test' },
  },
  isMissingConfig: () => false,
}))
vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ allowed: true }),
}))
vi.mock('@/lib/dal', () => ({
  logOpenAIEmbeddingUsage: vi.fn(),
  logOpenAITokenUsage: vi.fn(),
}))
vi.mock('@/db', () => ({
  getDb: () => ({ execute: async () => ({ rows: row.id ? [row] : [] }) }),
}))
vi.mock('ai', () => ({
  generateText: vi.fn(async () => ({ text: 'Dallas, TX' })),
}))
vi.mock('openai', () => ({
  default: class {
    embeddings = { create: embed }
  },
}))

const inquiry = {
  id: crypto.randomUUID(),
  city: 'Dallas',
  state: 'TX',
  area: 'DFW',
}
function request(body: unknown) {
  return POST(
    new NextRequest('https://example.org/api/billboard-pricing', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  )
}

async function lookup(target = inquiry) {
  const response = await request({ inquiry: target })
  expect(response.status).toBe(200)
  return response.json()
}

it('rejects transcript-only and incomplete requests before calling OpenAI', async () => {
  vi.clearAllMocks()
  for (const body of [
    { transcript: '###' },
    { transcript: 'I need a billboard in Dallas, TX.' },
    { inquiry: { ...inquiry, state: '', area: ' ' } },
    null,
  ]) {
    expect((await request(body)).status).toBe(400)
  }
  expect(generateText).not.toHaveBeenCalled()
  expect(embed).not.toHaveBeenCalled()
})

it('embeds the form location directly, preferring city and state over area', async () => {
  vi.clearAllMocks()
  const result = await lookup({ ...inquiry, city: ' Austin ', state: ' tx ' })
  expect(result.extractedLocation).toBe('Austin, TX')
  const area = { ...inquiry, city: '', state: '' }
  const { pricing, receipt } = await lookup(area)
  expect(pricing).toMatchObject({ target: 'DFW', matchPrecision: 'broader' })
  expect(await verifyMarketReceipt(session, area, receipt)).toEqual(pricing)
  expect(embed.mock.calls).toMatchObject([
    [{ input: 'Austin, TX', dimensions: 512 }],
    [{ input: 'DFW', dimensions: 512 }],
  ])
  expect(generateText).not.toHaveBeenCalled()
})

it('binds displayed tiers to this inquiry and session, independent of later catalog edits', async () => {
  const { pricing, receipt } = await lookup()
  expect(pricing).toMatchObject({
    locationId: 18,
    target: 'Dallas, TX',
    matchPrecision: 'city_state',
    market: 'DFW',
    source: 'general',
    ranges: [
      {
        label: 'Small Market',
        text: '$0 - $100.50',
        low: '0',
        high: '100.50',
        currency: 'USD',
      },
      { label: 'Medium Market', text: '$100 - $200' },
      { label: 'Large Market', high: '1000' },
    ],
  })
  row.general_range = '$1 - $2, $1 - $2, $3 - $4, $5 - $6, $7 - $8'
  const repeated = await lookup()
  expect(repeated.pricing.ranges).toMatchObject([
    { label: 'Small Market', text: '$1 - $2' },
    { label: 'Medium Market', text: '$3 - $4' },
    { label: 'Large Market', text: '$5 - $6' },
  ])
  expect(await verifyMarketReceipt(session, inquiry, repeated.receipt)).toEqual(
    repeated.pricing,
  )
  row.general_range = 'ask for rates'
  expect((await lookup()).pricing).toMatchObject({
    source: 'default',
    ranges: [{ text: '$750 - $6,000' }],
  })
  row.market_range = '$10 - $20'
  expect((await lookup()).pricing).toMatchObject({
    source: 'market',
    ranges: [{ text: '$10 - $20' }],
  })
  row.four_week_range = '$30 - $40'
  expect((await lookup()).pricing).toMatchObject({
    source: 'four_week',
    ranges: [{ text: '$30 - $40', period: 'four_week' }],
  })
  expect(await verifyMarketReceipt(session, inquiry, receipt)).toEqual(pricing)
  expect(await verifyMarketReceipt(session, inquiry, receipt + 'x')).toBeNull()
  expect(
    await verifyMarketReceipt(session, { ...inquiry, area: 'Austin' }, receipt),
  ).toBeNull()
  expect(
    await verifyMarketReceipt(
      session,
      { ...inquiry, id: crypto.randomUUID() },
      receipt,
    ),
  ).toBeNull()
  session.sessionStartedAt++
  expect(await verifyMarketReceipt(session, inquiry, receipt)).toBeNull()
  row.city = 'Fort Worth'
  expect((await lookup()).pricing.matchPrecision).toBe('broader')
  row.id = 0
  const missing = await lookup()
  expect(
    await verifyMarketReceipt(session, inquiry, missing.receipt),
  ).toMatchObject({
    matchPrecision: 'none',
    locationId: null,
    source: 'unavailable',
    ranges: [],
  })
})
