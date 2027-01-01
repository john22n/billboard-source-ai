import { isValidTwilioWebhook } from '@/lib/twilio-webhook'

import { serverConfig } from '@/lib/config'

export async function POST(req: Request) {
  if (!(await isValidTwilioWebhook(req)))
    return new Response('Forbidden', { status: 403 })

  try {
    const url = new URL(req.url)

    const taskSid = url.searchParams.get('taskSid') ?? ''
    const workspaceSid = url.searchParams.get('workspaceSid') ?? ''
    const clientIdentity = url.searchParams.get('clientIdentity') ?? ''
    const cellPhone = url.searchParams.get('cellPhone') ?? ''
    const callerFrom = url.searchParams.get('callerFrom') ?? ''
    const workerSid = url.searchParams.get('workerSid') ?? ''
    const reservationSid = url.searchParams.get('reservationSid') ?? ''

    console.log('═══════════════════════════════════════════')
    console.log('📱 SIMULTANEOUS RING')
    console.log('═══════════════════════════════════════════')

    if (!clientIdentity || !cellPhone) {
      console.error('❌ Missing clientIdentity or cellPhone')
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
        { status: 200, headers: { 'Content-Type': 'text/xml' } },
      )
    }

    const appUrl = serverConfig.app.baseUrlFromRequest(req.url)
    const businessNumber = serverConfig.twilio.mainNumber ?? '+18338547126'

    const callerId = callerFrom || businessNumber

    const dialCompleteUrl = new URL(
      `${appUrl}/api/taskrouter/simultaneous-dial-complete`,
    )
    dialCompleteUrl.searchParams.set('taskSid', taskSid)
    dialCompleteUrl.searchParams.set('workspaceSid', workspaceSid)
    dialCompleteUrl.searchParams.set('workerSid', workerSid)
    dialCompleteUrl.searchParams.set('reservationSid', reservationSid)
    serverConfig.app.addVercelBypassToken(dialCompleteUrl)

    const clientStatusUrl = new URL(`${appUrl}/api/taskrouter/client-status`)
    clientStatusUrl.searchParams.set('leg', 'browser')
    clientStatusUrl.searchParams.set('taskSid', taskSid)
    clientStatusUrl.searchParams.set('workspaceSid', workspaceSid)
    clientStatusUrl.searchParams.set('workerSid', workerSid)
    clientStatusUrl.searchParams.set('reservationSid', reservationSid)
    serverConfig.app.addVercelBypassToken(clientStatusUrl)

    const cellStatusUrl = new URL(`${appUrl}/api/taskrouter/client-status`)
    cellStatusUrl.searchParams.set('leg', 'cell')
    cellStatusUrl.searchParams.set('taskSid', taskSid)
    serverConfig.app.addVercelBypassToken(cellStatusUrl)

    const cellScreenUrl = new URL(`${appUrl}/api/taskrouter/cell-screen`)
    cellScreenUrl.searchParams.set('taskSid', taskSid)
    cellScreenUrl.searchParams.set('workspaceSid', workspaceSid)
    cellScreenUrl.searchParams.set('workerSid', workerSid)
    cellScreenUrl.searchParams.set('reservationSid', reservationSid)
    serverConfig.app.addVercelBypassToken(cellScreenUrl)

    const escapeXml = (s: string): string =>
      s
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial callerId="${escapeXml(callerId)}"
      timeout="15"
      record="record-from-answer"
      action="${escapeXml(dialCompleteUrl.toString())}"
      method="POST">
    <Client statusCallback="${escapeXml(clientStatusUrl.toString())}"
            statusCallbackEvent="initiated ringing answered completed"
            statusCallbackMethod="POST">
      <Identity>${escapeXml(clientIdentity)}</Identity>
      <Parameter name="callerFrom" value="${escapeXml(callerFrom)}"/>
    </Client>
    <Number url="${escapeXml(cellScreenUrl.toString())}"
            statusCallback="${escapeXml(cellStatusUrl.toString())}"
            statusCallbackEvent="initiated ringing answered completed"
            statusCallbackMethod="POST"
            method="POST">${escapeXml(cellPhone)}</Number>
  </Dial>
</Response>`

    return new Response(twiml, {
      status: 200,
      headers: { 'Content-Type': 'text/xml' },
    })
  } catch {
    console.error('❌ Simultaneous dial TwiML generation failed')
    return new Response(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
      { status: 200, headers: { 'Content-Type': 'text/xml' } },
    )
  }
}
