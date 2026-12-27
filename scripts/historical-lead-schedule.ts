import { writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { HistoricalLeadError } from './historical-lead-candidates'

const dayMs = 86_400_000
const maxDays = 30

export const dailySchedule = z.strictObject({
  status: z.enum(['scheduled', 'paused', 'completed', 'expired']),
  days: z.array(z.iso.date()).max(maxDays),
})

export async function reserveDailyBatch(
  schedule: z.infer<typeof dailySchedule>,
  approvedAt: string | null,
  accountPath: string,
) {
  if (schedule.status !== 'scheduled') return null
  const start = Date.parse(z.iso.datetime().parse(approvedAt))
  const now = Date.now()
  if (now < start) throw new HistoricalLeadError('approval_expired')
  const end = start + maxDays * dayMs
  if (now >= end || schedule.days.length >= maxDays) {
    schedule.status = 'expired'
    return null
  }
  const day = new Date(now).toISOString().slice(0, 10)
  if (day <= (schedule.days.at(-1) ?? '')) return null
  try {
    await writeFile(`${accountPath}.${day}.daily`, '', {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST')
      return null
    throw error
  }
  schedule.days.push(day)
  return Math.min(end, Date.parse(day) + dayMs)
}
