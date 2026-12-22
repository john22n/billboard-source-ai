import { openai } from '@ai-sdk/openai'
import { Output, streamText } from 'ai'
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
5. ${sellerBrands.join(', ')} identifies the seller. Use only the caller's organization for entityName and the caller's job title for position. Return null if unknown.

NOTES FIELD GUIDANCE:
Capture key conversation details useful for the sales rep:
- Specific concerns or objections raised
- Budget hints or constraints
- Timeline urgency or flexibility
- Special requests or requirements
- Follow-up items discussed

Keep notes concise but informative. Focus on actionable insights.`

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

    if (typeof transcript !== 'string' || transcript.trim().length === 0) {
      return new Response(JSON.stringify({ error: 'No transcript provided' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (transcript.length > 100_000) {
      return Response.json({ error: 'Input too large' }, { status: 400 })
    }

    const speech = sanitizeCallTranscript(transcript)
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

    const lead = await result.output
    for (const field of ['entityName', 'position'] as const) {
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
    return Response.json(lead)
  } catch (error) {
    console.error(
      'Billboard field extraction failed',
      providerErrorDetails(error),
    )
    return Response.json({ error: 'Field extraction failed' }, { status: 500 })
  }
}
