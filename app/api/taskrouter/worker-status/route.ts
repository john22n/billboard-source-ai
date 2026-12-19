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
  const maxWorkerUpdateAttempts = 3
  for (let attempt = 1; attempt <= maxWorkerUpdateAttempts; attempt++) {
    try {
      await update()
      return
    } catch (err) {
      const twilioError = err as { status?: number; code?: number }
      if (twilioError.status !== 409 && twilioError.code !== 20409) throw err
      console.warn(
        `⚠️ Worker update conflict (attempt ${attempt}/${maxWorkerUpdateAttempts}), retrying...`,
      )
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt))
    }
  }
  console.warn(
    `⚠️ Worker update failed after ${maxWorkerUpdateAttempts} retries, continuing with DB update`,
  )
}

export async function GET() {
  try {
    const session = await getSession()
    if (!session) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    return Response.json(
      {
        status: session.workerActivity || 'offline',
        hasWorker: !!session.taskRouterWorkerSid,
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

    const effectiveStatus = newStatus

    let workerSid = session.taskRouterWorkerSid

    if (!workerSid) {
      const [existingWorker] = await client.taskrouter.v1
        .workspaces(workspaceSid)
        .workers.list({ friendlyName: session.email, limit: 1 })
      workerSid = existingWorker?.sid
    }

    if (!workerSid) {
      console.log('📋 Creating new TaskRouter worker')

      const worker = await client.taskrouter.v1
        .workspaces(workspaceSid)
        .workers.create({
          friendlyName: session.email,
          activitySid: activitySids[effectiveStatus],
          attributes: JSON.stringify({
            email: session.email,
            contact_uri: `client:${session.email}`,
            phoneNumber: session.twilioPhoneNumber,
            available: effectiveStatus === 'available',
          }),
        })

      workerSid = worker.sid
      console.log('✅ Worker created:', workerSid)
    }

    if (workerSid) {
      let existingAttrs: Record<string, unknown> = {}
      try {
        const existingWorker = await client.taskrouter.v1
          .workspaces(workspaceSid)
          .workers(workerSid)
          .fetch()
        existingAttrs = JSON.parse(existingWorker.attributes ?? '{}')
      } catch {
        console.warn(
          '⚠️ Could not fetch existing worker attributes for merge; proceeding with defaults',
        )
      }

      const mergedAttributes: Record<string, unknown> = { ...existingAttrs }
      mergedAttributes.email = session.email
      mergedAttributes.available = effectiveStatus === 'available'
      if (session.twilioPhoneNumber) {
        mergedAttributes.phoneNumber = session.twilioPhoneNumber
      }
      if (!existingAttrs.contact_uri) {
        mergedAttributes.contact_uri = `client:${session.email}`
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

    const db = await getDb()
    await db
      .update(user)
      .set({
        workerActivity: effectiveStatus,
        taskRouterWorkerSid: workerSid,
      })
      .where(eq(user.id, session.userId))

    return Response.json({
      success: true,
      status: effectiveStatus,
      workerSid,
    })
  } catch (error) {
    return workerStatusErrorResponse(error)
  }
}
