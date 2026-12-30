import twilio from 'twilio'
import { getPgPool } from '@/db'
import { serverConfig } from '@/lib/config'
import { decrypt, evidenceKey, parseEvent } from './twilio-evidence'
import type { Speaker } from './config'

type Bridge = {
  reservationSid: string
  taskSid: string
  workerSid: string
  parentCallSid: string
  legSid: string
  inboundSpeaker: Speaker
}

async function requestTranscription(bridge: Bridge) {
  const { accountSid, authToken } =
    serverConfig.twilio.requireAccountCredentials()
  const intelligenceService = serverConfig.twilio.intelligenceServiceSid
  const baseUrl = serverConfig.app.url
  if (!intelligenceService || !baseUrl)
    throw new Error('Missing transcription configuration')
  evidenceKey()
  const callback = new URL('/api/call-transcription/events', baseUrl)
  callback.searchParams.set('sessionId', bridge.reservationSid)
  serverConfig.app.addVercelBypassToken(callback)
  const transcription = await twilio(accountSid, authToken)
    .calls(bridge.legSid)
    .transcriptions.create({
      name: bridge.reservationSid,
      track: 'both_tracks',
      languageCode: 'en-US',
      transcriptionEngine: 'deepgram',
      speechModel: 'nova-3',
      intelligenceService,
      partialResults: false,
      enableProviderData: true,
      statusCallbackUrl: callback.toString(),
      statusCallbackMethod: 'POST',
    })
  return transcription.sid
}

export async function startTwilioTranscription(bridge: Bridge) {
  const pool = await getPgPool()
  const claim = await pool.query(
    `INSERT INTO call_transcription_sessions
    (session_id,account_sid,parent_call_sid,leg_sid,task_sid,worker_sid,inbound_speaker,owner_id)
    SELECT $1,$2,$3,$4,$5,$6,$7,min(id) FROM "User" WHERE taskrouter_worker_sid=$6 HAVING count(*)=1
    ON CONFLICT DO NOTHING`,
    [
      bridge.reservationSid,
      serverConfig.twilio.accountSid,
      bridge.parentCallSid,
      bridge.legSid,
      bridge.taskSid,
      bridge.workerSid,
      bridge.inboundSpeaker,
    ],
  )
  if (!claim.rowCount) return
  const sid = await requestTranscription(bridge).catch(() => null)
  await pool.query(
    `UPDATE call_transcription_sessions SET transcription_sid=$2,start_failed=$3 WHERE session_id=$1`,
    [bridge.reservationSid, sid, !sid],
  )
  if (!sid) console.error('Twilio transcription start failed')
  await pool.query(
    'DELETE FROM call_transcription_sessions WHERE expires_at <= now()',
  )
}

export async function recordTwilioEvent(sessionId: string, form: FormData) {
  const event = parseEvent(form, sessionId)
  if (!event) return false
  const pool = await getPgPool()
  const result = await pool.query(
    `WITH matching AS (
    SELECT session_id FROM call_transcription_sessions
    WHERE session_id=$1 AND account_sid=$2 AND leg_sid=$3 AND NOT start_failed
    AND (transcription_sid IS NULL OR transcription_sid=$4) AND (expires_at IS NULL OR expires_at>now())
    FOR UPDATE
  ), inserted AS (
    INSERT INTO call_transcription_events(session_id,account_sid,transcription_sid,sequence_id,kind,occurred_at,speech_at,track,encrypted_text)
    SELECT session_id,$2,$4,$5,$6,$7,$8,$9,$10 FROM matching ON CONFLICT DO NOTHING
  ) SELECT session_id FROM matching`,
    [
      sessionId,
      event.accountSid,
      event.legSid,
      event.transcriptionSid,
      event.sequenceId,
      event.kind,
      event.occurredAt,
      event.speechAt,
      event.track,
      event.encryptedText,
    ],
  )
  return result.rowCount === 1
}

type Evidence = {
  inbound_speaker: Speaker
  start_failed: boolean
  transcription_sid: string
  sequence_id: number
  kind: string
  track: string
  encrypted_text: string | null
  spoken_at: Date
}

function status(rows: Evidence[]) {
  if (rows[0].start_failed) return 'start-failed'
  if (rows.some((row) => row.kind === 'error')) return 'error'
  if (rows.some((row) => row.kind === 'stopped')) return 'stopped'
  return 'active'
}

export async function readTwilioSnapshot(
  sessionId: string,
  ownerId: string,
  after?: string | null,
) {
  const pool = await getPgPool()
  const { rows } = await pool.query<Evidence>(
    `SELECT s.inbound_speaker,s.start_failed,s.transcription_sid,
    e.sequence_id,e.kind,e.track,e.encrypted_text,coalesce(e.speech_at,e.occurred_at) AS spoken_at
    FROM call_transcription_sessions s LEFT JOIN call_transcription_events e
    ON e.session_id=s.session_id AND e.account_sid=s.account_sid AND e.transcription_sid=s.transcription_sid
    WHERE s.session_id=$1 AND s.owner_id=$2 AND (s.expires_at IS NULL OR s.expires_at>now())
    AND (s.transcription_sid IS NOT NULL OR s.start_failed)
    ORDER BY spoken_at,e.sequence_id`,
    [sessionId, ownerId],
  )
  if (!rows.length) return null
  const revision = rows[0].kind ? rows.length + 1 : 1
  if (String(revision) === after) return 'unchanged'
  const turns = rows.flatMap((row) => {
    if (!row.encrypted_text) return []
    const id = `${row.transcription_sid}:${row.sequence_id}`
    const inbound = row.inbound_speaker
    const outbound: Speaker = inbound === 'agent' ? 'caller' : 'agent'
    return [
      {
        id,
        sequenceId: row.sequence_id,
        track: row.track,
        speaker: row.track === 'inbound_track' ? inbound : outbound,
        text: decrypt(row.encrypted_text, `${sessionId}:${id}:${row.track}`),
        timestamp: row.spoken_at.getTime(),
        isFinal: true as const,
      },
    ]
  })
  return { sessionId, revision, status: status(rows), turns }
}
