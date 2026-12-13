import { createEvidenceAnalysis } from '@/lib/lead-evidence-analysis'
import {
  analysisFailure,
  evidenceAccount,
  json,
  type LeadContext,
  leadIdSchema,
  readJson,
  requireReviewerId,
} from '../../evidence-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function handle(request: Request, context: LeadContext, write: boolean) {
  try {
    const reviewerId = await requireReviewerId()
    const leadId = leadIdSchema.parse((await context.params).id)
    const analysis = createEvidenceAnalysis({
      ...(await evidenceAccount('analysis')),
      leadId,
      reviewerId,
    })
    if (!write) return json(await analysis.read())
    return json(await analysis.write(await readJson(request, 400_000)), 201)
  } catch (error) {
    return analysisFailure(error, 'analysis')
  }
}

export async function GET(request: Request, context: LeadContext) {
  return handle(request, context, false)
}

export async function POST(request: Request, context: LeadContext) {
  return handle(request, context, true)
}
