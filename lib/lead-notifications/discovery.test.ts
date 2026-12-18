import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServerConfig } from '@/lib/config-core'
import { discoverLeadNotifications } from './discovery'

type DiscoveryDb = Parameters<typeof discoverLeadNotifications>[0]

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('pauses 5 minutes after completing a discovery sweep', async () => {
  const cutoff = new Date('2026-12-18T00:00:00.000Z')
  const now = new Date('2026-12-18T12:00:00.000Z')
  const claimed = {
    id: 1,
    cutoff,
    upperBound: now,
    windowStart: cutoff,
    page: 0,
    sweep: 0,
    completedAt: null,
    leaseToken: 'lease-1',
    leaseUntil: new Date(now.getTime() + 30_000),
    nextAttemptAt: now,
    apiCooldownUntil: null,
    failures: 0,
    lastReason: null,
  }
  const db = {
    insert: () => ({
      values: () => ({ onConflictDoNothing: async () => undefined }),
    }),
    update: () => ({
      set: () => ({
        where: () => ({ returning: async () => [claimed] }),
      }),
    }),
    select: () => ({
      from: () => ({
        where: async () => [{ until: null }],
      }),
    }),
    execute: async () => ({ rows: [{ id: 1 }] }),
  } as unknown as DiscoveryDb

  const config = createServerConfig({
    NUTSHELL_NOTIFICATIONS_ENABLED: 'true',
    LEAD_NOTIFICATIONS_DISCOVERY_ENABLED: 'true',
    LEAD_NOTIFICATIONS_LAUNCH_CUTOFF: cutoff.toISOString(),
    LEAD_NOTIFICATIONS_RECIPIENT_ALLOWLIST: '*',
    NUTSHELL_API_KEY: 'nutshell-test-key',
  })
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ leads: [] }))

  const result = await discoverLeadNotifications(db, config, fetcher)

  expect(fetcher).toHaveBeenCalledOnce()
  expect(result).toMatchObject({
    enabled: true,
    sweep: 1,
    completedAt: now.toISOString(),
    nextAttemptAt: new Date(now.getTime() + 300_000).toISOString(),
  })
})
