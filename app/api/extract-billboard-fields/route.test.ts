import { afterEach, expect, it, vi } from 'vitest'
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
  ['Billboard Source', 'BILLBOARD SOURCE.', null, null],
  ['Billboard Source LLC', 'Sales Rep at BILLBOARD-SOURCE', null, null],
  ['Bill Board Source', 'Buyer at Bill-Board Source', null, null],
  ['Billboard Sources', 'Media buyer', 'Billboard Sources', 'Media buyer'],
  ['Denver Mazda', 'Media buyer', 'Denver Mazda', 'Media buyer'],
])(
  'distinguishes the advertised business from the seller and agency caller: %s',
  async (entityName, position, expectedAdvertiser, expectedPosition) => {
    const warnings = vi.fn()
    const instructions = vi.fn()
    const requestOptions = vi.fn()
    const resume = Promise.withResolvers<void>()
    vi.stubGlobal('AI_SDK_LOG_WARNINGS', warnings)
    vi.mocked(openai).mockReturnValue(
      new MockLanguageModelV4({
        doStream: async ({
          responseFormat,
          providerOptions,
          temperature,
          prompt,
        }) => {
          instructions(
            prompt.find((message) => message.role === 'system')?.content,
          )
          expect(JSON.stringify(prompt)).toContain(
            'I am a media buyer at Alpine Agency advertising Denver Mazda. Call me tomorrow.',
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
          const split = json.indexOf('"Austin"') + 4
          return {
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] })
                controller.enqueue({ type: 'text-start', id: '1' })
                controller.enqueue({
                  type: 'text-delta',
                  id: '1',
                  delta: json.slice(0, split),
                })
                await resume.promise
                controller.enqueue({
                  type: 'text-delta',
                  id: '1',
                  delta: json.slice(split),
                })
                controller.enqueue({ type: 'text-end', id: '1' })
                controller.enqueue({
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
                })
                controller.close()
              },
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
            'Sales Rep: Thanks for calling Billboard Source.\nCaller: ###\nCaller: I am a media buyer at Alpine Agency advertising Denver Mazda. Billboard Source. Billboard Source. Call me tomorrow. Looking in Austin for three to six months. We advertise on radio.',
        }),
      }),
    )
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader()
    const first = await reader.read()
    resume.resolve()
    expect(first.value).toContain('"leadType":null')
    expect(first.value).not.toMatch(
      /entityName|position|billboard[ -]source|targetCity/i,
    )
    let json = first.value ?? ''
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      json += chunk.value
    }
    expect(billboardLeadSchema.parse(JSON.parse(json))).toMatchObject({
      entityName: expectedAdvertiser,
      position: expectedPosition,
      targetCity: 'Austin',
      campaignLength: ['3 Mo', '6 Mo'],
      hasMediaExperience: 'Radio',
    })
    expect(instructions).toHaveBeenCalledWith(
      expect.stringMatching(/entityName[^.]*being advertised/i),
    )
    expect(instructions).toHaveBeenCalledWith(
      expect.stringMatching(/agency|on behalf of/i),
    )
    expect(instructions).toHaveBeenCalledWith(
      expect.stringMatching(
        /Billboard Source identifies the seller\. Exclude the seller from both fields/i,
      ),
    )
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
