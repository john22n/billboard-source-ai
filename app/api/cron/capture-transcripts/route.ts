import { runProtectedCron } from '@/lib/cron-auth'
import { processTranscriptCapture } from '@/lib/lead-transcript-capture'

export const runtime = 'nodejs'
export const maxDuration = 60
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  return runProtectedCron(request, () => processTranscriptCapture(), {
    missingSecretError: 'Capture unavailable',
    failureError: 'Transcript capture unavailable',
  })
}
