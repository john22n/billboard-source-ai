import { runProtectedCron } from '@/lib/cron-auth'
import { processHistoricalLeads } from '@/scripts/historical-lead-schedule'

export const runtime = 'nodejs'
export const maxDuration = 300
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  return runProtectedCron(request, processHistoricalLeads, {
    missingSecretError: 'Backfill unavailable',
    failureError: 'Historical enrollment unavailable',
  })
}
