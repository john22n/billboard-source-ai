import { createHash, timingSafeEqual } from 'node:crypto'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { getDb } from '@/db'
import { leadNotifications, nutshellWebhookInbox, user } from '@/db/schema'
import { serverConfig } from '@/lib/config'

export const clearedEventId = 'cleared:v1'

export async function deleteExpiredNotifications() {
  const db = await getDb()
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  const result = await db.execute(sql`
    WITH expired AS (
      DELETE FROM ${leadNotifications}
      WHERE cleared_at < ${cutoff.toISOString()}::timestamptz
      RETURNING id
    ), remembered AS (
      INSERT INTO ${nutshellWebhookInbox} (event_id, lead_id, origin, status)
      SELECT ${clearedEventId}, id, 'cleanup', 'processed' FROM expired
      ON CONFLICT (event_id, lead_id) DO NOTHING
    )
    SELECT count(*)::int AS deleted FROM expired
  `)
  return result.rows[0].deleted
}

export const leadIdPattern = /^[1-9]\d{0,19}-leads$/

export function isLeadId(value: string) {
  return leadIdPattern.test(value)
}

export function parseNumericLeadId(leadId: string) {
  if (!isLeadId(leadId)) return null
  const numeric = BigInt(leadId.split('-')[0])
  return numeric <= BigInt(2147483647) ? Number(numeric) : null
}

export function secretsMatch(provided: string, expected: string) {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(provided), digest(expected))
}

export type StreamSession = {
  token: string
  accountId: string
  localOptIn: boolean
}

export async function canStreamSession(session: StreamSession) {
  const { verifyJWT } = await import('@/lib/auth')
  const identity = await verifyJWT(session.token)
  if (identity?.userId !== session.accountId) return false
  const db = await getDb()
  const [account] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, session.accountId))
  return Boolean(
    account &&
    serverConfig.leadNotifications.canStream(account.email, session.localOptIn),
  )
}

export async function listNotifications(recipientId: string) {
  const db = await getDb()
  return db
    .select({
      id: leadNotifications.id,
      companyName: leadNotifications.companyName,
      leadUrl: leadNotifications.leadUrl,
      leadCreatedAt: leadNotifications.leadCreatedAt,
      createdAt: leadNotifications.createdAt,
      desktopEligible: leadNotifications.desktopEligible,
    })
    .from(leadNotifications)
    .where(
      and(
        eq(leadNotifications.recipientId, recipientId),
        isNull(leadNotifications.clearedAt),
      ),
    )
    .orderBy(asc(leadNotifications.leadCreatedAt), asc(leadNotifications.id))
}

export async function clearNotification(id: string, recipientId: string) {
  if (!isLeadId(id)) return false
  const db = await getDb()
  const rows = await db
    .update(leadNotifications)
    .set({ clearedAt: sql`coalesce(${leadNotifications.clearedAt}, now())` })
    .where(
      and(
        eq(leadNotifications.id, id),
        eq(leadNotifications.recipientId, recipientId),
      ),
    )
    .returning()
  return rows.length === 1
}
