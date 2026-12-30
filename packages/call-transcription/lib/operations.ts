import { getPgPool } from '@/db'
import { serverConfig } from '@/lib/config'

export type TwilioSessionObservation = {
  sessionId: string
  started: boolean
  startFailed: boolean
  providerError: boolean
  firstFinalMs: number | null
  elapsedMs: number | null
  missingTracks: number
  finalizationMs: number | null
  recoveryAttempts: number | null
  delivery: 'verified' | 'unresolved' | 'pending' | null
  actualUsdMicros: number | null
}

function timings(values: (number | null)[]) {
  const samples = values.filter((value) => value !== null)
  return {
    count: samples.length,
    max: samples.length ? Math.max(...samples) : null,
  }
}

function total(values: (number | null)[]) {
  const known = values.filter((value) => value !== null)
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null
}

function usage(sessions: TwilioSessionObservation[], rate: number | null) {
  const estimates = sessions.map(({ actualUsdMicros, elapsedMs }) => {
    if (actualUsdMicros !== null || elapsedMs === null || rate === null)
      return null
    return Math.round((elapsedMs * rate) / 60000)
  })
  return {
    provider: 'twilio',
    elapsedMs: total(sessions.map((row) => row.elapsedMs)),
    actualUsdMicros: total(sessions.map((row) => row.actualUsdMicros)),
    estimatedUsdMicros: total(estimates),
    unpricedSessions: sessions.filter(
      (row, i) =>
        row.started && row.actualUsdMicros === null && estimates[i] === null,
    ).length,
  }
}

export function reportTwilioSessions(
  observations: TwilioSessionObservation[],
  rate: number | null,
  olderFailures = 0,
) {
  const sessions = [
    ...new Map(observations.map((row) => [row.sessionId, row])).values(),
  ]
  const firstFinalMs = timings(sessions.map((row) => row.firstFinalMs))
  const finalizationMs = timings(sessions.map((row) => row.finalizationMs))
  const startFailures = sessions.filter((row) => row.startFailed).length
  const providerErrors = sessions.filter((row) => row.providerError).length
  const missingTracks = sessions.reduce(
    (sum, row) => sum + row.missingTracks,
    0,
  )
  const unresolvedDeliveries =
    olderFailures +
    sessions.filter((row) => row.delivery === 'unresolved').length
  const alerts = []
  if (startFailures) alerts.push('start-failed')
  if (providerErrors) alerts.push('provider-error')
  if ((firstFinalMs.max ?? 0) > 10000) alerts.push('slow-first-final')
  if ((finalizationMs.max ?? 0) > 60000) alerts.push('slow-finalization')
  if (missingTracks) alerts.push('missing-tracks')
  if (unresolvedDeliveries) alerts.push('unresolved-delivery')
  return {
    sessions: sessions.length,
    starts: sessions.filter((row) => row.started).length,
    startFailures,
    providerErrors,
    firstFinalMs,
    finalizationMs,
    missingTracks,
    recoveryAttempts: sessions.reduce(
      (sum, row) => sum + (row.recoveryAttempts ?? 0),
      0,
    ),
    unresolvedDeliveries,
    verifiedNotes: sessions.filter((row) => row.delivery === 'verified').length,
    deliveryObservations:
      olderFailures + sessions.filter((row) => row.delivery !== null).length,
    usage: usage(sessions, rate),
    alerts,
  }
}

export async function monitorTwilioSessions() {
  const pool = await getPgPool()
  const expired = await pool.query(`DELETE FROM call_transcription_sessions s
    WHERE expires_at <= now() AND next_attempt_at IS NULL AND delivery_state IS NULL`)
  const since = new Date(Date.now() - 86400000)
  const outstanding = await pool.query(
    `SELECT count(*)::int AS failures FROM call_transcription_sessions
    WHERE created_at<$1 AND (delivery_state='unresolved' OR (delivery_state='verified' AND delivery_version IS DISTINCT FROM completed_version))`,
    [since],
  )
  const { rows } = await pool.query<TwilioSessionObservation>(
    `WITH events AS (
    SELECT s.session_id, s.start_failed, s.disconnected_at, s.completed_version, s.recovery_attempts, s.delivery_state, s.delivery_version,
      min(e.occurred_at) FILTER (WHERE kind='started') AS started_at,
      min(e.occurred_at) FILTER (WHERE kind='content') AS first_final,
      max(e.occurred_at) FILTER (WHERE kind='stopped') AS stopped_at,
      count(*) FILTER (WHERE kind='error') > 0 AS failed
    FROM call_transcription_sessions s LEFT JOIN call_transcription_events e
      ON e.session_id=s.session_id AND e.account_sid=s.account_sid AND e.transcription_sid=s.transcription_sid
    WHERE s.created_at >= $1 AND (s.expires_at IS NULL OR s.expires_at>now())
    GROUP BY s.session_id
  ) SELECT events.session_id AS "sessionId",start_failed AS "startFailed",failed AS "providerError",
    started_at IS NOT NULL AS started,
    CASE WHEN first_final>=started_at THEN extract(epoch FROM first_final-started_at)*1000 END::float8 AS "firstFinalMs",
    CASE WHEN stopped_at>=started_at THEN extract(epoch FROM stopped_at-started_at)*1000 END::float8 AS "elapsedMs",
    (SELECT count(*)::int FROM jsonb_array_elements(v.capture_gaps) gap WHERE gap->>'reason'='track-unavailable') AS "missingTracks",
    extract(epoch FROM v.finalized_at-disconnected_at)::float8*1000 AS "finalizationMs",
    greatest(recovery_attempts-1,0) AS "recoveryAttempts",
    CASE WHEN delivery_state='verified' AND delivery_version=completed_version THEN 'verified'
      WHEN delivery_state IN ('unresolved','verified') THEN 'unresolved'
      WHEN delivery_state IS NOT NULL THEN 'pending' END AS delivery, NULL AS "actualUsdMicros"
    FROM events LEFT JOIN call_transcription_versions v ON v.session_id=events.session_id AND v.version=events.completed_version`,
    [since],
  )
  return {
    expired: expired.rowCount,
    ...reportTwilioSessions(
      rows,
      serverConfig.twilio.transcriptionUsdMicrosPerMinute,
      outstanding.rows[0].failures,
    ),
  }
}
