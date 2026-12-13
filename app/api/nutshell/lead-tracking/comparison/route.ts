import { createEvidenceComparison } from '@/lib/lead-evidence-comparison'
import {
  analysisFailure,
  evidenceAccount,
  json,
  readJson,
  requireReviewerId,
} from '../evidence-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** POST selects a read-only report; it stores no selection or customer evidence. */
export async function POST(request: Request) {
  try {
    const reviewerId = await requireReviewerId()
    const input = await readJson(request, 20_000)
    const report = await createEvidenceComparison(
      { ...(await evidenceAccount('analysis')), reviewerId },
      input,
    )
    return json(report)
  } catch (error) {
    return analysisFailure(error, 'comparison')
  }
}
