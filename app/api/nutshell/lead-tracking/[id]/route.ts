import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { readTrackedLead } from '@/lib/lead-tracking'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const headers = { 'Cache-Control': 'no-store' }
  const session = await getSession()
  if (session?.role !== 'admin')
    return Response.json({ error: 'Forbidden' }, { status: 403, headers })
  const leadId = z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().max(2147483647))
    .safeParse((await context.params).id)
  if (!leadId.success)
    return Response.json({ error: 'Invalid lead ID' }, { status: 400, headers })
  try {
    const result = await readTrackedLead(leadId.data)
    if (!result.current)
      return Response.json(
        { error: 'Lead not tracked' },
        { status: 404, headers },
      )
    return Response.json(result, { headers })
  } catch {
    return Response.json(
      { error: 'Lead history unavailable' },
      { status: 503, headers },
    )
  }
}
