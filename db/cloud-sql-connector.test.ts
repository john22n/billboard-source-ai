import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const dist = resolve(
  dirname(require.resolve('@google-cloud/cloud-sql-connector')),
  '..',
)

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it.each(['cjs', 'mjs'])(
  '%s rejects stale streams and failed renewal, then recovers after throttled refresh',
  async (build) => {
    // Exercise the installed patched distributions, not a mock Connector. Only
    // Google's API boundary is replaced; cache, scheduler, and readiness are real.
    const load = (file: string) =>
      import(pathToFileURL(resolve(dist, build, file)).href)
    const { Connector } = await load('connector.js')
    const { SQLAdminFetcher } = await load('sqladmin-fetcher.js')
    vi.useFakeTimers()
    const start = Date.now()
    let denied = false
    let announceCertificate!: () => void
    let certificate = new Promise<void>((resolve) => {
      announceCertificate = resolve
    })
    vi.spyOn(
      SQLAdminFetcher.prototype,
      'getInstanceMetadata',
    ).mockImplementation(async () => {
      if (denied)
        throw Object.assign(new Error('provider denied'), { code: '403' })
      return {
        ipAddresses: { public: '127.0.0.1' },
        serverCaCert: { cert: 'unused-test-ca' },
      }
    })
    vi.spyOn(
      SQLAdminFetcher.prototype,
      'getEphemeralCertificate',
    ).mockImplementation(async () => {
      announceCertificate()
      return {
        cert: 'unused-test-certificate',
        expirationTime: new Date(Date.now() + 3600000).toISOString(),
      }
    })
    const connector = new Connector()
    const options = {
      instanceConnectionName: 'test:region:instance',
      authType: 'PASSWORD',
      ipType: 'PUBLIC',
    }
    try {
      const driver = await connector.getReadyOptions(options)
      // Advance wall time without running the scheduled renewal, as after freeze.
      vi.setSystemTime(start + 3600000 - 30000)
      expect(() => driver.stream()).toThrow(
        'Connector credentials are not ready',
      )
      denied = true
      const rejected = expect(
        connector.getReadyOptions(options),
      ).rejects.toMatchObject({ code: '403' })
      await vi.advanceTimersByTimeAsync(1)
      await rejected
      await expect(connector.getReadyOptions(options)).rejects.toMatchObject({
        code: '403',
      })
      denied = false
      certificate = new Promise<void>((resolve) => {
        announceCertificate = resolve
      })
      // The failed refresh's replacement remains subject to the real 30s throttle.
      await vi.advanceTimersByTimeAsync(29998)
      await expect(connector.getReadyOptions(options)).rejects.toMatchObject({
        code: '403',
      })
      await vi.advanceTimersByTimeAsync(2)
      await certificate
      await vi.advanceTimersByTimeAsync(0)
      const recovered = await connector.getReadyOptions(options)
      expect(recovered.stream).toBeTypeOf('function')
      // The recovered factory also checks freshness at use, not just acquisition.
      vi.setSystemTime(Date.now() + 3600000 - 30000)
      expect(() => recovered.stream()).toThrow(
        'Connector credentials are not ready',
      )
    } finally {
      connector.close()
    }
  },
  15000,
)
