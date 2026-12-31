import { getSession } from '@/lib/auth'
import { readTwilioSnapshot } from '@/packages/call-transcription/server'

const headers = { 'Cache-Control': 'private, no-store' }

function snapshotResponse(
  snapshot: Awaited<ReturnType<typeof readTwilioSnapshot>>,
) {
  if (!snapshot) return new Response(null, { status: 404, headers })
  if (snapshot === 'unchanged')
    return new Response(null, { status: 204, headers })
  return Response.json(snapshot, { headers })
}

export async function GET(req: Request) {
  try {
    const owner = await getSession()
    if (!owner) return new Response(null, { status: 401, headers })
    const query = new URL(req.url).searchParams
    const sessionId = query.get('sessionId')
    if (!sessionId) return new Response(null, { status: 400, headers })
    const snapshot = await readTwilioSnapshot(
      sessionId,
      owner.userId,
      query.get('after'),
    )
    return snapshotResponse(snapshot)
  } catch {
    return new Response(null, { status: 503, headers })
  }
}
