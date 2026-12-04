import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { reconcileLeadPage } from '@/lib/lead-tracking'

export const runtime = 'nodejs'
export const maxDuration = 30

export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' }
  const session = await getSession()
  if (session?.role !== 'admin')
    return Response.json({ error: 'Forbidden' }, { status: 403, headers })
  if (!serverConfig.leadTracking.enabled)
    return Response.json(
      { error: 'Lead tracking disabled' },
      { status: 503, headers },
    )
  const input = z
    .object({ page: z.number().int().min(1).max(1000000) })
    .strict()
    .safeParse(await request.json().catch(() => null))
  if (!input.success)
    return Response.json({ error: 'Invalid page' }, { status: 400, headers })
  try {
    return Response.json(await reconcileLeadPage(input.data.page), {
      status: 202,
      headers,
    })
  } catch {
    return Response.json(
      { error: 'Lead reconciliation unavailable' },
      { status: 503, headers },
    )
  }
}
