import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import {
  AuthTypes,
  Connector,
  IpAddressTypes,
} from '@google-cloud/cloud-sql-connector'
import { getVercelOidcToken, verifyVercelOidcToken } from '@vercel/oidc'
import { attachDatabasePool } from '@vercel/functions'
import { IdentityPoolClient } from 'google-auth-library'
import {
  beforeAcquisitionDeadline,
  RecoveringPool,
} from './connection-recovery'
import type { ServerConfig } from '@/lib/config'

type CloudSqlConfig = NonNullable<ServerConfig['database']['cloudSql']>

export async function createCloudSqlPool(config: CloudSqlConfig) {
  const federation = config.federation
  const audience = `https:${federation.audience}`
  // Shared renewal keeps its initiating deadline and request context. Later
  // callers have independent checkout deadlines and cannot extend this budget.
  const refreshDeadline = new AsyncLocalStorage<number>()
  const auth = new IdentityPoolClient({
    type: 'external_account',
    audience: federation.audience,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(federation.serviceAccountEmail)}:generateAccessToken`,
    scopes: [
      'https://www.googleapis.com/auth/sqlservice.admin',
      'https://www.googleapis.com/auth/sqlservice.login',
    ],
    subject_token_supplier: {
      async getSubjectToken() {
        const deadline = refreshDeadline.getStore() ?? Date.now() + 10_000
        const token = await beforeAcquisitionDeadline(
          getVercelOidcToken({ audience }),
          deadline,
        )
        const verify = async () => {
          // Also checks wall time after suspension, before starting more I/O.
          await beforeAcquisitionDeadline(Promise.resolve(), deadline)
          return beforeAcquisitionDeadline(
            verifyVercelOidcToken(token, {
              audience,
              projectId: federation.projectId,
              ownerId: federation.ownerId,
              environment: federation.environment,
            }),
            deadline,
          )
        }
        const { payload } = await verify().catch(async (error: unknown) => {
          if (
            !error ||
            typeof error !== 'object' ||
            !('code' in error) ||
            error.code !== 'ERR_JWKS_TIMEOUT'
          )
            throw error
          await beforeAcquisitionDeadline(
            delay(200 + Math.floor(Math.random() * 100)),
            deadline,
          )
          // Retry before the connector retains a failed renewal for 30s.
          // Token exchange, identity failures and SQL are never replayed here.
          return verify()
        })
        if (
          payload.owner_id !== federation.ownerId ||
          payload.project_id !== federation.projectId ||
          payload.environment !== federation.environment ||
          (payload.custom_environment_id ?? null) !== federation.environmentId
        ) {
          throw new Error(
            `Cloud SQL ${federation.environment} identity mismatch`,
          )
        }
        return token
      },
    },
  })
  const connector = new Connector({ auth })
  const connection = {
    instanceConnectionName: config.instanceConnectionName,
    ipType: IpAddressTypes.PUBLIC,
    authType: AuthTypes.IAM,
  }
  let options: Awaited<ReturnType<Connector['getReadyOptions']>>
  try {
    const deadline = Date.now() + 10_000
    // Enable on-demand renewal before returning, even if no checkout follows.
    // Background timers must not inherit this initialization deadline.
    options = await refreshDeadline.run(deadline, () =>
      beforeAcquisitionDeadline(
        connector.getReadyOptions(connection),
        deadline,
      ),
    )
  } catch (error) {
    // The pinned patch handles rejected and still-pending initial refreshes.
    connector.close()
    throw error
  }
  const pool = new RecoveringPool(
    {
      ...options,
      stream: () => options.stream(),
      user: config.user,
      database: config.database,
      max: 2,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 5_000,
      allowExitOnIdle: true,
      // The connector owns transport encryption and certificate verification.
      ssl: false,
    },
    async () => {
      options = await refreshDeadline.run(Date.now() + 10_000, () =>
        connector.getReadyOptions(connection),
      )
    },
  )
  pool.on('error', () => console.error('Cloud SQL idle connection failed'))
  attachDatabasePool(pool)
  return {
    pool,
    async close() {
      try {
        await pool.end()
      } finally {
        connector.close()
      }
    },
  }
}
