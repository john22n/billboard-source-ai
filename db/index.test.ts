import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { IdentityPoolClient } from 'google-auth-library'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { Socket } from 'node:net'
import { Client, Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { user } from './schema'

vi.mock('server-only', () => ({}))

vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}))

const external = vi.hoisted(() => ({
  getOptions: vi.fn(),
  getReadyOptions: vi.fn(),
  close: vi.fn(),
  token: vi.fn(),
  verify: vi.fn(),
  authClients: [] as IdentityPoolClient[],
}))

vi.mock('@google-cloud/cloud-sql-connector', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@google-cloud/cloud-sql-connector')>()
  return {
    ...original,
    Connector: class {
      constructor({ auth }: { auth: IdentityPoolClient }) {
        external.authClients.push(auth)
      }
      getOptions = external.getOptions
      getReadyOptions = external.getReadyOptions
      close = external.close
    },
  }
})
vi.mock('@vercel/oidc', () => ({
  getVercelOidcToken: external.token,
  verifyVercelOidcToken: external.verify,
}))

const entryPath = './index'
const claims = {
  owner_id: 'team_dev',
  project_id: 'prj_dev',
  environment: 'staging',
  custom_environment_id: 'env_dev',
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  external.authClients.length = 0
  for (const [key, value] of Object.entries({
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'staging',
    DATABASE_DRIVER: 'cloudsql',
    CLOUD_SQL_INSTANCE_CONNECTION_NAME: 'project:us-central1:instance',
    CLOUD_SQL_DATABASE: 'billboard_dev',
    CLOUD_SQL_USER: 'app@project.iam',
    CLOUD_SQL_VERCEL_OWNER_ID: 'team_dev',
    CLOUD_SQL_VERCEL_PROJECT_ID: 'prj_dev',
    CLOUD_SQL_VERCEL_ENVIRONMENT_ID: 'env_dev',
    GCP_PROJECT_NUMBER: '123456789012',
    GCP_WORKLOAD_IDENTITY_POOL_ID: 'pool',
    GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'provider',
    GCP_SERVICE_ACCOUNT_EMAIL: 'app@project.iam.gserviceaccount.com',
  }))
    vi.stubEnv(key, value)
  external.getOptions.mockResolvedValue({})
  external.getReadyOptions.mockImplementation((options: unknown) =>
    external.getOptions(options),
  )
  external.verify.mockResolvedValue({ payload: claims })
})

