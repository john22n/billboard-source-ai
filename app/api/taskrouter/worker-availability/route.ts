import twilio from 'twilio'
import { getDb } from '@/db'
import { user } from '@/db/schema'
import { getSession } from '@/lib/auth'
import {
  configErrorResponseBody,
  isMissingConfig,
  serverConfig,
} from '@/lib/config'

const COMPLETED_DAYS_LOOKBACK = 28
const TIME_ZONE = 'America/Chicago'

const CACHE_TTL_MS = 24 * 60 * 60 * 1000
let cachedResponse: { data: unknown; fetchedAt: number } | null = null

function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const dateFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const parts = Object.fromEntries(
    dateFormatter.formatToParts(date).map((part) => [part.type, part.value]),
  ) as Record<string, string>
  const localTimeAsUtcMs = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  )
  return localTimeAsUtcMs - date.getTime()
}

function localDateParts(date: Date, timeZone: string) {
  const dateFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const parts = Object.fromEntries(
    dateFormatter.formatToParts(date).map((part) => [part.type, part.value]),
  ) as Record<string, string>
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
  }
}

function zonedMidnightUtc(
  year: number,
  month: number,
  day: number,
  timeZone: string,
): Date {
  const midnightAsUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0)
  const zoneOffsetMs = timeZoneOffsetMs(new Date(midnightAsUtcMs), timeZone)
  return new Date(midnightAsUtcMs - zoneOffsetMs)
}

function buildWorkdayWindows() {
  const today = localDateParts(new Date(), TIME_ZONE)
  const todayMidnight = zonedMidnightUtc(
    today.year,
    today.month,
    today.day,
    TIME_ZONE,
  )

  const windows: { start: Date; end: Date; isWeekday: boolean }[] = []

  for (let daysAgo = 1; daysAgo <= COMPLETED_DAYS_LOOKBACK; daysAgo++) {
    const approximateDay = new Date(
      todayMidnight.getTime() - daysAgo * 24 * 60 * 60 * 1000,
    )
    const parts = localDateParts(approximateDay, TIME_ZONE)
    const start = zonedMidnightUtc(
      parts.year,
      parts.month,
      parts.day,
      TIME_ZONE,
    )
    const nextDay = new Date(start.getTime() + 24 * 60 * 60 * 1000)
    const end = zonedMidnightUtc(
      localDateParts(nextDay, TIME_ZONE).year,
      localDateParts(nextDay, TIME_ZONE).month,
      localDateParts(nextDay, TIME_ZONE).day,
      TIME_ZONE,
    )

    const weekday = new Intl.DateTimeFormat('en-US', {
      timeZone: TIME_ZONE,
      weekday: 'short',
    }).format(start)
    const isWeekday = !(weekday === 'Sat' || weekday === 'Sun')

    windows.push({ start, end, isWeekday })
  }

  return windows
}

async function fetchAvailability() {
  const { accountSid, authToken } =
    serverConfig.twilio.requireAccountCredentials()
  const workspaceSid = serverConfig.taskRouter.requireWorkspaceSid()
  const client = twilio(accountSid, authToken)

  const db = await getDb()
  const dbUsers = await db.select({ id: user.id, email: user.email }).from(user)

  const emailToUserId: Record<string, string> = {}
  for (const u of dbUsers) {
    emailToUserId[u.email.toLowerCase()] = u.id
  }

  const twilioWorkers = await client.taskrouter.v1
    .workspaces(workspaceSid)
    .workers.list()

  console.log(`📊 Found ${twilioWorkers.length} TaskRouter workers`)

  const windows = buildWorkdayWindows()
  const weekdayWindows = windows.filter((w) => w.isWeekday)
  const workdayCount = weekdayWindows.length

  const results = await Promise.allSettled(
    twilioWorkers.map(async (worker) => {
      const perDaySeconds = await Promise.all(
        weekdayWindows.map(async (win) => {
          const stats = await client.taskrouter.v1
            .workspaces(workspaceSid)
            .workers(worker.sid)
            .statistics()
            .fetch({ startDate: win.start, endDate: win.end })

          const cumulative = stats.cumulative as Record<string, unknown>
          const activityDurations = cumulative?.activity_durations as
            | Array<{ friendly_name: string; total: number }>
            | undefined

          const availableEntry = activityDurations?.find(
            (entry) => entry.friendly_name.toLowerCase() === 'available',
          )
          return availableEntry?.total ?? 0
        }),
      )

      const totalWorkdaySeconds = perDaySeconds.reduce((a, b) => a + b, 0)
      const totalWorkdayHours =
        Math.round((totalWorkdaySeconds / 3600) * 10) / 10
      const avgWorkdayHours =
        workdayCount > 0
          ? Math.round((totalWorkdaySeconds / workdayCount / 3600) * 10) / 10
          : 0

      const userId = emailToUserId[worker.friendlyName.toLowerCase()]

      return {
        userId,
        workerEmail: worker.friendlyName,
        workerSid: worker.sid,
        avgWorkdayHours,
        totalWorkdayHours,
      }
    }),
  )

  const availability: Record<
    string,
    {
      avgWorkdayHours: number
      totalWorkdayHours: number
      avgDailyHours: number
    }
  > = {}

  let errorCount = 0

  for (const result of results) {
    if (result.status === 'fulfilled') {
      const { userId, avgWorkdayHours, totalWorkdayHours } = result.value
      if (userId) {
        availability[userId] = {
          avgWorkdayHours,
          totalWorkdayHours,
          avgDailyHours: avgWorkdayHours,
        }
      }
    } else {
      console.error('❌ Worker stats fetch failed')
      errorCount++
    }
  }

  console.log(
    `📊 Returning Average Workday Hours for ${Object.keys(availability).length}/${twilioWorkers.length} workers (${workdayCount} weekdays)`,
  )

  return {
    availability,
    periodDays: COMPLETED_DAYS_LOOKBACK,
    workdayCount,
    failedWorkers: errorCount,
  }
}

export async function GET() {
  try {
    const session = await getSession()
    if (!session) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    if (session.role !== 'admin') {
      return Response.json({ error: 'Forbidden' }, { status: 403 })
    }

    if (
      cachedResponse &&
      Date.now() - cachedResponse.fetchedAt < CACHE_TTL_MS
    ) {
      console.log('📊 Returning cached worker availability')
      return Response.json(cachedResponse.data)
    }

    const data = await fetchAvailability()
    cachedResponse = { data, fetchedAt: Date.now() }

    return Response.json(data)
  } catch (error) {
    if (isMissingConfig(error)) {
      return Response.json(configErrorResponseBody(error), { status: 500 })
    }
    console.error('❌ Worker availability request failed')
    return Response.json({ error: 'Internal error' }, { status: 500 })
  }
}
