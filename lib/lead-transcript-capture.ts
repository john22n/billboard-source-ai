import { after } from 'next/server'
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm'
import { getDb, getPgPool } from '@/db'
import { nutshellLeads } from '@/db/schema'
import { serverConfig } from './config'
import { createAttachmentCapture } from './lead-attachment-capture'

/** The durable intent is saved at newLead creation, never inferred from CRM history. */
export function scheduleTranscriptCapture(leadId: number) {
  if (!serverConfig.transcriptCapture?.enabled) return
  try {
    after(async () => {
      await processTranscriptCapture(leadId).catch(() => {
        console.error('Transcript capture pending; scheduled retry required')
      })
    })
  } catch {
    // Losing this fast path must not turn successful lead delivery into a retry.
    console.error('Transcript capture deferred to scheduled retry')
  }
}

/** One bounded note per invocation; cron also recovers interrupted after() work. */
export async function processTranscriptCapture(leadId?: number) {
  const config = serverConfig.transcriptCapture
  if (!config?.enabled) return { state: 'disabled' }
  const key = Buffer.from(config.encryptionKey ?? '', 'base64')
  if (!config.accountId || key.length !== 32)
    throw new Error('Transcript capture configuration unavailable')
  const db = await getDb()
  const now = new Date()
  const [lead] = await db
    .select()
    .from(nutshellLeads)
    .where(
      and(
        leadId === undefined
          ? undefined
          : eq(nutshellLeads.nutshellLeadId, leadId),
        isNotNull(nutshellLeads.platformCreatedAt),
        sql`${nutshellLeads.noteDelivery}->>'state' = 'verified'`,
        sql`${nutshellLeads.transcriptCapture}->>'state' in ('pending', 'running', 'captured')`,
        sql`(${nutshellLeads.transcriptCapture}->>'nextAttemptAt')::timestamptz <= ${now.toISOString()}::timestamptz`,
      ),
    )
    .orderBy(
      // Initial captures get the single shared slot before revision checks.
      asc(sql`case when ${nutshellLeads.transcriptCapture}->>'state' = 'captured'
        or ${nutshellLeads.transcriptCapture}->>'recheck' = 'true' then 1 else 0 end`),
      asc(sql`${nutshellLeads.transcriptCapture}->>'nextAttemptAt'`),
      asc(nutshellLeads.id),
    )
    .limit(1)
  if (!lead?.transcriptCapture || !lead.noteDelivery?.noteId)
    return { state: 'idle' }
  const capture = createAttachmentCapture({
    pool: await getPgPool(),
    accountId: config.accountId,
    encryptionKey: key,
    credentials: Buffer.from(
      `${serverConfig.leadNotifications.integrationEmail}:${serverConfig.nutshell.requireApiKey()}`,
    ).toString('base64'),
    allowedLeadIds: [lead.nutshellLeadId],
    waitForLock: false,
    signal: AbortSignal.timeout(45_000),
  })
  const claim = {
    state: 'running' as const,
    recheck:
      lead.transcriptCapture.state === 'captured' ||
      lead.transcriptCapture.recheck === true,
    attempts: lead.transcriptCapture.attempts + 1,
    lastAttemptedAt: now.toISOString(),
    nextAttemptAt: new Date(now.getTime() + 120_000).toISOString(),
  }
  const [claimed] = await db
    .update(nutshellLeads)
    .set({ transcriptCapture: claim })
    .where(
      and(
        eq(nutshellLeads.id, lead.id),
        eq(nutshellLeads.transcriptCapture, lead.transcriptCapture),
        eq(nutshellLeads.noteDelivery, lead.noteDelivery),
      ),
    )
    .returning()
  if (!claimed) return { state: 'busy' }
  let run: { id: string; state: string } | undefined
  try {
    run = await capture.capture({
      leadId: lead.nutshellLeadId,
      notes: [
        {
          noteId: lead.noteDelivery.noteId,
          contentKind: 'contains_transcript',
          expectedTextHash: lead.noteDelivery.contentHash,
          decision: 'confirmed',
          reviewer: 'system:platform-note-delivery',
          reason:
            'Exact transcript note verified after platform newLead/newNote delivery',
          reviewedAt: lead.noteDelivery.checkedAt,
        },
      ],
    })
  } finally {
    await db
      .update(nutshellLeads)
      .set({
        transcriptCapture: {
          state: run?.state === 'completed' ? 'captured' : 'pending',
          recheck: claim.recheck,
          attempts: run?.state === 'completed' ? 0 : claim.attempts,
          lastAttemptedAt: claim.lastAttemptedAt,
          nextAttemptAt: new Date(
            Date.now() +
              (run?.state === 'completed'
                ? 86400
                : Math.min(3600, 60 * 2 ** Math.min(claim.attempts - 1, 6))) *
                1000,
          ).toISOString(),
          ...(run ? { runId: run.id } : {}),
        },
      })
      .where(
        and(
          eq(nutshellLeads.id, lead.id),
          eq(nutshellLeads.transcriptCapture, claim),
        ),
      )
  }
  return { state: run.state, runId: run.id }
}
