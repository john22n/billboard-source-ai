import { isValidTwilioWebhook } from '@/lib/twilio-webhook'

import twilio from 'twilio'
import { recordOverflowAttempt } from '@/lib/call-attempt-outcomes'
import { serverConfig } from '@/lib/config'
import {
  isVoiceAgentWindow,
  voiceAgentResponse,
} from '@/lib/voice-agent-routing'

const escapeXml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

async function completeOverflowTask(
  taskSid: string | null,
  workspaceSid: string | null,
  callSid: string | null,
  reason: string,
): Promise<string | null> {
  if (!taskSid || !workspaceSid) return callSid

  try {
    const { accountSid, authToken } =
      serverConfig.twilio.requireAccountCredentials()
    const client = twilio(accountSid, authToken)
    const task = await client.taskrouter.v1
      .workspaces(workspaceSid)
      .tasks(taskSid)
      .fetch()
    if (!callSid) {
      const attrs = JSON.parse(task.attributes || '{}')
      callSid = (attrs.call_sid as string | undefined) ?? null
    }
    if (
      ['assigned', 'wrapping', 'reserved', 'pending'].includes(
        task.assignmentStatus,
      )
    ) {
      await client.taskrouter.v1
        .workspaces(workspaceSid)
        .tasks(taskSid)
        .update({ assignmentStatus: 'completed', reason })
    }
  } catch {
    console.error('⚠️ Overflow: failed to complete task')
  }
  return callSid
}

export async function POST(req: Request) {
  if (!(await isValidTwilioWebhook(req)))
    return new Response('Forbidden', { status: 403 })

  try {
    const url = new URL(req.url)
    const taskSid = url.searchParams.get('taskSid')
    const workspaceSid = url.searchParams.get('workspaceSid')
    let callSid = url.searchParams.get('callSid')

    const useVoiceAgent = isVoiceAgentWindow(new Date())
    const overflowNumber = serverConfig.twilio.overflowNumber
    const callerId =
      url.searchParams.get('callerFrom') ||
      serverConfig.twilio.mainNumber ||
      '+18338547126'

    console.log('═══════════════════════════════════════════')
    console.log('📤 OVERFLOW HANDOFF')
    console.log('═══════════════════════════════════════════')

    callSid = await completeOverflowTask(
      taskSid,
      workspaceSid,
      callSid,
      useVoiceAgent
        ? 'Routed to voicemail AI agent'
        : 'Routed to overflow number',
    )

    if (useVoiceAgent) {
      return voiceAgentResponse(req.url)
    }

    await recordOverflowAttempt({ callSid, taskSid })

    if (!overflowNumber) {
      console.error('❌ TWILIO_OVERFLOW_NUMBER not configured')
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Response><Say>We are unable to connect your call. Goodbye.</Say><Hangup/></Response>',
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
      )
    }

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial callerId="${escapeXml(callerId)}">${escapeXml(overflowNumber)}</Dial>
  <Hangup/>
</Response>`

    return new Response(twiml, {
      status: 200,
      headers: { 'Content-Type': 'text/xml' },
    })
  } catch {
    console.error('❌ Overflow handler failed')
    return new Response(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
      { status: 200, headers: { 'Content-Type': 'text/xml' } },
    )
  }
}
