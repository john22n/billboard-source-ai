import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { getDb } from '@/db'
import { callAssessments } from '@/db/schema'
import { aiModels } from '@/lib/ai-models'
import {
  rubricVersion,
  type assessCall,
  type CallTranscript,
} from './call-assessment'

export async function saveCallAssessment(input: {
  callSid: string
  userId: string
  startedAt: Date
  endedAt: Date
  transcript: CallTranscript
}) {
  const db = await getDb()
  await db
    .insert(callAssessments)
    .values({ ...input, rubricVersion, model: aiModels.callAssessment })
    .onConflictDoNothing()
  return getCallAssessment(input.userId, input.callSid)
}

export async function getCallAssessment(userId: string, callSid: string) {
  const db = await getDb()
  const [row] = await db
    .select()
    .from(callAssessments)
    .where(
      and(
        eq(callAssessments.callSid, callSid),
        eq(callAssessments.userId, userId),
      ),
    )
  return row ?? null
}

export async function claimCallAssessment(callSid?: string) {
  const db = await getDb()
  // A worker killed on its final attempt must eventually become terminal too.
  await db
    .update(callAssessments)
    .set({
      status: 'failed',
      reason: 'Assessment worker expired after three attempts.',
      leaseToken: null,
    })
    .where(
      sql`status = 'processing' AND attempts >= 3 AND next_attempt_at <= NOW()`,
    )
  const [row] = await db
    .update(callAssessments)
    .set({
      status: 'processing',
      leaseToken: randomUUID(),
      attempts: sql`attempts + 1`,
      nextAttemptAt: sql`NOW() + INTERVAL '5 minutes'`,
    })
    .where(
      sql`call_sid = (
    SELECT call_sid FROM call_assessments
    WHERE status IN ('pending', 'processing') AND attempts < 3 AND next_attempt_at <= NOW()
      AND rubric_version = ${rubricVersion}
      ${callSid ? sql`AND call_sid = ${callSid}` : sql``}
    ORDER BY next_attempt_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED
  )`,
    )
    .returning()
  return row ?? null
}

type Claim = NonNullable<Awaited<ReturnType<typeof claimCallAssessment>>>

export async function finishCallAssessment(
  claim: Claim,
  result: Awaited<ReturnType<typeof assessCall>>,
  model = claim.model,
) {
  const db = await getDb()
  const rows = await db
    .update(callAssessments)
    .set({ ...result, model, assessedAt: new Date(), leaseToken: null })
    .where(
      and(
        eq(callAssessments.callSid, claim.callSid),
        eq(callAssessments.leaseToken, claim.leaseToken!),
      ),
    )
    .returning()
  return rows.length === 1
}

export async function failCallAssessment(claim: Claim) {
  const db = await getDb()
  await db
    .update(callAssessments)
    .set({
      status: claim.attempts >= 3 ? 'failed' : 'pending',
      reason: 'Assessment generation or validation failed.',
      leaseToken: null,
      nextAttemptAt: sql`NOW() + INTERVAL '1 minute'`,
    })
    .where(
      and(
        eq(callAssessments.callSid, claim.callSid),
        eq(callAssessments.leaseToken, claim.leaseToken!),
      ),
    )
}
