import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { createCloudSqlPool } from './cloud-sql'

const require = createRequire(import.meta.url)
const dist = resolve(
  dirname(require.resolve('@google-cloud/cloud-sql-connector')),
  '..',
)

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('keeps an initialized pool idle without background renewal before its first checkout', async () => {
  // Keep the installed connector scheduler and readiness implementation. Only
  // Google API responses are synthetic; no socket or live credentials are used.
  const { SQLAdminFetcher } = await import(
    pathToFileURL(resolve(dist, 'mjs', 'sqladmin-fetcher.js')).href
  )
  vi.useFakeTimers()
  const metadata = vi
    .spyOn(SQLAdminFetcher.prototype, 'getInstanceMetadata')
    .mockResolvedValue({
      ipAddresses: { public: '127.0.0.1' },
      serverCaCert: { cert: 'synthetic-ca' },
    })
  vi.spyOn(
    SQLAdminFetcher.prototype,
    'getEphemeralCertificate',
  ).mockImplementation(async () => ({
    cert: 'synthetic-certificate',
    expirationTime: new Date(Date.now() + 3600000).toISOString(),
  }))
  const resource = await createCloudSqlPool({
    instanceConnectionName: 'test:region:instance',
    user: 'synthetic-user',
    database: 'synthetic-database',
    federation: {
      audience:
        '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/test',
      serviceAccountEmail: 'synthetic@test.iam.gserviceaccount.com',
      projectId: 'synthetic-project',
      ownerId: 'synthetic-owner',
      environment: 'production',
      environmentId: null,
    },
  })
  try {
    expect(metadata).toHaveBeenCalledTimes(1)
    // No checkout has occurred to switch the connector to on-demand mode.
    // Renewal must already be disabled before the initial deadline expires.
    await vi.advanceTimersByTimeAsync(3600000)
    expect(metadata).toHaveBeenCalledTimes(1)
    expect(resource.pool.totalCount).toBe(0)
  } finally {
    await resource.close()
  }
})
