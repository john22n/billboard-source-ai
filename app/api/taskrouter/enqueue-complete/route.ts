import { serverConfig } from '@/lib/config'
import { isValidTwilioWebhook } from '@/lib/twilio-webhook'

export async function POST(req: Request) {
  if (!(await isValidTwilioWebhook(req)))
    return new Response('Forbidden', { status: 403 })

  try {
    const formData = await req.formData()
    const queueResult = formData.get('QueueResult') as string
    const queueTime = formData.get('QueueTime') as string
    const callSid = formData.get('CallSid') as string
    const from = formData.get('From') as string

    console.log('═══════════════════════════════════════════')
    console.log('📞 ENQUEUE COMPLETE')
    console.log('QueueResult:', queueResult)
    console.log('QueueTime:', queueTime, 'seconds')
    console.log('═══════════════════════════════════════════')

    if (queueResult === 'bridged') {
      console.log('✅ Call was bridged to worker')
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Response></Response>',
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
      )
    }

    if (queueResult === 'hangup') {
      console.log('📞 Caller hung up while waiting')
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
      )
    }

    if (queueResult === 'redirected') {
      console.log('🔄 Call was redirected/re-enqueued — no action needed')
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Response></Response>',
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
      )
    }

    console.log(`📤 QueueResult="${queueResult}" → overflow`)

    const appUrl = serverConfig.app.baseUrlFromRequest(req.url)

    const overflowUrl = new URL(`${appUrl}/api/taskrouter/overflow`)
    if (callSid) overflowUrl.searchParams.set('callSid', callSid)
    if (from) overflowUrl.searchParams.set('callerFrom', from)
    serverConfig.app.addVercelBypassToken(overflowUrl)
    const escapedOverflowUrl = overflowUrl.toString().replace(/&/g, '&amp;')

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Redirect method="POST">${escapedOverflowUrl}</Redirect>
</Response>`

    return new Response(twiml, {
      status: 200,
      headers: { 'Content-Type': 'text/xml' },
    })
  } catch {
    console.error('❌ Enqueue completion failed')
    return new Response(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
      { status: 200, headers: { 'Content-Type': 'text/xml' } },
    )
  }
}
