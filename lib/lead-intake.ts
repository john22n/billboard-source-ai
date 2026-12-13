type MoneyRange = {
  text: string
  low?: string
  high?: string
  currency?: string
  period?: string
}

export type LeadIntake = {
  version: 1
  industry?: string
  advertiserType?: string
  yearsInBusiness?: string
  leadType?: string
  billboardExperience?: string
  otherAdvertising?: string
  campaignGoal?: string
  audience?: string
  startMonth?: string
  duration?: string
  boardType?: string
  boardQuantity?: string
  decisionMaker?: string
  promisedDeliverables?: string[]
  budget?: MoneyRange & { scope?: string }
  rateEstimate?: MoneyRange & { scope?: string }
}

export type MarketPricing = {
  locationId: number | null
  city: string
  state: string
  market: string | null
  target: string
  lookedUpAt: string
  source: 'four_week' | 'market' | 'general' | 'default' | 'unavailable'
  ranges: (MoneyRange & { label: string })[]
}

export type MarketInquiry = {
  id: string
  primary: boolean
  city: string
  state: string
  area: string
  requestedAt: string
  status: 'unpriced' | 'pending' | 'no_match' | 'failed' | 'available'
  pricing?: MarketPricing
}
