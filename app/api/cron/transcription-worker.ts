import { serverConfig } from '@/lib/config'
import { secretsMatch } from '@/lib/lead-notifications/store'
export async function runTranscriptionWorker(
  request: Request,
  work: () => Promise<{ processed: number }>,
) {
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
    return Response.json(await work(), {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch {
    return new Response(null, { status: 503 })
  }
}
