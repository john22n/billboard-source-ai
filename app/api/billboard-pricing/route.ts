// app/api/billboard-pricing/route.ts
import { NextRequest, NextResponse } from 'next/server'
import { getDb } from '@/db'
import { sql } from 'drizzle-orm'
import { generateText } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { getSession } from '@/lib/auth'
import { logOpenAIEmbeddingUsage, logOpenAITokenUsage } from '@/lib/dal'
import OpenAI from 'openai'
import {
  configErrorResponseBody,
  isMissingConfig,
  serverConfig,
} from '@/lib/config'
import { rateLimit } from '@/lib/rate-limit'
import { aiModels } from '@/lib/ai-models'
import { z } from 'zod'
import { marketPricing, pricingLocation } from '@/lib/market-pricing'
import { signMarketReceipt } from '@/lib/market-receipt'

const inquirySchema = z
  .object({
    id: z.string().uuid(),
    city: z.string().trim().max(256),
    state: z.string().trim().max(256),
    area: z.string().trim().max(2000),
  })
  .optional()

export const dynamic = 'force-dynamic'

let openaiClient: OpenAI | null = null

function getOpenAIClient() {
  openaiClient ??= new OpenAI({
    apiKey: serverConfig.openai.requireApiKey(),
  })
  return openaiClient
}

function lookupInput(body: { inquiry?: unknown; transcript?: unknown }) {
  const parsed = inquirySchema.safeParse(body.inquiry)
  if (!parsed.success || (parsed.data && !pricingLocation(parsed.data))) {
    return NextResponse.json(
      { error: 'Invalid market inquiry' },
      { status: 400 },
    )
  }
  const inquiry = parsed.data
  // Never sign a result selected by a transcript unrelated to the submitted target.
  const transcript = inquiry
    ? `The customer is interested in billboard advertising in ${pricingLocation(inquiry)}.`
    : body.transcript
  if (typeof transcript !== 'string')
    return NextResponse.json({ error: 'Invalid transcript' }, { status: 400 })
  if (transcript.length > 100_000)
    return NextResponse.json({ error: 'Input too large' }, { status: 400 })
  if (!transcript.trim()) return NextResponse.json({ context: '' })
  return { inquiry, transcript }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession()
    if (!session?.userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const attempt = await rateLimit('billboard-pricing', session.userId, 30, 60)
    if (!attempt.allowed) {
      return NextResponse.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(attempt.retryAfterSeconds) },
        },
      )
    }

    const input = lookupInput(await req.json())
    if (input instanceof NextResponse) return input
    const { inquiry, transcript } = input

    console.log('🔍 Extracting location from transcript...')

    const openaiProvider = createOpenAI({
      apiKey: serverConfig.openai.requireApiKey(),
    })

    // Extract location information from transcript using AI
    const locationResult = await generateText({
      model: openaiProvider(aiModels.text),
      prompt: `Extract the geographic location from this conversation transcript.

IMPORTANT formatting rules:
- For US states, use the TWO-LETTER abbreviation (TX, CA, NY, FL, etc.)
- Use the full city name as commonly written
- Format: "City, STATE" (e.g., "Dallas, TX" not "Dallas, Texas")
- If multiple locations mentioned, return the PRIMARY one being discussed

Examples:
- "Dallas, TX"
- "Los Angeles, CA"
- "Miami, FL"

Return ONLY the location in "City, ST" format. Nothing else.

Transcript: ${transcript}`,
    })
    await logOpenAITokenUsage({
      userId: session.userId,
      model: aiModels.text,
      usage: locationResult.usage,
      sessionId: 'billboard-pricing:location',
    })
    const extractedLocation = locationResult.text.trim()
    if (
      !extractedLocation ||
      (inquiry && !/^[^,]+,\s*[A-Za-z]{2}$/.test(extractedLocation))
    ) {
      return NextResponse.json({ context: '' })
    }
    const [city, state] = extractedLocation.split(',').map((s) => s.trim())

    // ⭐ Generate 512-dimension embedding using OpenAI SDK directly
    const embeddingResponse = await getOpenAIClient().embeddings.create({
      model: aiModels.embedding,
      input: extractedLocation,
      dimensions: 512,
    })
    await logOpenAIEmbeddingUsage({
      userId: session.userId,
      model: embeddingResponse.model,
      promptTokens: embeddingResponse.usage.prompt_tokens,
      sessionId: 'billboard-pricing:embedding',
    })
    const embedding = embeddingResponse.data[0].embedding
    // ✅ STRICT HYBRID SEARCH: Require both city AND state to match
    const db = await getDb()
    const results = await db.execute(sql`
      SELECT
        id,
        city,
        state,
        county,
        avg_daily_views,
        four_week_range,
        market,
        market_range,
        general_range,
        details,
        avg_bull_price_per_month,
        avg_stat_bull_views_per_week,
        avg_poster_price_per_month,
        avg_poster_views_per_week,
        avg_digital_price_per_month,
        avg_digital_views_per_week,
        1 - (embedding <=> ${JSON.stringify(embedding)}::vector) as similarity
      FROM billboard_locations
      WHERE embedding IS NOT NULL
        ${city && state ? sql`AND LOWER(city) = LOWER(${city}) AND LOWER(state) = LOWER(${state})` : sql``}
      ORDER BY 
        embedding <=> ${JSON.stringify(embedding)}::vector ASC
      LIMIT 5
    `)

    const rows = results.rows as unknown as BillboardRow[]
    const topResult = rows[0]
    const pricing = marketPricing(extractedLocation, topResult)
    const receipt = inquiry
      ? await signMarketReceipt(session, inquiry, pricing)
      : undefined

    return NextResponse.json({
      context: formatResults(rows),
      topResult,
      extractedLocation,
      pricing,
      receipt,
    })
  } catch (error) {
    if (isMissingConfig(error)) {
      return NextResponse.json(configErrorResponseBody(error), { status: 500 })
    }
    console.error('❌ Billboard pricing request failed')
    return NextResponse.json(
      { error: 'Failed to fetch billboard pricing' },
      { status: 500 },
    )
  }
}

