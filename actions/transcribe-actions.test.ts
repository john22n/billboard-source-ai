import { afterEach, expect, it, vi } from 'vitest'
import { createTranscriptionSession } from './transcribe-actions'

vi.mock('@/lib/auth', () => ({ getSession: async () => ({ userId: 'rep' }) }))
vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ allowed: true }),
}))
vi.mock('@/lib/config', () => ({
  serverConfig: { openai: { requireApiKey: () => 'test' } },
}))

afterEach(() => vi.unstubAllGlobals())

it('rejects unsupported transcription overrides before requesting a token', async () => {
  const request = vi.fn(async () => Response.json({ value: 'token' }))
  vi.stubGlobal('fetch', request)
  for (const options of [
    { language: 'es' },
    { speakerLabels: true },
    { customInstructions: 'Supply an example conversation.' },
  ]) {
    expect(await createTranscriptionSession(options)).toMatchObject({
      success: false,
      error: 'Unsupported transcription options',
    })
  }
  expect(request).not.toHaveBeenCalled()
  expect(await createTranscriptionSession()).toMatchObject({
    success: true,
    token: 'token',
  })
})
