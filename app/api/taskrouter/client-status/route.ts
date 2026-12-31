import { isValidTwilioWebhook } from '@/lib/twilio-webhook'
import { recordCallAnswer } from '@/lib/taskrouter-call-state'
import { disconnectTwilioTranscription } from '@/packages/call-transcription/server'

export async function POST(req: Request) {
  if (!(await isValidTwilioWebhook(req)))
    return new Response('Forbidden', { status: 403 })

  try {
    const url = new URL(req.url)
    const formData = await req.formData()
    console.log('📱 [SimultaneousDialLeg] Status update', {
      at: new Date().toISOString(),
      leg: url.searchParams.get('leg') ?? 'unknown',
      status: formData.get('CallStatus'),
      callSid: String(formData.get('CallSid') ?? '').slice(-8),
      parentCallSid: String(formData.get('ParentCallSid') ?? '').slice(-8),
      taskSid: url.searchParams.get('taskSid')?.slice(-8),
    })

    if (
      url.searchParams.get('leg') === 'browser' &&
      formData.get('CallStatus') === 'in-progress'
    ) {
      await recordCallAnswer(req, formData, 'browser')
    }

    if (formData.get('CallStatus') === 'completed')
      await disconnectTwilioTranscription(
        url.searchParams.get('taskSid'),
        formData,
      )

    return new Response(null, { status: 204 })
  } catch {
    console.error('❌ Client status callback failed')
    return new Response(null, { status: 500 })
  }
}
