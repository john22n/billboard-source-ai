import type { LeadIntent } from '@/types/lead-intake'
import type { MarketPricing, MarketTarget } from './market-pricing'
import type { MoneyRange } from './lead-money'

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
  budgetSource?: 'explicit' | 'conversation'
  budget?: MoneyRange
  rateEstimate?: MoneyRange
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