afterEach(async () => {
  const database = await import(entryPath)
  await database.closeDb?.()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('initializes only on demand, shares concurrent first requests, and can close and reopen', async () => {
  const { getDb, closeDb } = await import(entryPath)
  expect(external.authClients).toHaveLength(0)
  let finish: (options: object) => void = () => {}
  external.getOptions.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const first = getDb()
  const second = getDb()
  finish({})
  const databases = await Promise.all([first, second])
  expect(databases[0]).toBe(databases[1])
  expect(await getDb()).toBe(databases[0])
  expect(external.authClients).toHaveLength(1)
  expect(external.getOptions).toHaveBeenCalledWith({
    instanceConnectionName: 'project:us-central1:instance',
    ipType: 'PUBLIC',
    authType: 'IAM',
  })
  await closeDb()
  expect(external.close).toHaveBeenCalledTimes(1)
  expect(await getDb()).not.toBe(databases[0])
})

it('lets concurrent callers observe initialization failure and recovers on a later request', async () => {
  const { getDb } = await import(entryPath)
  external.getOptions.mockRejectedValueOnce(
    new Error('transient federation failure'),
  )
  const results = await Promise.allSettled([getDb(), getDb()])
  expect(results.map((result) => result.status)).toEqual([
    'rejected',
    'rejected',
  ])
  const recovered = await getDb()
  expect(await getDb()).toBe(recovered)
  expect(external.authClients).toHaveLength(2)
})

it('bounds cold setup without leaving a late connector alive', async () => {
  const { createCloudSqlPool } = await import('./cloud-sql')
  const { serverConfig } = await import('../lib/config')
  vi.useFakeTimers()
  let finish!: (options: object) => void
  external.getOptions.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  let failure: unknown
  const pending = createCloudSqlPool(serverConfig.database.cloudSql!).catch(
    (error) => {
      failure = error
    },
  )
  try {
    await vi.advanceTimersByTimeAsync(10_001)
    expect(failure).toMatchObject({ code: 'ACQUISITION_DEADLINE' })
    expect(external.close).toHaveBeenCalledTimes(1)
  } finally {
    finish({})
    const resource = await pending
    await resource?.close()
  }
})

it('waits for connector readiness before checkout and keeps a single acquisition deadline', async () => {
  const { createCloudSqlPool } = await import('./cloud-sql')
  const { serverConfig } = await import('../lib/config')
  const resource = await createCloudSqlPool(serverConfig.database.cloudSql!)
  vi.useFakeTimers()
  let finish!: (options: object) => void
  external.getReadyOptions.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  let failure: unknown
  const pending = resource.pool.connect().then(
    (client) => client.release(),
    (error) => {
      failure = error
    },
  )
  try {
    await vi.advanceTimersByTimeAsync(10_001)
    expect(failure).toMatchObject({ code: 'ACQUISITION_DEADLINE' })
    expect(resource.pool.totalCount).toBe(0)
    expect(resource.pool.waitingCount).toBe(0)
  } finally {
    finish?.({})
    await pending
    await resource.close()
  }
})

it.each([
  { code: 'ECONNRESET' },
  { code: 'ENOSQLADMINEPH', errors: [{ response: { status: 503 } }] },
])(
  'recovers a transient setup failure without exposing provider details: %j',
  async (error) => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    external.getOptions.mockRejectedValueOnce(
      Object.assign(new Error('secret account details'), error),
    )
    const { getDb } = await import(entryPath)
    const results = await Promise.all([getDb(), getDb()])
    expect(results[0]).toBe(results[1])
    expect(log.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'database_connection_retry',
          phase: 'initialize',
        }),
      ],
    ])
  },
)

it.each([
  { code: '28P01' },
  { code: '42501' },
  { code: 'ERR_JWT_CLAIM_VALIDATION_FAILED' },
  { response: { status: 403 }, cause: { code: 'ECONNRESET' } },
  { code: 'ENOSQLADMIN', errors: [{ response: { status: 404 } }] },
  new Error('unclassified configuration error'),
])(
  'does not retry permanent or unclassified setup failures: %j',
  async (error) => {
    external.getOptions.mockRejectedValueOnce(error)
    const { getDb } = await import(entryPath)
    await expect(getDb()).rejects.toBe(error)
    expect(await getDb()).toBeDefined()
  },
)

it('bounds setup recovery to one retry and allows a later request to recover', async () => {
  const error = Object.assign(new Error('temporary outage'), {
    code: 'ECONNRESET',
  })
  external.getOptions.mockRejectedValueOnce(error).mockRejectedValueOnce(error)
  const { getDb } = await import(entryPath)
  await expect(getDb()).rejects.toBe(error)
  expect(await getDb()).toBeDefined()
})

it('recovers six shared initializations from one signing-key timeout within the original deadline', async () => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  external.token.mockResolvedValue('synthetic-subject')
  external.verify.mockImplementationOnce(
    () =>
      new Promise((_, reject) =>
        setTimeout(
          () =>
            reject(
              Object.assign(new Error('keys unavailable'), {
                code: 'ERR_JWKS_TIMEOUT',
              }),
            ),
          5000,
        ),
      ),
  )
  external.getOptions.mockImplementationOnce(async () => {
    await external.authClients[0].retrieveSubjectToken()
    return {}
  })
  const { getDb } = await import(entryPath)
  const pending = Promise.allSettled(Array.from({ length: 6 }, () => getDb()))
  await vi.advanceTimersByTimeAsync(5200)
  const results = await pending
  expect(results.every((result) => result.status === 'fulfilled')).toBe(true)
  expect(external.authClients).toHaveLength(1)
  expect(external.token).toHaveBeenCalledTimes(1)
  expect(external.verify).toHaveBeenCalledTimes(2)
  expect(external.verify.mock.calls.map(([token]) => token)).toEqual([
    'synthetic-subject',
    'synthetic-subject',
  ])
})

