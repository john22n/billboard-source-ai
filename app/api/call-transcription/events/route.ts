import { serverConfig } from '@/lib/config'
import { isValidTwilioWebhook } from '@/lib/twilio-webhook'
import { recordTwilioEvent } from '@/packages/call-transcription/server'

async function signedSession(req: Request) {
  const url = new URL(req.url)
  const sessions = url.searchParams.getAll('sessionId')
  const baseUrl = serverConfig.app.url
  if (!baseUrl || sessions.length !== 1) return null
  const externalUrl = new URL('/api/call-transcription/events', baseUrl)
  externalUrl.search = url.search
  return (await isValidTwilioWebhook(req, externalUrl.toString()))
    ? sessions[0]
    : null
}

export async function POST(req: Request) {
  try {
    const sessionId = await signedSession(req)
    if (!sessionId) return new Response(null, { status: 403 })
    const form = await req.formData()
    const accepted = await recordTwilioEvent(sessionId, form)
    return new Response(null, { status: accepted ? 204 : 403 })
  } catch {
    console.error('Twilio transcription event unavailable')
    return new Response(null, { status: 503 })
  }
}
