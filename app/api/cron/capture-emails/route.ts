import { runProtectedCron } from '@/lib/cron-auth'
import { processEmailCaptureBatch } from '@/lib/lead-email-capture'

export const runtime = 'nodejs'
export const maxDuration = 60
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  return runProtectedCron(request, () => processEmailCaptureBatch(), {
    missingSecretError: 'Capture unavailable',
    failureError: 'Email capture unavailable',
  })
}
