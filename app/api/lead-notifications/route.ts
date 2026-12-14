import { getSession } from '@/lib/auth'
import { serverConfig } from '@/lib/config'
import { listNotifications } from '@/lib/lead-notifications/store'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'private, no-store' }
  try {
    const session = await getSession()
    if (!session)
      return Response.json({ error: 'Unauthorized' }, { status: 401, headers })
    const notifications = serverConfig.leadNotifications.inboxEnabled
      ? await listNotifications(session.userId)
      : []
    return Response.json(
      {
        notifications,
        userId: session.userId,
        serverTime: new Date().toISOString(),
        transport: serverConfig.leadNotifications.canStream(
          session.email,
          new URL(request.url).searchParams.get('leadSsePrototype') === 'true',
        )
          ? 'sse'
          : 'polling',
      },
      { headers },
    )
  } catch {
    return Response.json(
      { error: 'Notifications unavailable' },
      { status: 503, headers },
    )
  }
}
