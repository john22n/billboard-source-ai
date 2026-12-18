import { getSession } from '@/lib/auth'
import { recordRejectedAttempt } from '@/lib/call-attempt-outcomes'

export async function POST() {
  const session = await getSession()
  if (!session?.userId) {
    return new Response('Unauthorized', { status: 401 })
  }

  await recordRejectedAttempt({ userId: session.userId })

  return new Response(null, { status: 204 })
}
