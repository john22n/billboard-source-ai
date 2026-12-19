import { getDb } from '@/db'
import { user } from '@/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { serverConfig } from '@/lib/config'

const MISSED_SUPPRESSION_AFTER_REJECT_SECONDS = 15
const REJECT_DEBOUNCE_SECONDS = 3

const utcNow = sql`(now() AT TIME ZONE 'UTC')`

function outsideRejectWindow(seconds: number) {
  return sql`(${user.lastRejectAt} IS NULL OR ${user.lastRejectAt} < ${utcNow} - ${seconds} * interval '1 second')`
}

export function shouldRecordCallAttempts(): boolean {
  return serverConfig.runtime.isProductionDeployment
}

const BUSINESS_HOURS_TIME_ZONE = 'America/Chicago'
const BUSINESS_START_HOUR_INCLUSIVE = 8
const BUSINESS_END_HOUR_EXCLUSIVE = 18

export function isWithinBusinessHours(now: Date = new Date()): boolean {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: BUSINESS_HOURS_TIME_ZONE,
      hour12: false,
      hour: '2-digit',
    }).format(now),
  )
  const centralHour = hour === 24 ? 0 : hour
  return (
    centralHour >= BUSINESS_START_HOUR_INCLUSIVE &&
    centralHour < BUSINESS_END_HOUR_EXCLUSIVE
  )
}

export async function recordAcceptedAttempt(input: {
  reservationSid: string
  workerSid: string
}): Promise<void> {
  if (!shouldRecordCallAttempts()) return
  if (!isWithinBusinessHours()) return
  if (!input.workerSid || !input.reservationSid) return

  try {
    const db = await getDb()
    await db
      .update(user)
      .set({
        callsAccepted: sql`${user.callsAccepted} + 1`,
        lastAttemptSid: input.reservationSid,
      })
      .where(
        and(
          eq(user.taskRouterWorkerSid, input.workerSid),
          sql`${user.lastAttemptSid} IS DISTINCT FROM ${input.reservationSid}`,
        ),
      )
  } catch (err) {
    console.error('❌ recordAcceptedAttempt failed:', err)
  }
}

export async function recordMissedAttempt(input: {
  reservationSid: string
  workerSid: string
}): Promise<void> {
  if (!shouldRecordCallAttempts()) return
  if (!isWithinBusinessHours()) return
  if (!input.workerSid || !input.reservationSid) return

  try {
    const db = await getDb()
    await db
      .update(user)
      .set({
        callsMissed: sql`${user.callsMissed} + 1`,
        lastAttemptSid: input.reservationSid,
      })
      .where(
        and(
          eq(user.taskRouterWorkerSid, input.workerSid),
          sql`${user.lastAttemptSid} IS DISTINCT FROM ${input.reservationSid}`,
          outsideRejectWindow(MISSED_SUPPRESSION_AFTER_REJECT_SECONDS),
        ),
      )
  } catch (err) {
    console.error('❌ recordMissedAttempt failed:', err)
  }
}

export async function recordRejectedAttempt(input: {
  userId: string
}): Promise<void> {
  if (!shouldRecordCallAttempts()) return
  if (!isWithinBusinessHours()) return
  if (!input.userId) return

  try {
    const db = await getDb()
    await db
      .update(user)
      .set({
        callsRejected: sql`${user.callsRejected} + 1`,
        lastRejectAt: utcNow,
      })
      .where(
        and(
          eq(user.id, input.userId),
          outsideRejectWindow(REJECT_DEBOUNCE_SECONDS),
        ),
      )
  } catch (err) {
    console.error('❌ recordRejectedAttempt failed:', err)
  }
}

export async function recordOverflowAttempt(input: {
  callSid?: string | null
  taskSid?: string | null
}): Promise<void> {
  if (!shouldRecordCallAttempts()) return
  if (!isWithinBusinessHours()) return

  const overflowNumber = serverConfig.twilio.overflowNumber
  if (!overflowNumber) return

  try {
    const db = await getDb()
    const matches = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.twilioPhoneNumber, overflowNumber))

    if (matches.length === 0) return
    if (matches.length > 1) {
      console.error(
        `❌ Overflow Number ${overflowNumber} matches ${matches.length} users — configuration error, not counting overflow attempt`,
      )
      return
    }

    const key = `overflow:${input.callSid ?? input.taskSid ?? ''}`
    await db
      .update(user)
      .set({
        callsMissed: sql`${user.callsMissed} + 1`,
        lastAttemptSid: key,
      })
      .where(
        and(
          eq(user.id, matches[0].id),
          sql`${user.lastAttemptSid} IS DISTINCT FROM ${key}`,
        ),
      )
  } catch (err) {
    console.error('❌ recordOverflowAttempt failed:', err)
  }
}
