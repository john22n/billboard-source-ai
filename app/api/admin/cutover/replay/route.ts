import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { replayAuthorized, maintenanceResponse } from '@/lib/cutover/callbacks'
import { productionCallbackStore } from '@/lib/cutover/production-store'
import { replayCapturedCallback } from '@/lib/cutover/replay'

export const runtime = 'nodejs'
export const maxDuration = 60
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  if (!replayAuthorized(request)) return maintenanceResponse()
  try {
    const pageToken = z
      .string()
      .max(2048)
      .optional()
      .parse(new URL(request.url).searchParams.get('pageToken') ?? undefined)
    return Response.json(await productionCallbackStore().list(pageToken), {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch {
    return maintenanceResponse()
  }
}

export async function POST(request: Request) {
  if (!replayAuthorized(request)) return maintenanceResponse()
  try {
    // One explicitly selected captured object per request; no arbitrary payload
    // submission, destination override or processing of external side effects.
    const id = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(new URL(request.url).searchParams.get('id'))
    const { serverConfig } = await import('@/lib/config')
    const { cloudSql: target } = z
      .object({
        driver: z.literal('cloudsql'),
        cloudSql: z.object({
          database: z.literal('billboard_prod'),
          instanceConnectionName: z.literal(
            'cs-poc-l0o7at4xalxqxcyxekiay2j:us-central1:billboard-source-db-prod',
          ),
          user: z.literal(
            'vercel-billboard-prod@cs-poc-l0o7at4xalxqxcyxekiay2j.iam',
          ),
        }),
      })
      .parse(serverConfig.database)
    const store = productionCallbackStore()
    const { getDb } = await import('@/db')
    const db = await getDb()
    const identity = await db.execute(
      sql`SELECT current_database() AS database, current_user AS username`,
    )
    z.array(
      z.object({
        database: z.literal(target.database),
        username: z.literal(target.user),
      }),
    )
      .length(1)
      .parse(identity.rows)
    return Response.json(await replayCapturedCallback(id, store, db), {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch {
    return maintenanceResponse()
  }
}
