import type { MarketPricing, MarketTarget } from './market-pricing'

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

export type MarketInquiry = MarketTarget & {
  primary: boolean
  requestedAt: string
  status: 'unpriced' | 'pending' | 'no_match' | 'failed' | 'available'
  pricing?: MarketPricing
}
