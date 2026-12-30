import twilio from 'twilio'
import { getPgPool } from '@/db'
import { serverConfig } from '@/lib/config'
import { decrypt, evidenceKey, parseEvent } from './twilio-evidence'
import type { Speaker } from './config'
import type { CaptureGap } from './integrity'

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
      inboundTrackLabel:
        bridge.inboundSpeaker === 'agent' ? 'Agent' : 'Customer',
      outboundTrackLabel:
        bridge.inboundSpeaker === 'agent' ? 'Customer' : 'Agent',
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
    `UPDATE call_transcription_sessions SET transcription_sid=$2,start_failed=$3,
    finalization_claim=NULL, next_attempt_at=CASE WHEN disconnected_at IS NOT NULL THEN now() END,
    revision=revision+1 WHERE session_id=$1`,
    [bridge.reservationSid, sid, !sid],
  )
  if (!sid) console.error('Twilio transcription start failed')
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
    RETURNING session_id
  ), refreshed AS (
    UPDATE call_transcription_sessions SET revision=revision+1, finalization_claim=NULL,
    next_attempt_at=CASE WHEN disconnected_at IS NOT NULL THEN now() END,
    recovery_attempts=CASE WHEN next_attempt_at IS NULL THEN 0 ELSE recovery_attempts END
    WHERE session_id IN (SELECT session_id FROM inserted)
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

export type Evidence = {
  inbound_speaker: Speaker
  start_failed: boolean
  transcription_sid: string
  revision: number
  next_attempt_at: Date | null
  completed_version: number | null
  encrypted_evidence: string | null
  capture_gaps: CaptureGap[] | null
  sequence_id: number
  kind: string
  track: string
  encrypted_text: string | null
  spoken_at: Date
}

function status(rows: Evidence[]) {
  if (rows[0].next_attempt_at) return 'finalizing'
  if (rows[0].completed_version)
    return rows[0].capture_gaps?.length ? 'incomplete' : 'complete'
  if (rows[0].start_failed) return 'start-failed'
  if (rows.some((row) => row.kind === 'error')) return 'error'
  if (rows.some((row) => row.kind === 'stopped')) return 'stopped'
  return 'active'
}

export async function readEvidence(sessionId: string, ownerId: string) {
  const pool = await getPgPool()
  const { rows } = await pool.query<Evidence>(
    `SELECT s.inbound_speaker,s.start_failed,s.transcription_sid,s.revision,s.next_attempt_at,s.completed_version,
    CASE WHEN row_number() OVER (ORDER BY e.sequence_id)=1 THEN v.encrypted_evidence END AS encrypted_evidence, v.capture_gaps,
    e.sequence_id,e.kind,e.track,e.encrypted_text,coalesce(e.speech_at,e.occurred_at) AS spoken_at
    FROM call_transcription_sessions s LEFT JOIN call_transcription_events e
    ON e.session_id=s.session_id AND e.account_sid=s.account_sid AND e.transcription_sid=s.transcription_sid
    LEFT JOIN call_transcription_versions v ON v.session_id=s.session_id AND v.version=s.completed_version
    WHERE s.session_id=$1 AND s.owner_id=$2 AND (s.expires_at IS NULL OR s.expires_at>now())
    AND (s.transcription_sid IS NOT NULL OR s.start_failed OR s.completed_version IS NOT NULL OR s.next_attempt_at IS NOT NULL)
    ORDER BY e.sequence_id`,
    [sessionId, ownerId],
  )
  return rows
}

export function streamedTurns(sessionId: string, rows: Evidence[]) {
  const last = new Map<string, number>()
  return rows
    .flatMap((row) => {
      if (!row.encrypted_text) return []
      const id = `${row.transcription_sid}:${row.sequence_id}`
      const inbound = row.inbound_speaker
      const outbound: Speaker = inbound === 'agent' ? 'caller' : 'agent'
      const timestamp = Math.max(
        last.get(row.track) ?? 0,
        row.spoken_at.getTime(),
      )
      last.set(row.track, timestamp)
      return [
        {
          id,
          sequenceId: row.sequence_id,
          track: row.track,
          speaker: row.track === 'inbound_track' ? inbound : outbound,
          text: decrypt(row.encrypted_text, `${sessionId}:${id}:${row.track}`),
          timestamp,
          isFinal: true as const,
        },
      ]
    })
    .sort((a, b) => a.timestamp - b.timestamp || a.sequenceId - b.sequenceId)
}

export type TwilioTurn = ReturnType<typeof streamedTurns>[number]

export function previousEvidence(sessionId: string, row: Evidence) {
  if (!row.encrypted_evidence) return null
  return JSON.parse(
    decrypt(
      row.encrypted_evidence,
      `${sessionId}:version:${row.completed_version}`,
    ),
  ) as { turns: TwilioTurn[]; captureGaps: CaptureGap[] }
}

export async function readTwilioSnapshot(
  sessionId: string,
  ownerId: string,
  after?: string | null,
) {
  const rows = await readEvidence(sessionId, ownerId)
  if (!rows.length) return null
  const { revision, completed_version } = rows[0]
  if (String(revision) === after) return 'unchanged'
  const previous = previousEvidence(sessionId, rows[0])
  return {
    sessionId,
    revision,
    status: status(rows),
    completedVersion: completed_version,
    captureGaps: previous?.captureGaps ?? [],
    turns: previous?.turns ?? streamedTurns(sessionId, rows),
  }
}
