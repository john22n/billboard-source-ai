import { runProtectedCron } from '@/lib/cron-auth'
import { processLeadTracking } from '@/lib/lead-tracking'

export const runtime = 'nodejs'
export const maxDuration = 300
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  return runProtectedCron(request, processLeadTracking, {
    missingSecretError: 'Retry unavailable',
    failureError: 'Lead tracking unavailable',
  })
}
