import { createAttachmentCapture } from '@/lib/lead-attachment-capture'
import {
  adminSession,
  evidenceAccount,
  json,
  type LeadContext,
  leadFailure,
  leadIdSchema,
} from '../../evidence-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(_request: Request, context: LeadContext) {
  if (!(await adminSession())) return json({ error: 'Forbidden' }, 403)
  const leadId = leadIdSchema.safeParse((await context.params).id)
  if (!leadId.success) return json({ error: 'Invalid lead ID' }, 400)
  try {
    const capture = createAttachmentCapture({
      ...(await evidenceAccount('metadata')),
      // This read never calls the provider and must not require live credentials.
      credentials: 'metadata-read-only',
      allowedLeadIds: [leadId.data],
    })
    return json(await capture.coverage(leadId.data))
  } catch (error) {
    return leadFailure(error, 'Lead coverage unavailable')
  }
}