it.each(['timeout', 'stall'] as const)(
  'bounds signing-key recovery after a second %s without an outer retry',
  async (second) => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    external.token.mockResolvedValue('synthetic-subject')
    const error = Object.assign(new Error('keys unavailable'), {
      code: 'ERR_JWKS_TIMEOUT',
    })
    external.verify.mockImplementation(
      () =>
        new Promise((_, reject) => {
          if (second === 'stall' && external.verify.mock.calls.length === 2)
            return
          setTimeout(() => reject(error), 4000)
        }),
    )
    external.getOptions.mockImplementationOnce(async () => {
      await external.authClients[0].retrieveSubjectToken()
      return {}
    })
    const { getDb } = await import(entryPath)
    let failure: unknown
    const pending = getDb().catch((error: unknown) => {
      failure = error
    })
    await vi.advanceTimersByTimeAsync(10000)
    await pending
    expect(failure).toMatchObject({
      code: second === 'stall' ? 'ACQUISITION_DEADLINE' : 'ERR_JWKS_TIMEOUT',
    })
    expect(external.verify).toHaveBeenCalledTimes(2)
    expect(external.authClients).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30000)
    expect(external.verify).toHaveBeenCalledTimes(2)
  },
)

it('does not start a signing-key retry when backoff crosses the refresh deadline', async () => {
  vi.useFakeTimers()
  external.token.mockImplementationOnce(
    () =>
      new Promise((resolve) => setTimeout(() => resolve('synthetic'), 9900)),
  )
  external.verify.mockRejectedValueOnce(
    Object.assign(new Error('keys unavailable'), { code: 'ERR_JWKS_TIMEOUT' }),
  )
  external.getOptions.mockImplementationOnce(async () => {
    await external.authClients[0].retrieveSubjectToken()
    return {}
  })
  const { getDb } = await import(entryPath)
  const pending = getDb().catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(10500)
  expect(await pending).toMatchObject({ code: 'ACQUISITION_DEADLINE' })
  expect(external.verify).toHaveBeenCalledTimes(1)
})

it.each(['subject', 'verification', 'exchange', 'impersonation'] as const)(
  'refreshes expired credentials after idle and recovers from a %s failure without returning stale credentials',
  async (failurePoint) => {
    // Keep Google's real credential cache, expiry checks, exchange and
    // impersonation logic. Only the identity provider and HTTP boundary are fake;
    // this does not exercise a live Cloud SQL socket or a Vercel runtime token.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'))
    const { getDb } = await import(entryPath)
    await getDb()
    const auth = external.authClients[0]
    let subject = 'first'
    let unavailable = false
    external.token.mockImplementation(async () => {
      if (unavailable && failurePoint === 'subject')
        throw new Error('subject unavailable')
      return subject
    })
    external.verify.mockImplementation(async () => {
      if (unavailable && failurePoint === 'verification')
        throw new Error('invalid token signature')
      return { payload: claims }
    })
    // Both STS and IAM clients use this public HTTP transport prototype. Reject
    // every unexpected URL so no credentials or requests can leave the test.
    vi.spyOn(
      Object.getPrototypeOf(auth.transporter),
      'request',
    ).mockImplementation(async (request: unknown) => {
      const options = request as {
        url?: string | URL
        data?: unknown
        headers?: HeadersInit
      }
      if (String(options.url) === 'https://sts.googleapis.com/v1/token') {
        if (unavailable && failurePoint === 'exchange')
          throw new Error('exchange unavailable')
        expect(options.data).toBeInstanceOf(URLSearchParams)
        const body = options.data as URLSearchParams
        expect(body.get('audience')).toBe(
          '//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/pool/providers/provider',
        )
        expect(body.get('subject_token')).toBe(subject)
        return {
          data: {
            access_token: `sts-${subject}`,
            expires_in: 3600,
            token_type: 'Bearer',
          },
        }
      }
      if (
        String(options.url) ===
        'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/app%40project.iam.gserviceaccount.com:generateAccessToken'
      ) {
        if (unavailable && failurePoint === 'impersonation')
          throw new Error('impersonation unavailable')
        expect(new Headers(options.headers).get('authorization')).toBe(
          `Bearer sts-${subject}`,
        )
        expect(options.data).toEqual({
          scope: [
            'https://www.googleapis.com/auth/sqlservice.admin',
            'https://www.googleapis.com/auth/sqlservice.login',
          ],
          lifetime: '3600s',
        })
        return {
          data: {
            accessToken: `database-${subject}`,
            expireTime: new Date(Date.now() + 3_600_000).toISOString(),
          },
        }
      }
      throw new Error('Unexpected outbound authentication request')
    })

    expect((await auth.getAccessToken()).token).toBe('database-first')
    vi.setSystemTime(new Date('2026-12-03T00:30:00Z'))
    subject = 'rotated'
    expect((await auth.getAccessToken()).token).toBe('database-first')

    vi.setSystemTime(new Date('2026-12-03T01:01:00Z'))
    unavailable = true
    const results = await Promise.allSettled([
      auth.getAccessToken(),
      auth.getAccessToken(),
    ])
    expect(results.map((result) => result.status)).toEqual([
      'rejected',
      'rejected',
    ])
    unavailable = false
    expect((await auth.getAccessToken()).token).toBe('database-rotated')

    vi.setSystemTime(new Date('2026-12-03T04:00:00Z'))
    subject = 'after-idle'
    expect((await auth.getAccessToken()).token).toBe('database-after-idle')
  },
)

