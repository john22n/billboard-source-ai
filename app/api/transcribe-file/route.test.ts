import { NextRequest } from 'next/server'
import { afterEach, expect, it, vi } from 'vitest'
import { generateText } from 'ai'
import { createPendingLog, logOpenAIDurationUsage } from '@/lib/dal'
import { POST } from './route'

vi.mock('@/lib/auth', () => ({ getSession: async () => ({ userId: 'rep' }) }))
vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ allowed: true }),
}))
vi.mock('@/lib/config', () => ({
  serverConfig: { openai: { requireApiKey: () => 'test' } },
  isMissingConfig: () => false,
}))
vi.mock('@/lib/dal', () => ({
  createPendingLog: vi.fn(),
  logOpenAIDurationUsage: vi.fn(),
  logOpenAITokenUsage: vi.fn(),
}))
vi.mock('ai', async (load) => ({
  ...(await load<typeof import('ai')>()),
  generateText: vi.fn(async () => ({ output: { summary: 'Mazda' } })),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('keeps unpriced audio usage pending when only token counts arrive', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      text: 'I work at Mazda.',
      usage: { type: 'tokens', total_tokens: 44 },
    }),
  )
  const body = new FormData()
  body.append('file', new File(['audio'], 'call.wav', { type: 'audio/wav' }))
  const response = await POST(
    new NextRequest('https://app.example/api/transcribe-file', {
      method: 'POST',
      body,
    }),
  )
  expect(await response.json()).toMatchObject({
    text: 'I work at Mazda.',
    analysis: { summary: 'Mazda' },
  })
  expect(createPendingLog).toHaveBeenCalledWith(
    'rep',
    'transcribe-file:audio',
    'gpt-transcribe',
  )
  expect(logOpenAIDurationUsage).not.toHaveBeenCalled()
})

it('uploads native keyword arrays and analyzes only spoken text without Whisper segments', async () => {
  const raw =
    'I work at Mazda. Sure! What do you need help with regarding billboard advertising sales?'
  let sent: FormData | undefined
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init: RequestInit) => {
    sent = await new Request(url, init).formData()
    return Response.json({
      text: raw,
      usage: { type: 'duration', seconds: 31 },
    })
  })
  const body = new FormData()
  body.append('file', new File(['audio'], 'call.wav', { type: 'audio/wav' }))
  const response = await POST(
    new NextRequest('https://app.example/api/transcribe-file', {
      method: 'POST',
      body,
    }),
  )
  expect(await response.json()).toMatchObject({
    text: 'I work at Mazda.',
    segments: [],
    analysis: { summary: 'Mazda' },
    sourceVersion: { records: [{ rawText: raw }] },
  })
  expect(sent?.getAll('languages[]')).toEqual(['en'])
  expect(sent?.getAll('keywords[]')).toContain('trivision')
  expect(sent?.has('prompt')).toBe(false)
  expect(generateText).toHaveBeenCalledWith(
    expect.objectContaining({
      prompt: 'I work at Mazda.',
      model: expect.objectContaining({ modelId: 'gpt-6-luna' }),
      providerOptions: { openai: { reasoningEffort: 'none' } },
    }),
  )
  expect(logOpenAIDurationUsage).toHaveBeenCalledWith(
    expect.objectContaining({ durationSeconds: 31, model: 'gpt-transcribe' }),
  )
  expect(createPendingLog).not.toHaveBeenCalled()
})
