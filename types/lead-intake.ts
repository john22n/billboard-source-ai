import type { LeadSentiment } from './sales-call'

export type LeadIntent = LeadSentiment

export interface CallIntakeLead {
  leadType: LeadIntent | null

  typeName?: string | null
  businessName?: string | null
  entityName?: string | null

  name: string | null
  position?: string | null
  phone: string | null
  email: string | null
  website: string | null
  decisionMaker: 'alone' | 'partners' | 'boss' | 'committee' | null
  sendOver: ('Avails' | 'Panel Info' | 'Planning Rates' | undefined)[] | null

  billboardsBeforeYN?: string | null
  billboardsBeforeDetails?: string | null

  billboardPurpose: string | null
  accomplishDetails?: string | null
  targetAudience?: string | null

  targetCity?: string | null
  state?: string | null
  targetArea: string | null

  startMonth: string | null
  campaignLength: string[] | string | null
  boardType?: string | null

  hasMediaExperience: string | boolean | null
  yearsInBusiness: string | null
  notes: string | null
}
