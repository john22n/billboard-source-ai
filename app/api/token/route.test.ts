import { afterEach, expect, it, vi } from 'vitest'
import { GET } from './route'

vi.mock('@/lib/auth', () => ({ getSession: async () => ({ userId: 'rep' }) }))
vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ allowed: true }),
}))
vi.mock('@/lib/dal', () => ({ createPendingLog: async () => ({ id: 1 }) }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.each(['?speaker=caller', '?speaker=agent', ''])(
  'sets the initial audio filter for /api/token%s',
  async (query) => {
    vi.stubEnv('OPENAI_API_KEY', 'test')
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ value: 'ephemeral' }))
    vi.stubGlobal('fetch', request)
    const issueToken: (request: Request) => Promise<Response> = GET
    const response = await issueToken(
      new Request(`https://app.example/api/token${query}`),
    )
    expect(response.status).toBe(200)
    const { session } = JSON.parse(String(request.mock.calls[0][1]?.body))
    expect(session.audio.input.noise_reduction).toEqual(
      query === '?speaker=caller' ? null : { type: 'near_field' },
    )
    expect(session.audio.input.transcription.delay).toBe('low')
  },
)