it.each([
  { owner_id: 'other-owner' },
  { project_id: 'other-project' },
  { environment: 'production' },
  { environment: 'preview' },
  { environment: 'dev' },
  { custom_environment_id: 'other-environment' },
  { custom_environment_id: undefined },
])(
  'denies a token outside the configured staging identity: %j',
  async (override) => {
    const { getDb } = await import(entryPath)
    await getDb()
    external.token.mockResolvedValue('untrusted-token')
    external.verify.mockResolvedValue({ payload: { ...claims, ...override } })
    await expect(
      external.authClients[0].retrieveSubjectToken(),
    ).rejects.toThrow('Cloud SQL staging identity mismatch')
  },
)

it.each(['preview', 'production'] as const)(
  'accepts %s tokens only for this project and without a custom environment',
  async (environment) => {
    vi.stubEnv('VERCEL_ENV', environment)
    vi.stubEnv('VERCEL_TARGET_ENV', environment)
    vi.stubEnv('CLOUD_SQL_VERCEL_ENVIRONMENT_ID', undefined)
    vi.stubEnv('CLOUD_SQL_VERCEL_OWNER_ID', 'team_release')
    vi.stubEnv('CLOUD_SQL_VERCEL_PROJECT_ID', 'prj_release')
    const { getDb } = await import(entryPath)
    await getDb()
    external.token.mockResolvedValue('release-token')
    const releaseClaims = {
      owner_id: 'team_release',
      project_id: 'prj_release',
      environment,
      custom_environment_id: undefined,
    }
    for (const custom_environment_id of [undefined, null]) {
      external.verify.mockResolvedValue({
        payload: { ...releaseClaims, custom_environment_id },
      })
      expect(await external.authClients[0].retrieveSubjectToken()).toBe(
        'release-token',
      )
    }
    for (const override of [
      { owner_id: 'team_dev' },
      { owner_id: undefined },
      { project_id: 'prj_dev' },
      { project_id: undefined },
      { environment: environment === 'production' ? 'preview' : 'production' },
      { environment: 'staging' },
      { environment: 'development' },
      { environment: undefined },
      { custom_environment_id: 'env_dev' },
    ]) {
      external.verify.mockResolvedValue({
        payload: { ...releaseClaims, ...override },
      })
      await expect(
        external.authClients[0].retrieveSubjectToken(),
      ).rejects.toThrow(`Cloud SQL ${environment} identity mismatch`)
    }
    external.verify.mockRejectedValueOnce(new Error('invalid token signature'))
    await expect(
      external.authClients[0].retrieveSubjectToken(),
    ).rejects.toThrow('invalid token signature')
  },
)

