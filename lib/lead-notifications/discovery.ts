import { randomUUID } from 'node:crypto'
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { leadDiscoveryState as state } from '@/db/schema'
import type { ServerConfig } from '@/lib/config'
import { leadIdPattern } from './store'

type Database = Awaited<ReturnType<typeof import('@/db').getDb>>
type State = typeof state.$inferSelect

// Local safety budgets, NOT documented vendor quotas. One page per invocation.
const PAGE_SIZE = 100
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const LEASE_MS = 30_000
const REQUEST_MS = 5_000
const SWEEP_PAUSE_MS = 300_000
const pageSchema = z.object({
  leads: z
    .array(z.object({ id: z.string().regex(leadIdPattern) }))
    .max(PAGE_SIZE),
})

function status(row: State, reason: string | null = row.lastReason) {
  // No vendor payload, identities, secrets, URLs or raw errors in diagnostics.
  return {
    enabled: true,
    reason,
    cutoff: row.cutoff.toISOString(),
    upperBound: row.upperBound.toISOString(),
    windowStart: row.windowStart.toISOString(),
    page: row.page,
    sweep: row.sweep,
    completedAt: row.completedAt?.toISOString() ?? null,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    apiCooldownUntil: row.apiCooldownUntil?.toISOString() ?? null,
    failures: row.failures,
  }
}

function retryAt(value: string | null, fallback: number) {
  if (!value) return fallback
  const text = value.trim()
  // Date.parse also accepts bare/negative numbers as calendar years. Accept
  // only delta-seconds or the three HTTP-date wire formats, not those guesses.
  const httpDate =
    /^(?:[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/
  if (!/^\d+$/.test(text) && !httpDate.test(text)) return fallback
  const millis = /^\d+$/.test(text)
    ? Date.now() + Number(text) * 1000
    : Date.parse(text)
  return Number.isFinite(millis) && millis <= 8.64e15
    ? Math.max(fallback, millis)
    : fallback
}

async function claimDiscovery(db: Database, cutoff: Date) {
  const now = new Date()
  await db
    .insert(state)
    .values({ cutoff, windowStart: cutoff, upperBound: now })
    .onConflictDoNothing()
  const token = randomUUID()
  const [claimed] = await db
    .update(state)
    .set({
      leaseToken: token,
      leaseUntil: new Date(Date.now() + LEASE_MS),
      // Capture the next sweep bound once, before any network request.
      upperBound: sql`case when ${state.completedAt} is not null then ${now} else ${state.upperBound} end`,
      windowStart: sql`case when ${state.completedAt} is not null then ${state.cutoff} else ${state.windowStart} end`,
      page: sql`case when ${state.completedAt} is not null then 0 else ${state.page} end`,
      completedAt: null,
    })
    .where(
      and(
        eq(state.id, 1),
        eq(state.cutoff, cutoff),
        lte(state.nextAttemptAt, sql`now()`),
        or(
          isNull(state.apiCooldownUntil),
          lte(state.apiCooldownUntil, sql`now()`),
        ),
        or(isNull(state.leaseUntil), lte(state.leaseUntil, sql`now()`)),
      ),
    )
    .returning()
  return claimed
}

async function idleStatus(db: Database, cutoff: Date) {
  const [current] = await db.select().from(state).where(eq(state.id, 1))
  if (current.cutoff.getTime() !== cutoff.getTime())
    return status(current, 'cutoff_changed')
  if (current.leaseUntil && current.leaseUntil > new Date())
    return status(current, 'leased')
  if (current.apiCooldownUntil && current.apiCooldownUntil > new Date())
    return status(current, 'api_cooldown')
  return status(current, current.lastReason ?? 'waiting')
}

/** Shared by listing and discovery-origin hydration, including every history
 * page. Scan progress pauses are separate from vendor throttle cooldowns.
 * Check before IO; already in-flight requests cannot be recalled. Never clear
 * this timestamp on success or let a stale worker shorten a newer cooldown.
 */
export function recoveryFetch(
  db: Database,
  fetcher: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const [current] = await db
      .select({ until: state.apiCooldownUntil })
      .from(state)
      .where(eq(state.id, 1))
    if (current?.until && current.until > new Date())
      throw new Error('api_cooldown')
    const response = await fetcher(input, init)
    if (response.status === 429 || response.status === 503) {
      const until = new Date(
        retryAt(response.headers.get('retry-after'), Date.now() + 60_000),
      )
      // One atomic monotonic update, compatible with Neon HTTP. Deliberately
      // not lease-fenced: even a stale worker observed a real vendor throttle.
      await db
        .update(state)
        .set({
          apiCooldownUntil: sql`greatest(${state.apiCooldownUntil}, ${until.toISOString()}::timestamptz)`,
        })
        .where(eq(state.id, 1))
    }
    return response
  }
}

class DiscoveryFailure extends Error {
  constructor(
    readonly reason: string,
    readonly retryAfter: string | null = null,
  ) {
    super(reason)
  }
}

async function fetchPage(
  claimed: State,
  end: Date,
  config: ServerConfig,
  fetcher: typeof fetch,
) {
  const url = new URL('https://app.nutshell.com/rest/leads')
  url.searchParams.set(
    'filter[createdTime]',
    `${claimed.windowStart.toISOString()} TO ${end.toISOString()}`,
  )
  url.searchParams.set('page[page]', String(claimed.page))
  url.searchParams.set('page[limit]', String(PAGE_SIZE))
  url.searchParams.set('sort', 'age')
  const response = await fetcher(url.toString(), {
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.leadNotifications.integrationEmail}:${config.nutshell.requireApiKey()}`).toString('base64')}`,
    },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_MS),
  })
  if (!response.ok)
    throw new DiscoveryFailure(
      response.status === 429 ? 'rate_limited' : 'rest_unavailable',
      response.status === 429 || response.status === 503
        ? response.headers.get('retry-after')
        : null,
    )
  try {
    const page = pageSchema.parse(await response.json())
    if (new Set(page.leads.map((lead) => lead.id)).size !== page.leads.length)
      throw new Error('Duplicate page identities')
    return page
  } catch {
    throw new DiscoveryFailure('malformed_page')
  }
}

