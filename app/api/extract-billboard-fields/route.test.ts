import { afterEach, expect, it, vi } from 'vitest'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { openai } from '@ai-sdk/openai'
import { logOpenAITokenUsage } from '@/lib/dal'
import { billboardLeadSchema } from '@/lib/schemas'
import { POST } from './route'

vi.mock('@/lib/auth', () => ({ getSession: async () => ({ userId: 'rep' }) }))
vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ allowed: true }),
}))
vi.mock('@/lib/dal', () => ({ logOpenAITokenUsage: vi.fn() }))
vi.mock('@ai-sdk/openai', () => ({ openai: vi.fn() }))

afterEach(() => vi.unstubAllGlobals())

it.each([
  ['Billboard Source', 'BILLBOARD SOURCE.'],
  ['Billboard Source LLC', 'Sales Rep at BILLBOARD-SOURCE'],
])(
  'sends clean speech to the model and excludes seller %s from identity fields',
  async (entityName, position) => {
    const warnings = vi.fn()
    const requestOptions = vi.fn()
    vi.stubGlobal('AI_SDK_LOG_WARNINGS', warnings)
    vi.mocked(openai).mockReturnValue(
      new MockLanguageModelV4({
        doStream: async ({
          responseFormat,
          providerOptions,
          temperature,
          prompt,
        }) => {
          expect(JSON.stringify(prompt)).toContain(
            'I work at Mazda. Call me tomorrow.',
          )
          expect(JSON.stringify(prompt)).not.toContain('###')
          requestOptions(providerOptions?.openai, temperature)
          if (
            responseFormat?.type !== 'json' ||
            !responseFormat.schema?.properties
          )
            throw new Error('Expected lead schema')
          const fields = Object.fromEntries(
            Object.keys(responseFormat.schema.properties).map((key) => [
              key,
              null,
            ]),
          )
          const json = JSON.stringify({
            ...fields,
            entityName,
            position,
            targetCity: 'Austin',
            campaignLength: ['3 Mo', '6 Mo'],
            hasMediaExperience: 'Radio',
            confidence: { overall: 90, fieldsExtracted: 3, totalFields: 25 },
          })
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: '1' },
                { type: 'text-delta', id: '1', delta: json.slice(0, 20) },
                { type: 'text-delta', id: '1', delta: json.slice(20) },
                { type: 'text-end', id: '1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: {
                      total: 20,
                      noCache: 20,
                      cacheRead: 0,
                      cacheWrite: 0,
                    },
                    outputTokens: { total: 10, text: 10, reasoning: 0 },
                  },
                },
              ],
            }),
          }
        },
      }),
    )
    const response = await POST(
      new Request('https://app.example/api/extract-billboard-fields', {
        method: 'POST',
        body: JSON.stringify({
          transcript:
            'Sales Rep: Thanks for calling Billboard Source.\nCaller: ###\nCaller: I work at Mazda. Billboard Source. Billboard Source. Call me tomorrow. Looking in Austin for three to six months. We advertise on radio.',
        }),
      }),
    )
    expect(billboardLeadSchema.parse(await response.json())).toMatchObject({
      entityName: null,
      position: null,
      targetCity: 'Austin',
      campaignLength: ['3 Mo', '6 Mo'],
      hasMediaExperience: 'Radio',
    })
    expect(openai).toHaveBeenCalledWith('gpt-6-luna')
    expect(requestOptions).toHaveBeenCalledWith(
      { reasoningEffort: 'none' },
      undefined,
    )
    expect(logOpenAITokenUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-6-luna',
        usage: expect.objectContaining({ inputTokens: 20, outputTokens: 10 }),
      }),
    )
    expect(warnings.mock.calls.flatMap(([event]) => event.warnings)).toEqual([])
  },
)

it('keeps quarantined-only captures out of extraction', async () => {
  vi.mocked(openai).mockClear()
  const response = await POST(
    new Request('https://app.example/api/extract-billboard-fields', {
      method: 'POST',
      body: JSON.stringify({ transcript: 'Caller: ###' }),
    }),
  )
  expect(response.status).toBe(400)
  expect(openai).not.toHaveBeenCalled()
})
