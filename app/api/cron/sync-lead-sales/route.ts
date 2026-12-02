import { getDb } from '@/db'
import { nutshellLeads } from '@/db/schema'
import { serverConfig } from '@/lib/config'
import { secretsMatch } from '@/lib/lead-notifications/store'
import { syncNutshellLead } from '@/lib/nutshell-lead-sync'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 800

export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' }
  const secret = serverConfig.cron.secret
  if (!secret)
    return Response.json(
      { error: 'Sales sync unavailable' },
      { status: 503, headers },
    )
  if (
    !secretsMatch(
      request.headers.get('authorization') ?? '',
      `Bearer ${secret}`,
    )
  ) {
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers })
  }

  try {
    const credentials = Buffer.from(
      `sky@billboardsource.com:${serverConfig.nutshell.requireApiKey()}`,
    ).toString('base64')
    const deadline = Date.now() + 720_000
    const db = await getDb()
    // Refresh every tracked lead, including old and already-closed leads.
    // Oldest sync first lets an authorized retry prioritize unfinished work.
    const leads = await db
      .select({ id: nutshellLeads.nutshellLeadId })
      .from(nutshellLeads)
      .orderBy(nutshellLeads.syncedAt, nutshellLeads.id)
    let synced = 0
    let errors = 0
    let attempted = 0
    for (
      let offset = 0;
      offset < leads.length && Date.now() < deadline;
      offset += 10
    ) {
      const batch = leads.slice(offset, offset + 10)
      const results = await Promise.allSettled(
        batch.map((lead) => syncNutshellLead(lead.id, credentials)),
      )
      synced += results.filter((result) => result.status === 'fulfilled').length
      errors += results.filter((result) => result.status === 'rejected').length
      attempted += batch.length
    }
    const remaining = leads.length - attempted
    const complete = errors === 0 && remaining === 0
    if (!complete)
      console.error('Weekly lead sales sync incomplete', {
        synced,
        errors,
        remaining,
      })
    return Response.json(
      { synced, errors, remaining },
      { status: complete ? 200 : 503, headers },
    )
  } catch {
    console.error('Weekly lead sales sync unavailable')
    return Response.json(
      { error: 'Sales sync unavailable' },
      { status: 503, headers },
    )
  }
}
