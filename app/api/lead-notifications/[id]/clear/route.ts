import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { clearNotification, isLeadId } from '@/lib/lead-notifications/store'

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const headers = { 'Cache-Control': 'private, no-store' }
  try {
    const session = await getSession()
    if (!session)
      return Response.json({ error: 'Unauthorized' }, { status: 401, headers })
    const { id } = await context.params
    if (!serverConfig.leadNotifications.inboxEnabled || !isLeadId(id))
      return Response.json({ error: 'Not found' }, { status: 404, headers })
    if (!(await clearNotification(id, session.userId)))
      return Response.json({ error: 'Not found' }, { status: 404, headers })
    return Response.json({ success: true }, { headers })
  } catch {
    return Response.json(
      { error: 'Notifications unavailable' },
      { status: 503, headers },
    )
  }
}
