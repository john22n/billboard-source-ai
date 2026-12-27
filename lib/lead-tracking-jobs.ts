import type { Pool, PoolClient } from 'pg'

export const historicalJobPrefix = 'backfill:'

const cooldownKey = 'nutshell:historical-leads'
export const historicalCooldown = `(
  EXISTS (SELECT FROM lead_discovery_state WHERE api_cooldown_until > now())
  OR EXISTS (SELECT FROM rate_limit_buckets WHERE key='${cooldownKey}' AND reset_at > now())
)`

export async function pauseHistoricalJobs(
  db: Pool | PoolClient,
  retryAt: string,
) {
  await db.query(
    `INSERT INTO rate_limit_buckets (key, count, reset_at) VALUES ($1, 1, $2)
     ON CONFLICT (key) DO UPDATE SET reset_at = greatest(rate_limit_buckets.reset_at, excluded.reset_at)`,
    [cooldownKey, retryAt],
  )
}
