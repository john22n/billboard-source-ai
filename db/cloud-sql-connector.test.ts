import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { getVercelOidcToken } from '@vercel/oidc'
import { afterEach, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const dist = resolve(
  dirname(require.resolve('@google-cloud/cloud-sql-connector')),
  '..',
)
const requestContextSymbol = Symbol.for('@vercel/request-context')

function syntheticOidcToken(expiresAtSeconds: number) {
  return [
    'e30',
    Buffer.from(JSON.stringify({ exp: expiresAtSeconds })).toString(
      'base64url',
    ),
    'synthetic',
  ].join('.')
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  delete (globalThis as Record<symbol, unknown>)[requestContextSymbol]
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
    let metadataCalls = 0
    let announceCertificate!: () => void
    let certificate = new Promise<void>((resolve) => {
      announceCertificate = resolve
    })
    vi.spyOn(
      SQLAdminFetcher.prototype,
      'getInstanceMetadata',
    ).mockImplementation(async () => {
      metadataCalls++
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
      expect(metadataCalls).toBe(1)
      // Advance wall time without running timers, as after container freeze.
      vi.setSystemTime(start + 3600000 - 30000)
      expect(() => driver.stream()).toThrow(
        'Connector credentials are not ready',
      )
      denied = true
      await expect(connector.getReadyOptions(options)).rejects.toMatchObject({
        code: '403',
      })
      expect(metadataCalls).toBe(2)
      await expect(connector.getReadyOptions(options)).rejects.toMatchObject({
        code: '403',
      })
      expect(metadataCalls).toBe(2)
      denied = false
      certificate = new Promise<void>((resolve) => {
        announceCertificate = resolve
      })
      // Failed renewal stays throttled for 30s without calling Google again.
      vi.setSystemTime(Date.now() + 29998)
      await expect(connector.getReadyOptions(options)).rejects.toMatchObject({
        code: '403',
      })
      expect(metadataCalls).toBe(2)
      // Once the throttle window passes (even across a freeze), the next
      // caller recovers on demand.
      vi.setSystemTime(Date.now() + 2)
      const recovered = await connector.getReadyOptions(options)
      await certificate
      expect(metadataCalls).toBe(3)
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

it.each(['cjs', 'mjs'])(
  '%s renews under the active request context and recovers after a stale background OIDC failure',
  async (build) => {
    vi.stubEnv('VERCEL_OIDC_TOKEN', '')
    vi.stubEnv('VERCEL_OIDC_TOKEN_FILE', '')
    vi.stubEnv('VERCEL_PROJECT_ID', '')
    vi.stubEnv('VERCEL_TEAM_ID', '')
    const load = (file: string) =>
      import(pathToFileURL(resolve(dist, build, file)).href)
    const { Connector } = await load('connector.js')
    const { SQLAdminFetcher } = await load('sqladmin-fetcher.js')
    vi.useFakeTimers()
    const contexts = new AsyncLocalStorage<{
      label: string
      headers: Record<string, string>
    }>()
    ;(globalThis as Record<symbol, unknown>)[requestContextSymbol] = {
      get: () => contexts.getStore(),
    }
    const observed: Array<{
      context: string | undefined
      outcome: string
    }> = []
    vi.spyOn(
      SQLAdminFetcher.prototype,
      'getInstanceMetadata',
    ).mockImplementation(async () => {
      const label = contexts.getStore()?.label
      try {
        await getVercelOidcToken()
        observed.push({ context: label, outcome: 'ok' })
      } catch (error) {
        observed.push({
          context: label,
          outcome: error instanceof Error ? error.name : 'unknown',
        })
        throw error
      }
      return {
        ipAddresses: { public: '127.0.0.1' },
        serverCaCert: { cert: 'unused-test-ca' },
      }
    })
    vi.spyOn(
      SQLAdminFetcher.prototype,
      'getEphemeralCertificate',
    ).mockImplementation(async () => ({
      cert: 'unused-test-certificate',
      expirationTime: new Date(Date.now() + 3600000).toISOString(),
    }))
    const options = {
      instanceConnectionName: 'test:region:instance',
      authType: 'PASSWORD',
      ipType: 'PUBLIC',
    }
    const requestContext = (label: string, ttlSeconds: number) => ({
      label,
      headers: {
        'x-vercel-oidc-token': syntheticOidcToken(
          Math.floor(Date.now() / 1000) + ttlSeconds,
        ),
      },
    })

    // Scenario A: after cold start + first ready checkout, no background timer
    // replays request-1's expired OIDC token; request-2 renews with its own.
    const steady = new Connector()
    try {
      await contexts.run(requestContext('request-1', 1800), async () => {
        await steady.getOptions(options)
        await steady.getReadyOptions(options)
      })
      await vi.advanceTimersByTimeAsync(3600000)
      expect(observed).toEqual([{ context: 'request-1', outcome: 'ok' }])
      const driver = await contexts.run(
        requestContext('request-2', 3600),
        async () => steady.getReadyOptions(options),
      )
      expect(driver.stream).toBeTypeOf('function')
      expect(observed).toEqual([
        { context: 'request-1', outcome: 'ok' },
        { context: 'request-2', outcome: 'ok' },
      ])
    } finally {
      steady.close()
    }

    // Scenario B: use real Node timers so setTimeout propagates AsyncLocalStorage
    // exactly as in production. Even if an initial getOptions() background timer
    // fires with cold-init's expired OIDC token before the first getReadyOptions
    // call, a fresh request recovers immediately under its own context.
    vi.useRealTimers()
    observed.length = 0
    let backgroundFailure!: () => void
    const backgroundFailed = new Promise<void>((resolve) => {
      backgroundFailure = resolve
    })
    let certCalls = 0
    vi.spyOn(
      SQLAdminFetcher.prototype,
      'getInstanceMetadata',
    ).mockImplementation(async () => {
      const label = contexts.getStore()?.label
      try {
        await getVercelOidcToken()
        observed.push({ context: label, outcome: 'ok' })
      } catch (error) {
        observed.push({
          context: label,
          outcome: error instanceof Error ? error.name : 'unknown',
        })
        backgroundFailure()
        throw error
      }
      return {
        ipAddresses: { public: '127.0.0.1' },
        serverCaCert: { cert: 'unused-test-ca' },
      }
    })
    vi.spyOn(
      SQLAdminFetcher.prototype,
      'getEphemeralCertificate',
    ).mockImplementation(async () => {
      certCalls++
      // First cert expires 1.5s past the 4-minute refresh margin so scheduleRefresh
      // fires at ~1.5s on real timers, right after cold-init's 1s OIDC token expires.
      const lifetimeMs = certCalls === 1 ? 241500 : 3600000
      return {
        cert: 'unused-test-certificate',
        expirationTime: new Date(Date.now() + lifetimeMs).toISOString(),
      }
    })
    const stale = new Connector()
    try {
      await contexts.run(requestContext('cold-init', 1), async () => {
        await stale.getOptions(options)
      })
      await backgroundFailed
      await new Promise((resolve) => setImmediate(resolve))
      expect(observed).toContainEqual({
        context: 'cold-init',
        outcome: 'VercelOidcTokenError',
      })
      const countBeforeRecovery = observed.length
      const recovered = await contexts.run(
        requestContext('fresh-request', 3600),
        async () => stale.getReadyOptions(options),
      )
      expect(recovered.stream).toBeTypeOf('function')
      expect(observed.slice(countBeforeRecovery)).toEqual([
        { context: 'fresh-request', outcome: 'ok' },
      ])
    } finally {
      stale.close()
    }
  },
  15000,
)
