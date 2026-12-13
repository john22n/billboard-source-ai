import type { LeadSentiment } from './sales-call'

// Existing wire values describe intent, not sentiment or advertiser type.
export type LeadIntent = LeadSentiment

/** Call-intake values, including unreviewed extraction; not a CRM record. */
export interface CallIntakeLead {
  // Legacy wire name preserved for extraction and persisted form compatibility.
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
  budget?: string | null

  hasMediaExperience: boolean | null
  yearsInBusiness: string | null
  notes: string | null
}
