import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { Client } from 'pg'
import { ExternalAccountClient } from 'google-auth-library'
import {
  Connector,
  AuthTypes,
  IpAddressTypes,
} from '@google-cloud/cloud-sql-connector'
import { migrationUser } from './production-import.mjs'

const sourceHost = 'ep-damp-firefly-aiki9sa0.c-4.us-east-1.aws.neon.tech'
const instance =
  'cs-poc-l0o7at4xalxqxcyxekiay2j:us-central1:billboard-source-db-prod'

function sourceOptions(env) {
  // Never load dotenv, DATABASE_URL, proxy ports or caller-supplied target names.
  const url = new URL(env.NEON_PRODUCTION_MIGRATION_URL)
  assert(['postgres:', 'postgresql:'].includes(url.protocol))
  assert(
    [sourceHost, sourceHost.replace('.c-4.', '-pooler.c-4.')].includes(
      url.hostname,
    ),
  )
  assert.equal(url.pathname, '/neondb')
  assert.equal(decodeURIComponent(url.username), 'neondb_owner')
  assert(['', '5432'].includes(url.port))
  assert.equal(url.hash, '')
  for (const key of url.searchParams.keys())
    assert(
      ['sslmode', 'channel_binding'].includes(key),
      'Unexpected connection parameter',
    )
  url.hostname = sourceHost
  url.search = '?sslmode=verify-full'
  return {
    connectionString: url.toString(),
    connectionTimeoutMillis: 15000,
    application_name: 'billboard-production-import-source',
    options: '-c default_transaction_read_only=on',
  }
}

export async function openProductionConnections(env) {
  const source = new Client(sourceOptions(env))
  const config = JSON.parse(
    readFileSync(
      join(homedir(), '.config/amp-gcp/external-account.json'),
      'utf8',
    ),
  )
  assert.equal(config.type, 'external_account')
  config.audience =
    '//iam.googleapis.com/projects/789243463553/locations/global/workloadIdentityPools/amp-billboard-prod/providers/amp-oidc'
  config.service_account_impersonation_url = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${migrationUser}.gserviceaccount.com:generateAccessToken`
  config.scopes = [
    'https://www.googleapis.com/auth/sqlservice.admin',
    'https://www.googleapis.com/auth/sqlservice.login',
  ]
  const connector = new Connector({
    auth: ExternalAccountClient.fromJSON(config),
  })
  const clients = [source]
  let ready = false
  async function close() {
    await Promise.allSettled(clients.map((client) => client.end()))
    // Connector 1.13 close() rejects after a failed initial refresh.
    if (ready)
      await Promise.allSettled([
        Promise.resolve().then(() => connector.close()),
      ])
  }
  try {
    await source.connect()
    const transport = await connector.getOptions({
      instanceConnectionName: instance,
      ipType: IpAddressTypes.PUBLIC,
      authType: AuthTypes.IAM,
    })
    ready = true
    async function connectDestination() {
      const client = new Client({
        ...transport,
        user: migrationUser,
        database: 'billboard_prod',
        ssl: false,
        connectionTimeoutMillis: 15000,
        application_name: 'billboard-production-import-target',
      })
      clients.push(client)
      await client.connect()
      return client
    }
    return {
      source,
      destination: await connectDestination(),
      connectDestination,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
