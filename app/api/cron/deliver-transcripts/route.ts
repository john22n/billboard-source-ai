import { serverConfig } from '@/lib/config'
import { secretsMatch } from '@/lib/lead-notifications/store'
import { deliverTranscripts } from '@/packages/call-transcription/delivery'

export const maxDuration = 60

export async function GET(request: Request) {
  const secret = serverConfig.cron.secret
  if (
    !secret ||
    !secretsMatch(
      request.headers.get('authorization') ?? '',
      `Bearer ${secret}`,
    )
  )
    return new Response(null, { status: 401 })
  try {
    return Response.json(await deliverTranscripts(), {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch {
    return new Response(null, { status: 503 })
  }
}
