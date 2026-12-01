import { NextResponse, type NextRequest } from 'next/server'

export async function proxy(request: NextRequest) {
  const mode = process.env.CUTOVER_MAINTENANCE
  if ([undefined, '', 'false'].includes(mode)) return NextResponse.next()
  const { maintenanceResponse, replayAuthorized } =
    await import('./lib/cutover/callbacks')
  if (mode !== 'true') return maintenanceResponse()
  if (replayAuthorized(request)) return NextResponse.next()
  const { captureProductionCallback } =
    await import('./lib/cutover/production-store')
  return captureProductionCallback(request)
}

// Include pages, server actions, API routes and cron. Database fences must also
// stop older deployments, in-flight requests and existing streams.
export const config = { matcher: '/:path*' }
