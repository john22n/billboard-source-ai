import { z } from 'zod'
import { upsertNutshellLead } from '@/lib/dal'
import { nutshellRequest } from '@/lib/nutshell'

const timestamp = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)))
const leadSnapshot = z.object({
  id: z.coerce.number().int().positive(),
  stub: z.literal(false).optional(),
  status: z.union([
    z.literal(0),
    z.literal(1),
    z.literal(10),
    z.literal(11),
    z.literal(12),
  ]),
  description: z.string().nullish(),
  milestone: z.object({ name: z.string() }).nullish(),
  value: z
    .object({
      amount: z
        .union([z.number().finite(), z.string().regex(/^-?\d+(\.\d+)?$/)])
        .nullish(),
      currency: z.string().length(3).nullish(),
    })
    .nullish(),
  assignee: z.object({ emails: z.array(z.string()).optional() }).nullish(),
  createdTime: timestamp.nullish(),
  closedTime: timestamp.nullish(),
})

// A failed detail request must never fall back to a stub and erase an outcome.
export async function syncNutshellLead(leadId: number, credentials: string) {
  const response = await nutshellRequest('getLead', { leadId }, credentials)
  if (response.error) throw new Error('Nutshell lead unavailable')
  const lead = leadSnapshot.parse(response.result)
  if (lead.id !== leadId) throw new Error('Nutshell lead ID mismatch')
  await upsertNutshellLead({
    nutshellLeadId: lead.id,
    description: lead.description ?? null,
    status: lead.status,
    stageName: lead.milestone?.name ?? null,
    value: lead.value?.amount != null ? String(lead.value.amount) : null,
    currency: lead.value?.currency ?? null,
    assigneeEmail: lead.assignee?.emails?.[0] ?? null,
    nutshellCreatedAt: lead.createdTime ? new Date(lead.createdTime) : null,
    closedAt: lead.closedTime ? new Date(lead.closedTime) : null,
  })
}
