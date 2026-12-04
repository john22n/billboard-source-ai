import { serverConfig } from '@/lib/config'
import { processLeadTracking } from '@/lib/lead-tracking'
import { secretsMatch } from '@/lib/lead-notifications/store'

export const runtime = 'nodejs'
export const maxDuration = 60
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' }
  const secret = serverConfig.cron.secret
  if (!secret)
    return Response.json(
      { error: 'Retry unavailable' },
      { status: 503, headers },
    )
  if (
    !secretsMatch(
      request.headers.get('authorization') ?? '',
      `Bearer ${secret}`,
    )
  )
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers })
  try {
    return Response.json(await processLeadTracking(true), { headers })
  } catch {
    return Response.json(
      { error: 'Lead tracking unavailable' },
      { status: 503, headers },
    )
  }
}
