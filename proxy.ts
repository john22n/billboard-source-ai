import { NextResponse } from 'next/server'

export function proxy() {
  const mode = process.env.CUTOVER_MAINTENANCE
  if ([undefined, '', 'false'].includes(mode)) return NextResponse.next()
  return new Response('Temporarily unavailable during database maintenance.', {
    status: 503,
    headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' },
  })
}

export const config = { matcher: '/:path*' }
