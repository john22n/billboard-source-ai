import { serverConfig } from '@/lib/config'
import { processTranscriptCapture } from '@/lib/lead-transcript-capture'
import { secretsMatch } from '@/lib/lead-notifications/store'

export const runtime = 'nodejs'
export const maxDuration = 60
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' }
  const secret = serverConfig.cron.secret
  if (
    !secret ||
    !secretsMatch(
      request.headers.get('authorization') ?? '',
      `Bearer ${secret}`,
    )
  )
    return Response.json(
      { error: secret ? 'Unauthorized' : 'Capture unavailable' },
      { status: secret ? 401 : 503, headers },
    )
  try {
    return Response.json(await processTranscriptCapture(), { headers })
  } catch {
    return Response.json(
      { error: 'Transcript capture unavailable' },
      { status: 503, headers },
    )
  }
}