it('does not retire a database handle still held by a caller after a long idle period', async () => {
  const { getDb } = await import(entryPath)
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const before = await getDb()
  now += 2 * 60 * 60_000
  expect(await getDb()).toBe(before)
  expect(external.close).not.toHaveBeenCalled()
})

it('rejects an initialization closed during shutdown without poisoning a new generation', async () => {
  const { getDb, closeDb } = await import(entryPath)
  let finish: (options: object) => void = () => {}
  external.getOptions.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const first = getDb()
  const rejected = expect(first).rejects.toThrow(
    'Database initialization was closed',
  )
  const shutdown = closeDb()
  const successor = getDb()
  finish({})
  await Promise.all([rejected, shutdown])
  expect(await getDb()).toBe(await successor)
  expect(external.close).toHaveBeenCalledTimes(1)
})

it.runIf(process.env.BILLBOARD_DB_TEST === '1')(
  'uses real PostgreSQL as a non-owner for Drizzle reads, rate limits, transactions, vectors, and inherited grants',
  async () => {
    const scratch = resolve('.amp/in/orb-backup')
    mkdirSync(scratch, { recursive: true })
    const directory = mkdtempSync(resolve(scratch, 'runtime-db-'))
    const port = 54339
    let started = false
    const { getDb, closeDb } = await import(entryPath)
    let admin: Pool | undefined
    try {
      execFileSync(
        'initdb',
        ['-D', directory, '-U', 'schema_owner', '-A', 'trust', '--no-locale'],
        { stdio: 'pipe' },
      )
      execFileSync(
        'pg_ctl',
        [
          '-D',
          directory,
          '-l',
          resolve(directory, 'server.log'),
          '-o',
          // CI checkout paths can exceed PostgreSQL's Unix-socket path limit.
          `-h 127.0.0.1 -p ${port} -k ''`,
          '-w',
          'start',
        ],
        { stdio: 'pipe' },
      )
      started = true
      const bootstrap = new Pool({
        host: '127.0.0.1',
        port,
        database: 'postgres',
        user: 'schema_owner',
      })
      try {
        await bootstrap.query('CREATE DATABASE billboard_dev')
        await bootstrap.query('CREATE ROLE billboard_app_dev NOLOGIN')
        await bootstrap.query(
          'CREATE ROLE "app@project.iam" LOGIN INHERIT IN ROLE billboard_app_dev',
        )
      } finally {
        await bootstrap.end()
      }
      admin = new Pool({
        host: '127.0.0.1',
        port,
        database: 'billboard_dev',
        user: 'schema_owner',
      })
      await admin.query(`
        CREATE EXTENSION vector;
        CREATE TABLE "User" (id text PRIMARY KEY, email text, twilio_phone_number text);
        INSERT INTO "User" VALUES ('caller-1', 'sales@example.test', '+15551234567');
        CREATE TABLE rate_limit_buckets (key varchar(160) PRIMARY KEY, count integer NOT NULL, reset_at timestamptz NOT NULL);
        CREATE TABLE parents (id serial PRIMARY KEY, name text);
        CREATE TABLE children (id serial PRIMARY KEY, parent_id integer REFERENCES parents(id));
        GRANT USAGE ON SCHEMA public TO billboard_app_dev;
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO billboard_app_dev;
        GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO billboard_app_dev;
        ALTER DEFAULT PRIVILEGES FOR ROLE schema_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO billboard_app_dev;
        ALTER DEFAULT PRIVILEGES FOR ROLE schema_owner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO billboard_app_dev;
      `)
      // Only Google's transport is replaced; pg, Drizzle and SQL grants are real.
      external.getOptions.mockResolvedValue({
        host: '127.0.0.1',
        port,
        stream: () => new Socket(),
      })
      const databases = await Promise.all([getDb(), getDb(), getDb()])
      expect(databases[0]).toBe(databases[2])
      const db = databases[0]
      expect(
        await db
          .select({
            email: user.email,
            twilioPhoneNumber: user.twilioPhoneNumber,
          })
          .from(user),
      ).toEqual([
        { email: 'sales@example.test', twilioPhoneNumber: '+15551234567' },
      ])
      const raw = await db.execute(
        sql`SELECT current_user AS identity, 17::int AS answer`,
      )
      expect(raw.rows).toEqual([{ identity: 'app@project.iam', answer: 17 }])
      const { rateLimit } = await import('../lib/rate-limit')
      expect((await rateLimit('test', 'caller', 1, 60)).allowed).toBe(true)
      expect((await rateLimit('test', 'caller', 1, 60)).allowed).toBe(false)
      // A failed connection handshake must not restart this healthy request or
      // replay the rate-limit write. Use the real pg pool and disposable server.
      const healthy = await db.$client.connect()
      try {
        external.getReadyOptions.mockRejectedValueOnce(
          Object.assign(new Error('provider denied'), { code: '42501' }),
        )
        await expect(db.$client.query('SELECT 1')).rejects.toMatchObject({
          code: '42501',
        })
        expect((await healthy.query('SELECT 31::int AS answer')).rows).toEqual([
          { answer: 31 },
        ])
        const recovered = await db.$client.connect()
        try {
          expect(
            (await recovered.query('SELECT 43::int AS answer')).rows,
          ).toEqual([{ answer: 43 }])
        } finally {
          recovered.release(true)
        }
        const connect = vi.spyOn(Client.prototype, 'connect')
        connect.mockImplementationOnce((callback) => {
          ;(callback as (error: Error) => void)(
            Object.assign(new Error('temporary reset'), { code: 'ECONNRESET' }),
          )
        })
        expect((await rateLimit('recovery', 'caller', 3, 60)).allowed).toBe(
          true,
        )
        connect.mockRestore()
        expect((await healthy.query('SELECT 29::int AS answer')).rows).toEqual([
          { answer: 29 },
        ])
        expect((await rateLimit('recovery', 'caller', 3, 60)).allowed).toBe(
          true,
        )
        expect((await rateLimit('recovery', 'caller', 3, 60)).allowed).toBe(
          true,
        )
        expect((await rateLimit('recovery', 'caller', 3, 60)).allowed).toBe(
          false,
        )
      } finally {
        healthy.release()
      }
      // PostgreSQL sequences survive rollback. A retry of a dispatched command
      // would consume a second value even though the original result was lost.
      await admin.query(`
        CREATE SEQUENCE write_attempts;
        GRANT USAGE, SELECT ON SEQUENCE write_attempts TO billboard_app_dev;
        CREATE FUNCTION fail_after_effect() RETURNS void LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM nextval('write_attempts');
          RAISE EXCEPTION USING ERRCODE = '08006', MESSAGE = 'connection failure after effect';
        END $$;
      `)
      await expect(
        db.execute(sql`SELECT fail_after_effect()`),
      ).rejects.toThrow()
      expect(
        (
          await db.execute(
            sql`SELECT last_value::int AS attempts FROM write_attempts`,
          )
        ).rows,
      ).toEqual([{ attempts: 1 }])
      await db.transaction(async (transaction: typeof db) => {
        await transaction.execute(
          sql`INSERT INTO parents (name) VALUES ('committed')`,
        )
      })
      await expect(
        db.transaction(async (transaction: typeof db) => {
          await transaction.execute(
            sql`INSERT INTO parents (name) VALUES ('rolled back')`,
          )
          throw new Error('rollback requested')
        }),
      ).rejects.toThrow('rollback requested')
      expect(
        (await db.execute(sql`SELECT name FROM parents ORDER BY id`)).rows,
      ).toEqual([{ name: 'committed' }])
      await expect(
        db.execute(sql`INSERT INTO children (parent_id) VALUES (999)`),
      ).rejects.toThrow()
      const distance = await db.execute(
        sql`SELECT '[1,2,3]'::vector <-> '[2,4,6]'::vector AS distance`,
      )
      expect(Number(distance.rows[0].distance)).toBeCloseTo(Math.sqrt(14))
      const smokeEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: 'test',
        DATABASE_DRIVER: 'postgres',
        DATABASE_URL: `postgresql://app%40project.iam@127.0.0.1:${port}/billboard_dev`,
      } satisfies NodeJS.ProcessEnv
      const smoke = execFileSync(
        process.execPath,
        ['--import', 'tsx', 'scripts/check-dev-database.ts'],
        {
          env: smokeEnv,
          encoding: 'utf8',
        },
      )
      expect(JSON.parse(smoke)).toEqual({ connected: true })
      // Even a reachable loopback override must be rejected, so the failure
      // cannot be explained by a remote host being unreachable.
      expect(() =>
        execFileSync(
          process.execPath,
          ['--import', 'tsx', 'scripts/check-dev-database.ts'],
          {
            env: {
              ...smokeEnv,
              DATABASE_URL: `${smokeEnv.DATABASE_URL}?host=127.0.0.1`,
            },
            stdio: 'pipe',
          },
        ),
      ).toThrow('Dev database check failed')
      await expect(
        db.execute(sql`CREATE TABLE forbidden (id int)`),
      ).rejects.toThrow()
      await expect(
        db.execute(sql`ALTER TABLE parents ADD COLUMN forbidden int`),
      ).rejects.toThrow()
      await admin.query(
        'CREATE TABLE future_records (id serial PRIMARY KEY, value text)',
      )
      expect(
        (
          await db.execute(
            sql`INSERT INTO future_records (value) VALUES ('inherited') RETURNING id, value`,
          )
        ).rows,
      ).toEqual([{ id: 1, value: 'inherited' }])
      const held = await db.$client.connect()
      const shutdown = closeDb()
      let secondShutdownFinished = false
      const secondShutdown = closeDb().then(() => {
        secondShutdownFinished = true
      })
      try {
        await new Promise((resolve) => setImmediate(resolve))
        expect(secondShutdownFinished).toBe(false)
        expect((await held.query('SELECT 23::int AS answer')).rows).toEqual([
          { answer: 23 },
        ])
      } finally {
        held.release()
      }
      await Promise.all([shutdown, secondShutdown])
      expect(external.close).toHaveBeenCalledTimes(1)
      const reopened = await getDb()
      expect(
        (
          await reopened.execute(
            sql`SELECT COUNT(*)::int AS count FROM parents`,
          )
        ).rows,
      ).toEqual([{ count: 1 }])
      await closeDb()
      let failInitialization: (error: Error) => void = () => {}
      external.getOptions.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failInitialization = reject
          }),
      )
      const failedInitialization =
        expect(getDb()).rejects.toThrow('failed refresh')
      const failedShutdown = expect(closeDb()).rejects.toThrow('failed refresh')
      const successor = await getDb()
      const successorClient = await successor.$client.connect()
      let successorShutdownFinished = false
      const successorShutdown = closeDb().then(
        () => {
          successorShutdownFinished = true
        },
        (error: unknown) => {
          successorShutdownFinished = true
          return error
        },
      )
      failInitialization(new Error('failed refresh'))
      await failedInitialization
      await new Promise((resolve) => setImmediate(resolve))
      let joiningShutdownFinished = false
      const joiningShutdown = closeDb().then(() => {
        joiningShutdownFinished = true
      })
      let finishedWhileHeld: boolean[]
      try {
        await new Promise((resolve) => setImmediate(resolve))
        finishedWhileHeld = [successorShutdownFinished, joiningShutdownFinished]
      } finally {
        successorClient.release()
      }
      await failedShutdown
      expect(await successorShutdown).toEqual(new Error('failed refresh'))
      await joiningShutdown
      expect(finishedWhileHeld).toEqual([false, false])
    } finally {
      await closeDb()
      await admin?.end()
      if (started)
        execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'], {
          stdio: 'pipe',
        })
      rmSync(directory, { recursive: true, force: true })
    }
  },
  60_000,
)