interface BillboardRow {
  id: number
  city: string
  state: string
  county: string | null
  avg_daily_views: string | null
  four_week_range: string | null
  market: string | null
  market_range: string | null
  general_range: string | null
  details: string | null
  avg_bull_price_per_month: number
  avg_stat_bull_views_per_week: number
  avg_poster_price_per_month: number
  avg_poster_views_per_week: number
  avg_digital_price_per_month: number
  avg_digital_views_per_week: number
  similarity: number
}

function formatResults(rows: BillboardRow[]) {
  return rows
    .map((row: BillboardRow) => {
      const parts: string[] = []

      parts.push(`Location: ${row.city}, ${row.state}`)
      if (row.county) parts.push(`County: ${row.county}`)

      if (row.market) {
        parts.push(`Market: ${row.market}`)
      }

      if (row.avg_daily_views) {
        parts.push(`Average Daily Views: ${row.avg_daily_views}`)
      }

      if (row.four_week_range) {
        parts.push(`4-Week Price Range: ${row.four_week_range}`)
      }

      if (row.market_range) {
        parts.push(`Market Range: ${row.market_range}`)
      }

      if (row.general_range) {
        parts.push(`General Pricing: ${row.general_range}`)
      }

      if (row.avg_bull_price_per_month > 0) {
        parts.push(`Static Bulletin: $${row.avg_bull_price_per_month}/month`)
        if (row.avg_stat_bull_views_per_week > 0) {
          parts.push(
            `  Weekly Views: ${row.avg_stat_bull_views_per_week.toLocaleString()}`,
          )
        }
      }

      if (row.avg_poster_price_per_month > 0) {
        parts.push(`Poster: $${row.avg_poster_price_per_month}/month`)
        if (row.avg_poster_views_per_week > 0) {
          parts.push(
            `  Weekly Views: ${row.avg_poster_views_per_week.toLocaleString()}`,
          )
        }
      }

      if (row.avg_digital_price_per_month > 0) {
        parts.push(`Digital: $${row.avg_digital_price_per_month}/month`)
        if (row.avg_digital_views_per_week > 0) {
          parts.push(
            `  Weekly Views: ${row.avg_digital_views_per_week.toLocaleString()}`,
          )
        }
      }

      if (row.details && row.details.trim() !== '') {
        parts.push(`\nDetails:\n${row.details}`)
      }

      parts.push(`Similarity: ${(row.similarity * 100).toFixed(1)}%`)

      return parts.join('\n')
    })
    .join('\n\n' + '='.repeat(50) + '\n\n')
}
