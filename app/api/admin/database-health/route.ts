import { randomUUID } from 'node:crypto'
import { adminAuthorizationError } from '@/lib/admin-api'
import { serverConfig } from '@/lib/config'
import { createCloudSqlPool } from '@/db/cloud-sql'
import { retryConnectionAcquisition } from '@/db/connection-recovery'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 60

// A separate, lazily initialized probe pool uses the same connector/identity as
// the app without evicting or occupying any of its request connections.
let probe:
  | {
      probeId: string
      startedAt: number
      resource: ReturnType<typeof createCloudSqlPool>
    }
  | undefined
let inFlight: ReturnType<typeof measure> | undefined

async function measure() {
  const config = serverConfig.database.cloudSql
  if (!config) throw new Error('Cloud SQL probe unavailable')
  if (!probe) {
    const resource = retryConnectionAcquisition(
      () => createCloudSqlPool(config),
      'initialize',
    )
    probe = { probeId: randomUUID(), startedAt: Date.now(), resource }
    void resource.catch(() => {
      if (probe?.resource === resource) probe = undefined
    })
  }
  const { probeId, startedAt, resource } = probe
  const { pool } = await resource
  const client = await pool.connect()
  try {
    const query = {
      text: 'SELECT 1 AS ok',
      query_timeout: 3000,
    }
    const result = await client.query(query)
    if (result.rows[0]?.ok !== 1) throw new Error('Unexpected probe result')
    return { connected: true, probeId, startedAt, checkedAt: Date.now() }
  } finally {
    // Always discard ONLY this probe client, so the next sample performs a
    // fresh TLS/IAM database handshake using the retained connector.
    client.release(true)
  }
}

export async function GET() {
  const denied = await adminAuthorizationError()
  if (denied) {
    denied.headers.set('Cache-Control', 'no-store')
    return denied
  }
  try {
    // Concurrent administrators share one measurement, not extra connections.
    inFlight ??= measure().finally(() => {
      inFlight = undefined
    })
    return Response.json(await inFlight, {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch {
    console.error('Database connection probe failed')
    return Response.json(
      {
        connected: false,
        probeId: probe?.probeId ?? null,
        startedAt: probe?.startedAt ?? null,
        checkedAt: Date.now(),
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}
