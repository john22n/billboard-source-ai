import type { LeadIntent } from '@/types/lead-intake'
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
  advertiserCategory?: string
  advertiserType?: string
  yearsInBusiness?: string
  leadIntent?: LeadIntent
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
  budgetSource?: 'submitted' | 'conversation'
  budget?: MoneyRange & { scope?: string }
  rateEstimate?: MoneyRange & { scope?: string }
}

export const inquiryStatuses = [
  'unpriced',
  'pending',
  'no_match',
  'failed',
  'available',
] as const
export type InquiryStatus = (typeof inquiryStatuses)[number]

export type MarketInquiry = MarketTarget & {
  primary: boolean
  requestedAt: string
  status: InquiryStatus
  startMonth?: string
  campaignLength?: string | string[]
  boardType?: string
  pricing?: MarketPricing
}
