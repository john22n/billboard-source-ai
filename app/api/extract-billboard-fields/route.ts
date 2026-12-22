import { openai } from '@ai-sdk/openai'
import { Output, streamText } from 'ai'
import type { z } from 'zod'
import { providerErrorDetails } from '@/lib/provider-error'
import { getSession } from '@/lib/auth'
import { logOpenAITokenUsage } from '@/lib/dal'
import { rateLimit } from '@/lib/rate-limit'
import { aiModels, textProviderOptions } from '@/lib/ai-models'
import { billboardLeadSchema } from '@/lib/schemas'
import {
  sanitizeCallTranscript,
  sellerBrands,
} from '@/packages/call-transcription/server'

const SYSTEM_PROMPT = `You are extracting lead information from a billboard advertising sales call transcript.

CRITICAL RULE: Only extract what is EXPLICITLY stated or clearly implied in the transcript.
- If a field was NOT discussed → return null
- If a field WAS discussed → extract the value
- NEVER guess or infer information that wasn't mentioned
- NEVER fill in default values for undiscussed topics

EXTRACTION RULES:
1. Use exact enum values specified in the schema
2. For array fields (campaignLength, sendOver), include ALL options mentioned
3. Phone numbers: Only extract from CALLER, format as (XXX) XXX-XXXX
4. If caller explicitly says "no" to something (e.g., "no website"), use "No" - this is different from not mentioning it at all (null)
5. For entityName, use the name of the business, campaign, organization, or person being advertised. When an agency or helper calls on behalf of a client, use the client's name. For position, use the caller's own job title.
6. ${sellerBrands.join(', ')} identifies the seller. Exclude the seller from both fields. Return null for each unknown field.

NOTES FIELD GUIDANCE:
Capture key conversation details useful for the sales rep:
- Specific concerns or objections raised
- Budget hints or constraints
- Timeline urgency or flexibility
- Special requests or requirements
- Follow-up items discussed

Keep notes concise but informative. Focus on actionable insights.`

const identityFields = ['entityName', 'position'] as const

function leadStream(
  finalLead: () => PromiseLike<z.infer<typeof billboardLeadSchema>>,
) {
  const sent = new Set<string>()
  const encoder = new TextEncoder()

  function serialize(entries: [string, unknown][]) {
    let chunk = ''
    for (const [key, value] of entries) {
      if (sent.has(key)) continue
      chunk += `${sent.size ? ',' : '{'}${JSON.stringify(key)}:${JSON.stringify(value)}`
      sent.add(key)
    }
    return chunk
  }

  return new TransformStream<object, Uint8Array>({
    transform(partial, controller) {
      const complete = Object.entries(partial)
        .slice(0, -1)
        .filter(
          ([key]) =>
            Object.hasOwn(billboardLeadSchema.shape, key) &&
            !identityFields.some((field) => field === key),
        )
      const chunk = serialize(complete)
      if (chunk) controller.enqueue(encoder.encode(chunk))
    },
    async flush(controller) {
      const lead = await finalLead()
      for (const field of identityFields) {
        const value = lead[field]
          ?.toLowerCase()
          .replace(/[^a-z0-9]+/g, ' ')
          .trim()
        if (
          sellerBrands.some((brand) =>
            ` ${value} `.includes(` ${brand.toLowerCase()} `),
          )
        )
          lead[field] = null
      }
      controller.enqueue(encoder.encode(serialize(Object.entries(lead)) + '}'))
    },
  })
}

export async function POST(req: Request) {
  try {
    const session = await getSession()
    if (!session?.userId) {
      return new Response(
        JSON.stringify({ error: 'Unauthorized - Please log in' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      )
    }
    const attempt = await rateLimit('extract-fields', session.userId, 30, 60)
    if (!attempt.allowed) {
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(attempt.retryAfterSeconds) },
        },
      )
    }

    const { transcript } = await req.json()

    if (typeof transcript === 'string' && transcript.length > 100_000) {
      return Response.json({ error: 'Input too large' }, { status: 400 })
    }

    const speech =
      typeof transcript === 'string' ? sanitizeCallTranscript(transcript) : ''
    if (!speech)
      return Response.json({ error: 'No transcript provided' }, { status: 400 })

    const prompt = `Extract lead information from this sales call transcript:

${speech}

Extract all fields according to the schema. Be thorough but accurate.`

    const result = streamText({
      model: openai(aiModels.text),
      output: Output.object({ schema: billboardLeadSchema }),
      system: SYSTEM_PROMPT,
      prompt,
      providerOptions: textProviderOptions,
      onError: ({ error }) => {
        console.error(
          'Billboard extraction stream failed',
          providerErrorDetails(error),
        )
      },
      onEnd: async ({ usage }) => {
        try {
          await logOpenAITokenUsage({
            userId: session.userId,
            model: aiModels.text,
            usage,
            sessionId: 'extract-billboard-fields',
          })
        } catch (error) {
          console.error(
            'Failed to log extraction cost',
            providerErrorDetails(error),
          )
        }
      },
    })

    return new Response(
      result.partialOutputStream.pipeThrough(leadStream(() => result.output)),
      {
        headers: { 'Content-Type': 'application/json' },
      },
    )
  } catch (error) {
    console.error(
      'Billboard field extraction failed',
      providerErrorDetails(error),
    )
    return Response.json({ error: 'Field extraction failed' }, { status: 500 })
  }
}
