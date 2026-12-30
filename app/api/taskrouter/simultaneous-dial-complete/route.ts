import { isValidTwilioWebhook } from '@/lib/twilio-webhook'

import twilio from 'twilio'
import { z } from 'zod'
import {
  recordAcceptedAttempt,
  recordMissedAttempt,
} from '@/lib/call-attempt-outcomes'
import {
  buildOverflowRedirectTwiml,
  buildRequeueTwiml,
  computeMissedAttemptRouting,
} from '@/lib/taskrouter-retry-routing'
import { serverConfig } from '@/lib/config'
import {
  disconnectTwilioTranscription,
  startTwilioTranscription,
} from '@/packages/call-transcription/server'

const HANGUP_TWIML =
  '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>'

type TwilioClient = ReturnType<typeof twilio>

function twimlResponse(body: string) {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/xml' },
  })
}

function logDialResult(
  dialCallStatus: string | null,
  durationSeconds: number | null,
  dialBridged: boolean,
  dialCallSid: string | null,
) {
  console.log('📱 [SimultaneousDial] Complete', {
    at: new Date().toISOString(),
    status: dialCallStatus,
    durationSeconds,
    bridged: dialBridged,
    dialCallSid: dialCallSid?.slice(-8),
  })
}

async function resetWorkerToBack(
  client: TwilioClient,
  workspaceSid: string,
  workerSid: string,
  activitySids: { busy: string; available: string },
) {
  if (!workerSid) return

  try {
    await client.taskrouter.v1
      .workspaces(workspaceSid)
      .workers(workerSid)
      .update({ activitySid: activitySids.busy })
    await client.taskrouter.v1
      .workspaces(workspaceSid)
      .workers(workerSid)
      .update({ activitySid: activitySids.available })
    console.log(
      `✅ Worker ${workerSid} reset to back of queue after missed simultaneous dial`,
    )
  } catch {
    console.error('❌ Failed to reset worker after missed simultaneous dial')
  }
}

async function switchWorkerToAvailable(
  client: TwilioClient,
  workspaceSid: string,
  workerSid: string,
  availableActivitySid: string,
) {
  if (!workerSid) return

  try {
    await client.taskrouter.v1
      .workspaces(workspaceSid)
      .workers(workerSid)
      .update({ activitySid: availableActivitySid })
    console.log(
      `✅ Worker ${workerSid} switched back to Available after genuine answer`,
    )
  } catch {
    console.error('❌ Failed to switch worker back to Available')
  }
}

function canCompleteTask(assignmentStatus: string) {
  return assignmentStatus === 'assigned' || assignmentStatus === 'wrapping'
}

async function completeAnsweredTask(
  client: TwilioClient,
  workspaceSid: string,
  taskSid: string | null,
) {
  if (!taskSid) return

  try {
    const task = await client.taskrouter.v1
      .workspaces(workspaceSid)
      .tasks(taskSid)
      .fetch()

    if (!canCompleteTask(task.assignmentStatus)) return

    await client.taskrouter.v1.workspaces(workspaceSid).tasks(taskSid).update({
      assignmentStatus: 'completed',
      reason: 'Simultaneous dial completed successfully',
    })
    console.log(`✅ Task ${taskSid} completed`)
  } catch {
    console.error('❌ Failed to complete task')
  }
}

async function handleGenuineAnswer(options: {
  client: TwilioClient
  workspaceSid: string
  taskSid: string | null
  workerSid: string
  reservationSid: string
  durationSeconds: number | null
  availableActivitySid: string
}) {
  const {
    client,
    workspaceSid,
    taskSid,
    workerSid,
    reservationSid,
    durationSeconds,
    availableActivitySid,
  } = options

  console.log(
    `📞 DialBridged=true duration=${durationSeconds ?? 'unknown'}s — bridged call ended, hanging up cleanly`,
  )
  await recordAcceptedAttempt({ reservationSid, workerSid })
  await completeAnsweredTask(client, workspaceSid, taskSid)
  await switchWorkerToAvailable(
    client,
    workspaceSid,
    workerSid,
    availableActivitySid,
  )
}

function normalizeDialCallStatus(
  dialCallStatus: string | null,
  dialBridged: boolean,
) {
  if (dialCallStatus && dialCallStatus !== 'completed') return dialCallStatus

  console.log(
    `⚠️ DialCallStatus="${dialCallStatus ?? 'unknown'}" but DialBridged=${dialBridged} — treating as no-answer`,
  )
  return 'no-answer'
}

async function fetchAndCompleteMissedTask(
  client: TwilioClient,
  workspaceSid: string,
  taskSid: string | null,
  dialCallStatus: string,
): Promise<Record<string, unknown>> {
  if (!taskSid) {
    console.warn(
      '⚠️ Missing taskSid or workspaceSid — task will not be completed',
    )
    return {}
  }

  try {
    const task = await client.taskrouter.v1
      .workspaces(workspaceSid)
      .tasks(taskSid)
      .fetch()
    const taskAttributes = JSON.parse(task.attributes || '{}')

    if (!canCompleteTask(task.assignmentStatus)) {
      console.log(
        `ℹ️ Task ${taskSid} is already "${task.assignmentStatus}" — skipping completion`,
      )
      return taskAttributes
    }

    await client.taskrouter.v1
      .workspaces(workspaceSid)
      .tasks(taskSid)
      .update({
        assignmentStatus: 'completed',
        reason: `Simultaneous dial finished: ${dialCallStatus}`,
      })
    console.log(
      `✅ Task ${taskSid} completed (DialCallStatus: ${dialCallStatus})`,
    )
    return taskAttributes
  } catch {
    console.error('❌ Failed to fetch/complete simultaneous-dial task')
    return {}
  }
}

