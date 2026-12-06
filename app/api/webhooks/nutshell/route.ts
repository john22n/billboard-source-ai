import { after } from 'next/server'
import { z } from 'zod'
import { and, inArray, isNotNull } from 'drizzle-orm'
import { serverConfig } from '@/lib/config'
import {
  leadTrackingInbox,
  nutshellWebhookInbox,
  nutshellLeads,
} from '@/db/schema'
import { leadIdPattern, secretsMatch } from '@/lib/lead-notifications/store'

export const runtime = 'nodejs'
export const maxDuration = 60

const envelope = z.object({
  events: z
    .array(
      z
        .object({
          payloadType: z.string(),
          action: z.string(),
        })
        .passthrough(),
    )
    .max(1000),
})
const leadCreated = z.object({
  id: z.string().regex(/^[1-9]\d{0,19}-events$/),
  createdTime: z.number().int().positive().max(253402300799).optional(),
  links: z.object({
    payloads: z.array(z.string().regex(leadIdPattern)).min(1).max(1000),
  }),
})

function reportValidationFailure(
  category: string,
  error?: z.ZodError,
  eventIndex?: number,
) {
  // Never serialize Zod messages, inputs, unknown keys, or the request itself.
  const fields = [
    'events',
    'payloadType',
    'action',
    'id',
    'createdTime',
    'links',
    'payloads',
  ]
  const issues = error?.issues.slice(0, 8).map((issue) => ({
    code: issue.code,
    path: [
      ...(eventIndex === undefined ? [] : ['events', eventIndex]),
      ...issue.path,
    ].map((part) =>
      typeof part === 'number' ||
      (typeof part === 'string' && fields.includes(part))
        ? part
        : '[field]',
    ),
  }))
  console.warn('Nutshell webhook validation failed', {
    category,
    ...(issues ? { issues } : {}),
  })
}

async function readEnvelope(request: Request) {
  // Bound streamed bodies too; Content-Length is not trustworthy or required.
  const reader = request.body?.getReader()
  if (!reader) {
    reportValidationFailure('empty_body')
    return Response.json({ error: 'Invalid payload' }, { status: 400 })
  }
  const chunks: Uint8Array[] = []
  let size = 0
  let parsed: z.infer<typeof envelope>
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > 1024 * 1024) {
        reportValidationFailure('body_limit')
        await reader.cancel()
        return Response.json({ error: 'Payload too large' }, { status: 413 })
      }
      chunks.push(chunk.value)
    }
    parsed = envelope.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch (error) {
    if (error instanceof z.ZodError)
      reportValidationFailure('envelope_schema', error)
    else
      reportValidationFailure(
        error instanceof SyntaxError ? 'invalid_json' : 'body_read',
      )
    return Response.json({ error: 'Invalid payload' }, { status: 400 })
  } finally {
    reader.releaseLock()
  }
  return parsed
}

type LeadReference = { eventId: string; leadId: string; eventAt: Date | null }

function leadReferences(parsed: z.infer<typeof envelope>, createdOnly = true) {
  const rows: LeadReference[] = []
  for (const [index, event] of parsed.events.entries()) {
    if (
      event.payloadType !== 'leads' ||
      (createdOnly && event.action !== 'create')
    )
      continue
    const result = leadCreated.safeParse(event)
    if (!result.success) {
      reportValidationFailure('lead_event_schema', result.error, index)
      return Response.json({ error: 'Invalid lead event' }, { status: 400 })
    }
    for (const leadId of result.data.links.payloads)
      rows.push({
        eventId: result.data.id,
        leadId,
        eventAt: result.data.createdTime
          ? new Date(result.data.createdTime * 1000)
          : null,
      })
    if (rows.length > 1000) {
      reportValidationFailure('reference_limit')
      return Response.json(
        { error: 'Too many lead references' },
        { status: 413 },
      )
    }
  }
  return rows
}

function scheduleWebhookWork(
  rows: LeadReference[],
  platformChanges: LeadReference[],
  emailLeadIds: number[],
) {
  if (platformChanges.length)
    after(async () => {
      try {
        const { processLeadTracking } = await import('@/lib/lead-tracking')
        await processLeadTracking()
      } catch {
        console.error('Lead tracking processing unavailable')
      }
    })
  if (emailLeadIds.length && serverConfig.emailCapture.enabled)
    after(async () => {
      try {
        const { processEmailCaptureBatch } =
          await import('@/lib/lead-email-capture')
        await processEmailCaptureBatch(emailLeadIds)
      } catch {
        console.error('Lead email capture unavailable')
      }
    })
  if (rows.length && serverConfig.leadNotifications.enabled)
    after(async () => {
      try {
        const { processLeadNotifications } =
          await import('@/lib/lead-notifications/processor')
        await processLeadNotifications({
          leadIds: rows.map(({ leadId }) => leadId),
        })
      } catch {
        // Intake remains durable; the protected scheduled retry recovers it.
        console.error('Lead notification processing unavailable')
      }
    })
}

