import { z } from 'zod'
import { evidenceTimestamp } from './evidence-timestamp'

// Operator-owned deployment configuration, never accepted from an HTTP body.
// References identify reviewed records; this validator cannot attest their contents.
const evidenceReference = z
  .string()
  .max(2000)
  .url()
  .refine((value) => {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  })
const approvalSchema = z
  .object({
    accountId: z.string().trim().min(1).max(200),
    approvedBy: z.string().trim().min(1).max(200),
    approvedAt: evidenceTimestamp,
    capacity: evidenceReference,
    retentionPolicy: evidenceReference,
    permittedReaders: evidenceReference,
    deletionHandling: evidenceReference,
    keyRecoveryRotation: evidenceReference,
  })
  .strict()

export function analysisApproval(accountId: string) {
  try {
    const approval = approvalSchema.parse(
      JSON.parse(process.env.LEAD_EVIDENCE_ANALYSIS_APPROVAL ?? 'null'),
    )
    if (
      approval.accountId !== accountId ||
      Date.parse(approval.approvedAt) > Date.now()
    )
      return null
    return approval
  } catch {
    return null
  }
}
