import { z } from 'zod'
import { LeadSentiment } from '@/types/sales-call'
import {
  inquiryStatuses,
  type LeadIntake,
  type MarketInquiry,
} from './lead-intake'
import { verifyMarketReceipt } from './market-receipt'
import { money, spokenBudget } from './lead-money'

const location = z.string().trim().max(256)
const area = z.string().trim().max(2000)
const field = z
  .string()
  .trim()
  .max(500)
  .nullish()
  .transform((text) => text || undefined)
const campaign = {
  startMonth: field,
  boardType: field,
  campaignLength: z.union([field, z.array(z.string().trim().max(50)).max(15)]),
}
const inquiry = z
  .object({
    id: z.string().uuid(),
    primary: z.boolean(),
    city: location,
    state: location,
    area,
    requestedAt: z.string().datetime({ offset: true }),
    status: z.enum(inquiryStatuses),
    ...campaign,
    receipt: z.string().min(1).max(16384).optional(),
  })
  .strict()
  .refine((row) => row.city || row.state || row.area)

// Allowlist analytic fields. Never spread the submission, which includes contacts and transcripts.
const submission = z.object({
  targetCity: location.nullish().transform((value) => value ?? ''),
  state: location.nullish().transform((value) => value ?? ''),
  targetArea: area.nullish().transform((value) => value ?? ''),
  marketInquiries: z.array(inquiry).max(50).default([]),
  businessName: field,
  typeName: field,
  yearsInBusiness: field,
  leadType: field.pipe(z.nativeEnum(LeadSentiment).optional()),
  billboardsBeforeYN: field,
  hasMediaExperience: z.union([z.boolean(), field]),
  billboardPurpose: field,
  targetAudience: field,
  ...campaign,
  boardQuantity: field,
  decisionMaker: field,
  sendOver: z.array(z.string().trim().max(100)).max(20).nullish(),
  budget: field,
  ballpark: field,
  transcript: z.string().nullish(),
})

function originalIntake(data: z.infer<typeof submission>): LeadIntake {
  const budget = money(data.budget) ?? spokenBudget(data.transcript)
  const duration = Array.isArray(data.campaignLength)
    ? data.campaignLength.join(', ')
    : data.campaignLength
  return {
    version: 1,
    advertiserCategory: data.businessName,
    advertiserType: data.typeName,
    yearsInBusiness: data.yearsInBusiness,
    leadIntent: data.leadType,
    billboardExperience: data.billboardsBeforeYN,
    otherAdvertising: data.hasMediaExperience?.toString(),
    campaignGoal: data.billboardPurpose,
    audience: data.targetAudience,
    startMonth: data.startMonth,
    duration: duration || undefined,
    boardType: data.boardType,
    boardQuantity: data.boardQuantity,
    decisionMaker: data.decisionMaker,
    promisedDeliverables: data.sendOver ?? undefined,
    budget,
    budgetSource: data.budget
      ? 'submitted'
      : budget
        ? 'conversation'
        : undefined,
    rateEstimate: money(data.ballpark),
  }
}

type Session = Parameters<typeof verifyMarketReceipt>[0]

async function verifiedInquiry(
  { receipt, ...item }: z.infer<typeof inquiry>,
  session: Session,
): Promise<MarketInquiry | null> {
  if (!receipt) return item.status === 'available' ? null : item
  const pricing = await verifyMarketReceipt(session, item, receipt)
  if (!pricing) return null
  const status = pricing.source === 'unavailable' ? 'no_match' : 'available'
  return item.status === status ? { ...item, pricing } : null
}

function submittedTarget(data: z.infer<typeof submission>) {
  const { targetCity: city, state, targetArea: area } = data
  const primary = data.marketInquiries.filter((item) => item.primary)
  if (!primary.length)
    return { city, state, area, missing: Boolean(city || state || area) }
  if (
    primary.length > 1 ||
    primary[0].city !== city ||
    primary[0].state !== state ||
    primary[0].area !== area
  )
    return null
  return { city, state, area, missing: false }
}

export async function submittedIntake(input: unknown, session: Session) {
  const parsed = submission.safeParse(input)
  if (!parsed.success) return null
  const data = parsed.data
  const target = submittedTarget(data)
  if (!target) return null
  const { city, state, area, missing } = target
  const inquiries: MarketInquiry[] = []
  const seen = new Set<string>()
  for (const item of data.marketInquiries) {
    if (seen.has(item.id)) return null
    seen.add(item.id)
    const verified = await verifiedInquiry(item, session)
    if (!verified) return null
    inquiries.push(verified)
  }
  // A legacy client can name a target without having a signed lookup.
  if (missing) {
    inquiries.unshift({
      id: crypto.randomUUID(),
      city,
      state,
      area,
      primary: true,
      startMonth: data.startMonth,
      campaignLength: data.campaignLength,
      boardType: data.boardType,
      requestedAt: new Date().toISOString(),
      status: 'unpriced',
    })
  }
  return { intake: originalIntake(data), inquiries }
}
