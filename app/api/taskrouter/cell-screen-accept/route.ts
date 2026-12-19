import { isValidTwilioWebhook } from '@/lib/twilio-webhook'
import { recordCallAnswer } from '@/lib/taskrouter-call-state'

export async function POST(req: Request) {
  if (!(await isValidTwilioWebhook(req)))
    return new Response('Forbidden', { status: 403 })

  try {
    const formData = await req.formData()
    const digit = formData.get('Digits') as string | null

    console.log('📱 [CellScreenAccept] Digit received', {
      at: new Date().toISOString(),
      digit,
      callSid: String(formData.get('CallSid') ?? '').slice(-8),
      parentCallSid: String(formData.get('ParentCallSid') ?? '').slice(-8),
    })

    if (digit === '1') {
      console.log('✅ [CellScreenAccept] Accepted — bridging call')
      await recordCallAnswer(req, formData, 'cell').catch(() => {
        console.error('❌ Failed to synchronize cell call acceptance')
      })
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Response></Response>',
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
      )
    }

    console.log('❌ [CellScreenAccept] Not accepted — hanging up cell leg')
    return new Response(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
      { status: 200, headers: { 'Content-Type': 'text/xml' } },
    )
  } catch {
    console.error('❌ Cell screen acceptance failed')
    return new Response(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
      { status: 200, headers: { 'Content-Type': 'text/xml' } },
    )
  }
}
