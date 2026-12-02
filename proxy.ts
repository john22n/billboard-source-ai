import { NextResponse } from 'next/server'

export function proxy() {
  const mode = process.env.CUTOVER_MAINTENANCE
  if ([undefined, '', 'false'].includes(mode)) return NextResponse.next()
  // Planned after-hours interruption: do not acknowledge or buffer callbacks.
  return new Response('Temporarily unavailable during database maintenance.', {
    status: 503,
    headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' },
  })
}

// Include pages, server actions, API routes and cron. Database fences must also
// stop older deployments, in-flight requests and existing streams.
export const config = { matcher: '/:path*' }
