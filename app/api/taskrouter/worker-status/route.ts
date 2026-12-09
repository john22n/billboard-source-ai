/**
 * Worker Status API
 *
 * Allows reps to toggle their availability status (Available/Unavailable/Offline).
 * Updates both TaskRouter worker activity and database.
 */

import twilio from 'twilio'
import { getDb } from '@/db'
import { user } from '@/db/schema'
import { eq } from 'drizzle-orm'
import { getSession, SessionUnavailableError } from '@/lib/auth'
import {
  configErrorResponseBody,
  isMissingConfig,
  serverConfig,
} from '@/lib/config'

function workerStatusErrorResponse(error: unknown) {
  if (error instanceof SessionUnavailableError) {
    return Response.json(
      { error: error.message },
      {
        status: 503,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': '5' },
      },
    )
  }
  if (isMissingConfig(error)) {
    return Response.json(configErrorResponseBody(error), { status: 500 })
  }
  console.error('❌ Worker status request failed')
  return Response.json({ error: 'Internal error' }, { status: 500 })
}

async function retryWorkerUpdate(update: () => Promise<void>) {
  const maxRetries = 3
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await update()
      return
    } catch (err) {
      const twilioError = err as { status?: number; code?: number }
      if (twilioError.status !== 409 && twilioError.code !== 20409) throw err
      console.warn(
        `⚠️ Worker update conflict (attempt ${attempt}/${maxRetries}), retrying...`,
      )
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt))
    }
  }
  console.warn(
    `⚠️ Worker update failed after ${maxRetries} retries, continuing with DB update`,
  )
}

export async function GET() {
  try {
    const session = await getSession()
    if (!session) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const db = await getDb()
    const currentUser = await db
      .select({
        workerActivity: user.workerActivity,
        taskRouterWorkerSid: user.taskRouterWorkerSid,
      })
      .from(user)
      .where(eq(user.id, session.userId))
      .limit(1)
      .then((rows) => rows[0])

    if (!currentUser) {
      return Response.json({ error: 'User not found' }, { status: 404 })
    }

    return Response.json(
      {
        status: currentUser.workerActivity || 'offline',
        hasWorker: !!currentUser.taskRouterWorkerSid,
      },
      {
        headers: {
          'Cache-Control': 'no-store',
        },
      },
    )
  } catch (error) {
    return workerStatusErrorResponse(error)
  }
}

export async function POST(req: Request) {
  try {
    const session = await getSession()
    if (!session) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await req.json()
    const newStatus = body.status as 'available' | 'unavailable' | 'offline'

    if (!['available', 'unavailable', 'offline'].includes(newStatus)) {
      return Response.json({ error: 'Invalid status' }, { status: 400 })
    }

    const { accountSid, authToken } =
      serverConfig.twilio.requireAccountCredentials()
    const workspaceSid = serverConfig.taskRouter.requireWorkspaceSid()
    const activitySids = serverConfig.taskRouter.requireActivitySids([
      'available',
      'unavailable',
      'offline',
    ] as const)
    const client = twilio(accountSid, authToken)

    const db = await getDb()
    const currentUser = await db
      .select({
        id: user.id,
        email: user.email,
        taskRouterWorkerSid: user.taskRouterWorkerSid,
        twilioPhoneNumber: user.twilioPhoneNumber,
      })
      .from(user)
      .where(eq(user.id, session.userId))
      .limit(1)
      .then((rows) => rows[0])

    if (!currentUser) {
      return Response.json({ error: 'User not found' }, { status: 404 })
    }

    const effectiveStatus = newStatus

    let workerSid = currentUser.taskRouterWorkerSid

    // Recover an existing email-linked worker if the database SID is missing.
    if (!workerSid) {
      const [existingWorker] = await client.taskrouter.v1
        .workspaces(workspaceSid)
        .workers.list({ friendlyName: currentUser.email, limit: 1 })
      workerSid = existingWorker?.sid
    }

    // Create the email-linked worker only when neither source has one.
    if (!workerSid) {
      console.log('📋 Creating new TaskRouter worker')

      const worker = await client.taskrouter.v1
        .workspaces(workspaceSid)
        .workers.create({
          friendlyName: currentUser.email,
          activitySid: activitySids[effectiveStatus],
          attributes: JSON.stringify({
            email: currentUser.email,
            contact_uri: `client:${currentUser.email}`,
            phoneNumber: currentUser.twilioPhoneNumber,
            available: effectiveStatus === 'available',
          }),
        })

      workerSid = worker.sid
      console.log('✅ Worker created:', workerSid)
    }

    // Update worker activity in TaskRouter with retry for conflicts
    if (workerSid) {
      // ── Preserve custom worker attributes (simultaneous_ring, cell_phone) ──
      // Fetch the current Twilio worker attributes and merge them so that any
      // custom fields set via the Console (e.g. simultaneous_ring: true,
      // cell_phone: "+1...") are not wiped on every status toggle.
      // Standard fields (email, available, phoneNumber) are always overwritten
      // with current values.  contact_uri is preserved if already set to a
      // custom value (e.g. "client:mcdonald") rather than defaulting to
      // "client:<email>" which could break the simultaneous-ring <Client> target.
      let existingAttrs: Record<string, unknown> = {}
      try {
        const existingWorker = await client.taskrouter.v1
          .workspaces(workspaceSid)
          .workers(workerSid)
          .fetch()
        existingAttrs = JSON.parse(existingWorker.attributes ?? '{}')
      } catch {
        // Non-fatal: if the fetch fails we proceed with standard attributes only.
        // Any custom attrs (simultaneous_ring, cell_phone) will be missing from
        // this update but will remain in Twilio if the update itself succeeds,
        // because we merge via spread below.
        console.warn(
          '⚠️ Could not fetch existing worker attributes for merge; proceeding with defaults',
        )
      }

      // Build merged attribute object:
      //   1. Spread existing attrs to preserve all custom fields
      //   2. Explicitly set the standard fields that must always reflect DB state
      //   3. Preserve a custom contact_uri if one was already set (e.g. "client:mcdonald")
      //      rather than overriding with the email-based default
      const mergedAttributes: Record<string, unknown> = { ...existingAttrs }
      mergedAttributes.email = currentUser.email
      mergedAttributes.available = effectiveStatus === 'available'
      if (currentUser.twilioPhoneNumber) {
        mergedAttributes.phoneNumber = currentUser.twilioPhoneNumber
      }
      // Only set contact_uri from the email if no custom value already exists
      if (!existingAttrs.contact_uri) {
        mergedAttributes.contact_uri = `client:${currentUser.email}`
      }

      await retryWorkerUpdate(async () => {
        await client.taskrouter.v1
          .workspaces(workspaceSid)
          .workers(workerSid)
          .update({
            activitySid: activitySids[effectiveStatus],
            attributes: JSON.stringify(mergedAttributes),
          })
        console.log(`✅ Worker status updated to: ${effectiveStatus}`)
      })
    }

    // Update database
    await db
      .update(user)
      .set({
        workerActivity: effectiveStatus,
        taskRouterWorkerSid: workerSid,
      })
      .where(eq(user.id, currentUser.id))

    return Response.json({
      success: true,
      status: effectiveStatus,
      workerSid,
    })
  } catch (error) {
    return workerStatusErrorResponse(error)
  }
}