async function commitPage(
  db: Database,
  claimed: State,
  end: Date,
  page: z.infer<typeof pageSchema>,
  fence: ReturnType<typeof and>,
) {
  const updated: State = {
    ...claimed,
    page: claimed.page + 1,
    completedAt: null,
    leaseToken: null,
    leaseUntil: null,
    failures: 0,
    lastReason: null,
    nextAttemptAt: new Date(),
  }
  if (page.leads.length < PAGE_SIZE) {
    updated.page = 0
    if (end.getTime() === claimed.upperBound.getTime()) {
      updated.sweep++
      updated.completedAt = new Date()
      updated.nextAttemptAt = new Date(Date.now() + SWEEP_PAUSE_MS)
    } else {
      updated.windowStart = end
    }
  }
  // A single atomic statement works on both PostgreSQL and Neon HTTP (which
  // has no interactive transactions). No locks are held during network IO.
  const committed = await db.execute(sql`
      WITH checkpoint AS (
        UPDATE lead_discovery_state SET
          page = ${updated.page}, window_start = ${updated.windowStart.toISOString()}::timestamptz,
          sweep = ${updated.sweep}, completed_at = ${updated.completedAt?.toISOString() ?? null}::timestamptz,
          lease_token = NULL, lease_until = NULL, failures = 0, last_reason = NULL,
          next_attempt_at = ${updated.nextAttemptAt.toISOString()}::timestamptz
        WHERE ${fence} RETURNING id
      ), enqueued AS (
        INSERT INTO nutshell_webhook_inbox (event_id, lead_id, origin)
        SELECT 'recovery:v1:' || candidate.id, candidate.id, 'discovery'
        FROM jsonb_to_recordset(${JSON.stringify(page.leads)}::jsonb) AS candidate(id text)
        CROSS JOIN checkpoint
        ON CONFLICT DO NOTHING RETURNING id
      ) SELECT id FROM checkpoint
    `)
  return committed.rows.length
    ? status(updated)
    : { enabled: true, reason: 'lease_lost' }
}

/** Best-effort repeated creation-window sweeps. Short pages end a window;
 * offset pagination is not a vendor guarantee of stability or completeness.
 * The singleton cutoff is frozen. Configuration drift pauses discovery rather
 * than silently rewinding before launch or skipping outstanding windows.
 */
export async function discoverLeadNotifications(
  db: Database,
  config: ServerConfig,
  fetcher: typeof fetch = fetch,
) {
  const settings = config.leadNotifications
  const cutoff = settings.launchCutoff
  if (!settings.discoveryEnabled || !cutoff) return { enabled: false }
  if (cutoff >= new Date()) return { enabled: true, reason: 'cutoff_in_future' }
  const claimed = await claimDiscovery(db, cutoff)
  if (!claimed) return idleStatus(db, cutoff)
  const fence = and(
    eq(state.id, 1),
    eq(state.leaseToken, claimed.leaseToken!),
    gt(state.leaseUntil, sql`now()`),
  )
  const end = new Date(
    Math.min(
      claimed.windowStart.getTime() + WINDOW_MS,
      claimed.upperBound.getTime(),
    ),
  )
  let reason = 'rest_unavailable'
  let nextAttempt =
    Date.now() + Math.min(900_000, 60_000 * 2 ** Math.min(claimed.failures, 4))
  try {
    const page = await fetchPage(
      claimed,
      end,
      config,
      recoveryFetch(db, fetcher),
    )
    reason = 'checkpoint_unavailable'
    return await commitPage(db, claimed, end, page, fence)
  } catch (error) {
    if (error instanceof DiscoveryFailure) {
      reason = error.reason
      nextAttempt = retryAt(error.retryAfter, nextAttempt)
    }
    const [failed] = await db
      .update(state)
      .set({
        leaseToken: null,
        leaseUntil: null,
        failures: claimed.failures + 1,
        lastReason: reason,
        nextAttemptAt: new Date(nextAttempt),
      })
      .where(fence)
      .returning()
    return failed ? status(failed) : { enabled: true, reason: 'lease_lost' }
  }
}