async function closeBridgedDial(query: URLSearchParams, form: FormData) {
  const taskSid = query.get('taskSid')
  const workerSid = query.get('workerSid')
  const reservationSid = query.get('reservationSid')
  const legSid = z.string().min(1).safeParse(form.get('DialCallSid')).data
  const parentCallSid = z.string().min(1).safeParse(form.get('CallSid')).data
  if (
    !taskSid ||
    !workerSid ||
    !reservationSid ||
    query.get('transcriptionSession') !== reservationSid ||
    form.get('AccountSid') !== serverConfig.twilio.accountSid
  )
    return
  if (legSid === parentCallSid || !legSid || !parentCallSid) return
  await startTwilioTranscription(
    {
      taskSid,
      workerSid,
      reservationSid,
      legSid,
      parentCallSid,
      inboundSpeaker: 'agent',
    },
    'ended',
  )
  await disconnectTwilioTranscription(taskSid, form, reservationSid)
}

export async function POST(req: Request) {
  if (!(await isValidTwilioWebhook(req)))
    return new Response('Forbidden', { status: 403 })

  try {
    const url = new URL(req.url)
    const taskSid = url.searchParams.get('taskSid')
    const workspaceSid =
      url.searchParams.get('workspaceSid') ??
      serverConfig.taskRouter.requireWorkspaceSid()
    const workerSid = url.searchParams.get('workerSid') ?? ''
    const reservationSid = url.searchParams.get('reservationSid') ?? ''
    const formData = await req.formData()
    const rawDialCallStatus = formData.get('DialCallStatus') as string | null
    const dialCallDuration = formData.get('DialCallDuration') as string | null
    const dialBridged = formData.get('DialBridged') === 'true'
    const dialCallSid = formData.get('DialCallSid') as string | null
    const durationSeconds = dialCallDuration
      ? parseInt(dialCallDuration, 10)
      : null

    logDialResult(rawDialCallStatus, durationSeconds, dialBridged, dialCallSid)

    const appUrl = serverConfig.app.baseUrlFromRequest(req.url)
    const { accountSid, authToken } =
      serverConfig.twilio.requireAccountCredentials()
    const client = twilio(accountSid, authToken)
    const activitySids = serverConfig.taskRouter.requireActivitySids([
      'busy',
      'available',
    ] as const)

    if (dialBridged) {
      await closeBridgedDial(url.searchParams, formData).catch(() =>
        console.error('Bridged dial finalization unavailable'),
      )
      await handleGenuineAnswer({
        client,
        workspaceSid,
        taskSid,
        workerSid,
        reservationSid,
        durationSeconds,
        availableActivitySid: activitySids.available,
      })
      return twimlResponse(HANGUP_TWIML)
    }

    const dialCallStatus = normalizeDialCallStatus(
      rawDialCallStatus,
      dialBridged,
    )
    const taskAttributes = await fetchAndCompleteMissedTask(
      client,
      workspaceSid,
      taskSid,
      dialCallStatus,
    )

    await recordMissedAttempt({ reservationSid, workerSid })

    const callSid = (taskAttributes.call_sid as string | undefined) ?? null
    const callerFrom = (taskAttributes.from as string | undefined) ?? null

    const routing = computeMissedAttemptRouting(taskAttributes, workerSid)

    if (dialCallStatus === 'canceled' || dialCallStatus === 'no-answer') {
      await resetWorkerToBack(client, workspaceSid, workerSid, activitySids)

      if (routing.shouldOverflow) {
        console.log(
          `📤 Sales Rep attempts exhausted (count=${routing.attemptCount}, directFallback=${routing.directFallbackOffered}) — routing to overflow`,
        )
        return twimlResponse(
          buildOverflowRedirectTwiml(appUrl, {
            taskSid,
            workspaceSid,
            callSid,
            callerFrom,
          }),
        )
      }

      console.log(
        '🔄 No answer — re-enqueueing for a distinct Sales Rep, excluded workers:',
        routing.excludedWorkers,
      )

      return twimlResponse(
        buildRequeueTwiml(appUrl, routing.nextTaskAttributes),
      )
    }

    console.log(
      `📤 DialCallStatus="${dialCallStatus}" — redirecting to overflow`,
    )
    return twimlResponse(
      buildOverflowRedirectTwiml(appUrl, {
        taskSid,
        workspaceSid,
        callSid,
        callerFrom,
      }),
    )
  } catch {
    console.error('❌ Simultaneous dial completion failed')
    return twimlResponse(HANGUP_TWIML)
  }
}
