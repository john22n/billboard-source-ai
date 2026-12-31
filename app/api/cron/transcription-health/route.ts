import { serverConfig } from '@/lib/config'
import { secretsMatch } from '@/lib/lead-notifications/store'
import { monitorTwilioSessions } from '@/packages/call-transcription/operations'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' }
  const secret = serverConfig.cron.secret
  if (!secret) return new Response(null, { status: 503, headers })
  if (
    !secretsMatch(
      request.headers.get('authorization') ?? '',
      `Bearer ${secret}`,
    )
  )
    return new Response(null, { status: 401, headers })
  try {
    const report = await monitorTwilioSessions()
    if (report.alerts.length) console.warn('transcription-health', report)
    else console.info('transcription-health', report)
    return Response.json(report, { headers })
  } catch {
    console.error('transcription-health unavailable')
    return Response.json({ error: 'Unavailable' }, { status: 503, headers })
  }
}