async function acceptReferences(
  rows: LeadReference[],
  changes: LeadReference[],
  emailCandidates: LeadReference[],
) {
  try {
    const { getDb } = await import('@/db')
    const db = await getDb()
    const candidateIds = [
      ...new Set(
        [...changes, ...emailCandidates].map((row) =>
          Number(row.leadId.split('-')[0]),
        ),
      ),
    ]
    const platformIds = candidateIds.length
      ? await db
          .select({ id: nutshellLeads.nutshellLeadId })
          .from(nutshellLeads)
          .where(
            and(
              inArray(nutshellLeads.nutshellLeadId, candidateIds),
              isNotNull(nutshellLeads.platformCreatedAt),
            ),
          )
      : []
    const eligible = new Set(platformIds.map((row) => row.id))
    const platformChanges = changes.filter((row) =>
      eligible.has(Number(row.leadId.split('-')[0])),
    )
    const emailLeadIds = [
      ...new Set(
        emailCandidates
          .map((row) => Number(row.leadId.split('-')[0]))
          .filter((id) => eligible.has(id)),
      ),
    ]
    // Both inserts are replay-safe; acknowledge only after both are durable.
    // Do not trust embedded customer state, URLs, actors, or owners.
    const inserted = rows.length
      ? await db
          .insert(nutshellWebhookInbox)
          .values(rows.map(({ eventId, leadId }) => ({ eventId, leadId })))
          .onConflictDoNothing()
          .returning()
      : []
    const tracked = platformChanges.length
      ? await db
          .insert(leadTrackingInbox)
          .values(
            platformChanges.map((row) => ({
              key: `${row.eventId}:${row.leadId}`,
              leadId: Number(row.leadId.split('-')[0]),
              eventId: row.eventId,
              eventAt: row.eventAt,
            })),
          )
          .onConflictDoNothing()
          .returning()
      : []
    // Persist every eligible request, including overflow beyond the fast path.
    // Do not touch capture leases, checkpoints, or failure backoff here.
    if (emailLeadIds.length)
      await db
        .update(nutshellLeads)
        .set({ emailCaptureRequestId: crypto.randomUUID() })
        .where(
          and(
            inArray(nutshellLeads.nutshellLeadId, emailLeadIds),
            isNotNull(nutshellLeads.platformCreatedAt),
          ),
        )
    scheduleWebhookWork(rows, platformChanges, emailLeadIds.slice(0, 5))
    console.info('Nutshell webhook accepted', {
      notificationsAccepted: inserted.length,
      trackingAccepted: tracked.length,
      emailCaptureRequested: emailLeadIds.length,
      emailCaptureScheduled: Math.min(emailLeadIds.length, 5),
    })
    return Response.json(
      {
        accepted: inserted.length,
        ...(changes.length ? { trackingAccepted: tracked.length } : {}),
        ...(emailLeadIds.length
          ? { emailCaptureScheduled: Math.min(emailLeadIds.length, 5) }
          : {}),
      },
      { status: 202 },
    )
  } catch {
    // Never log the request URL, token, payload, or a DB error with bind values.
    return Response.json({ error: 'Webhook unavailable' }, { status: 503 })
  }
}

function parseNumericLeadId(leadId: string) {
  const numeric = BigInt(leadId.split('-')[0])
  return numeric <= BigInt(2147483647) ? Number(numeric) : null
}

function trackingReferences(
  parsed: z.infer<typeof envelope>,
  hasNotificationRows: boolean,
) {
  const raw = leadReferences(parsed, false)
  if (raw instanceof Response) return hasNotificationRows ? [] : raw
  const valid: LeadReference[] = []
  for (const row of raw) {
    if (parseNumericLeadId(row.leadId) === null) {
      if (!hasNotificationRows) {
        reportValidationFailure('unsupported_lead_id')
        return Response.json({ error: 'Unsupported lead ID' }, { status: 400 })
      }
      continue
    }
    valid.push(row)
  }
  return valid
}

export async function POST(request: Request) {
  const secret = serverConfig.nutshell.webhookSecret
  if (!secret || secret.length < 32)
    return Response.json({ error: 'Webhook unavailable' }, { status: 503 })
  const tokens = new URL(request.url).searchParams.getAll('token')
  if (tokens.length !== 1 || !secretsMatch(tokens[0], secret))
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const parsed = await readEnvelope(request)
  if (parsed instanceof Response) return parsed
  const rows = leadReferences(parsed)
  if (rows instanceof Response) return rows
  const changes = serverConfig.leadTracking.enabled
    ? trackingReferences(parsed, rows.length > 0)
    : []
  if (changes instanceof Response) return changes
  const emailCandidates = serverConfig.emailCapture.enabled
    ? trackingReferences(parsed, true)
    : []
  const validEmails = emailCandidates instanceof Response ? [] : emailCandidates
  if (!rows.length && !changes.length && !validEmails.length)
    return Response.json({ accepted: 0 })
  return acceptReferences(rows, changes, validEmails)
}
