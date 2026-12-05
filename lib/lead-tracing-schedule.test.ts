import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'

const workers = vi.hoisted(() => ({
  run: vi.fn(async () => ({ state: 'idle' })),
}))
vi.mock('@/lib/lead-tracking', () => ({ processLeadTracking: workers.run }))
vi.mock('@/lib/lead-email-capture', () => ({
  processEmailCaptureBatch: workers.run,
}))
vi.mock('@/lib/lead-transcript-capture', () => ({
  processTranscriptCapture: workers.run,
}))
vi.mock('@/lib/config', () => ({
  serverConfig: { cron: { secret: 'schedule-test' } },
}))
import { GET as emails } from '../app/api/cron/capture-emails/route'
import { GET as outcomes } from '../app/api/cron/process-lead-tracking/route'
import { GET as transcripts } from '../app/api/cron/capture-transcripts/route'

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

it.each([
  ['winter before', '2026-12-07T04:59:59Z', false],
  ['winter start', '2026-12-07T05:00:00Z', true],
  ['winter end', '2026-12-07T05:59:59Z', true],
  ['winter midnight', '2026-12-07T06:00:00Z', false],
  ['summer before', '2026-07-06T03:59:59Z', false],
  ['summer start', '2026-07-06T04:00:00Z', true],
  ['summer midnight', '2026-07-06T05:00:00Z', false],
  ['wrong day', '2026-12-08T05:30:00Z', false],
])('protects background tracing at %s', async (_label, instant, allowed) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(instant))
  for (const handler of [emails, outcomes, transcripts]) {
    const response = await handler(
      new Request('https://example.test/cron', {
        headers: { authorization: 'Bearer schedule-test' },
      }),
    )
    expect(await response.json()).toEqual(
      allowed ? { state: 'idle' } : { state: 'skipped' },
    )
    expect(response.headers.get('cache-control')).toBe('no-store')
  }
  expect(workers.run).toHaveBeenCalledTimes(allowed ? 3 : 0)
})

it('schedules bounded tracing batches throughout both possible UTC Sunday-night hours', () => {
  const { crons } = JSON.parse(readFileSync('vercel.json', 'utf8'))
  for (const path of [
    '/api/cron/capture-emails',
    '/api/cron/process-lead-tracking',
    '/api/cron/capture-transcripts',
  ]) {
    expect(
      crons.find((cron: { path: string }) => cron.path === path)?.schedule,
    ).toBe('* 4,5 * * 1')
  }
})
