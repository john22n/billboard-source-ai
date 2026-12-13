import { z } from 'zod'
import type { MoneyRange } from './lead-money'

export const marketTarget = z.object({
  id: z.string().uuid(),
  city: z.string().trim().max(256),
  state: z.string().trim().max(256),
  area: z.string().trim().max(2000),
})
export type MarketTarget = z.infer<typeof marketTarget>

export function pricingLocation({ city, state, area }: MarketTarget) {
  return city && state ? `${city}, ${state}` : area
}

type PriceRange = MoneyRange & { label: string }

export type MarketPricing = {
  locationId: number | null
  city: string
  state: string
  market: string | null
  target: string
  matchPrecision: 'city_state' | 'broader' | 'none'
  lookedUpAt: string
  source: 'four_week' | 'market' | 'general' | 'default' | 'unavailable'
  ranges: PriceRange[]
}

type CatalogPrice = {
  id: number
  city: string
  state: string
  market: string | null
  four_week_range: string | null
  market_range: string | null
  general_range: string | null
}

const dollars =
  /\$(\d+(?:,\d{3})*(?:\.\d+)?)\s*[-–—]\s*\$(\d+(?:,\d{3})*(?:\.\d+)?)/g

function priceRange(label: string, text: string): PriceRange {
  const [match, extra] = text.matchAll(dollars)
  if (!match || extra) return { label, text }
  return {
    label,
    text,
    low: match[1].replaceAll(',', ''),
    high: match[2].replaceAll(',', ''),
    currency: 'USD',
  }
}

function matchPrecision(
  target: string,
  row?: CatalogPrice,
): MarketPricing['matchPrecision'] {
  if (!row) return 'none'
  const [city, state] = target
    .toLowerCase()
    .split(',')
    .map((value) => value.trim())
  return city === row.city.trim().toLowerCase() &&
    state === row.state.trim().toLowerCase()
    ? 'city_state'
    : 'broader'
}

// Select one card from the matched row, never from a neighboring result or details text.
export function marketPricing(
  target: string,
  row?: CatalogPrice,
): MarketPricing {
  const match = {
    target,
    matchPrecision: matchPrecision(target, row),
    lookedUpAt: new Date().toISOString(),
    locationId: row?.id ?? null,
    city: row?.city ?? '',
    state: row?.state ?? '',
    market: row?.market ?? null,
  }
  const fourWeek = row?.four_week_range?.match(dollars)?.[0]
  if (fourWeek)
    return {
      ...match,
      source: 'four_week',
      ranges: [
        { ...priceRange('4-Week Range', fourWeek), period: 'four_week' },
      ],
    }
  const market = row?.market_range?.trim()
  if (market)
    return {
      ...match,
      source: 'market',
      ranges: [priceRange('Market Range', market)],
    }
  if (!row?.general_range)
    return { ...match, source: 'unavailable', ranges: [] }
  const tiers = [...new Set(row.general_range.match(dollars))].slice(0, 3)
  if (!tiers.length)
    return {
      ...match,
      source: 'default',
      ranges: [priceRange('General Range', '$750 - $6,000')],
    }
  const labels =
    tiers.length === 1
      ? ['Price Range']
      : tiers.length === 2
        ? ['Small Market', 'Large Market']
        : ['Small Market', 'Medium Market', 'Large Market']
  return {
    ...match,
    source: 'general',
    ranges: tiers.map((text, index) => priceRange(labels[index], text)),
  }
}
