import { NextRequest, NextResponse } from 'next/server'
import { getDb } from '@/db'
import { sql } from 'drizzle-orm'
import { getSession } from '@/lib/auth'
import { logOpenAIEmbeddingUsage } from '@/lib/dal'
import OpenAI from 'openai'
import {
  configErrorResponseBody,
  isMissingConfig,
  serverConfig,
} from '@/lib/config'
import { rateLimit } from '@/lib/rate-limit'
import { aiModels } from '@/lib/ai-models'
import {
  marketPricing,
  marketTarget,
  pricingLocation,
} from '@/lib/market-pricing'
import { signMarketReceipt } from '@/lib/market-receipt'

export const dynamic = 'force-dynamic'

let openaiClient: OpenAI | null = null

function getOpenAIClient() {
  openaiClient ??= new OpenAI({
    apiKey: serverConfig.openai.requireApiKey(),
  })
  return openaiClient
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

    const body = await req.json().catch(() => null)
    const { data: inquiry } = marketTarget.safeParse(body?.inquiry)
    const location =
      inquiry &&
      pricingLocation({ ...inquiry, state: inquiry.state.toUpperCase() })
    if (!inquiry || !location) {
      return NextResponse.json(
        { error: 'Invalid market inquiry' },
        { status: 400 },
      )
    }
    const { city, state, area } = inquiry

    const embeddingResponse = await getOpenAIClient().embeddings.create({
      model: aiModels.embedding,
      input: location,
      dimensions: 512,
    })
    await logOpenAIEmbeddingUsage({
      userId: session.userId,
      model: embeddingResponse.model,
      promptTokens: embeddingResponse.usage.prompt_tokens,
      sessionId: 'billboard-pricing:embedding',
    })
    const embedding = embeddingResponse.data[0].embedding
    const db = await getDb()
    const areaFilter =
      city && state
        ? sql``
        : sql`AND (
      LOWER(market) = LOWER(${area}) OR LOWER(city || ', ' || state) = LOWER(${area})
    )`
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
        ${city ? sql`AND LOWER(city) = LOWER(${city})` : sql``}
        ${state ? sql`AND LOWER(state) = LOWER(${state})` : sql``}
        ${areaFilter}
      ORDER BY
        embedding <=> ${JSON.stringify(embedding)}::vector ASC
      LIMIT 5
    `)

    const rows = results.rows as unknown as BillboardRow[]
    const topResult = rows[0]
    const pricing = marketPricing(location, topResult)
    const receipt = await signMarketReceipt(session, inquiry, pricing)

    return NextResponse.json({
      context: formatResults(rows),
      topResult,
      extractedLocation: location,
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
