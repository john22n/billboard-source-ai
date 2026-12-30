import { getPgPool } from '@/db'
import { serverConfig } from '@/lib/config'
import { scheduleTranscriptCapture } from '@/lib/lead-transcript-capture'
import { deliverLeadNote } from '@/lib/nutshell-notes'
import { decrypt, encrypt } from './twilio-evidence'

type Submission = { email: string; details: string[] }

export async function reserveSubmission(
  id: string,
  owner: string,
  submission: Submission,
) {
  if (typeof id !== 'string' || !id) return 'forbidden'
  const pool = await getPgPool()
  const result = await pool.query(
    `UPDATE call_transcription_sessions SET delivery_state='creating',delivery_updated_at=now(),encrypted_submission=$4
    WHERE session_id=$1 AND owner_id=$2 AND account_sid=$3 AND disconnected_at IS NOT NULL
    AND expires_at>now() AND delivery_state IS NULL`,
    [
      id,
      owner,
      serverConfig.twilio.accountSid,
      encrypt(JSON.stringify(submission), `${id}:submission`),
    ],
  )
  if (result.rowCount) return 'reserved'
  const existing = await pool.query(
    `SELECT 1 FROM call_transcription_sessions
    WHERE session_id=$1 AND owner_id=$2 AND delivery_state IS NOT NULL`,
    [id, owner],
  )
  return existing.rowCount ? 'duplicate' : 'forbidden'
}

export async function releaseSubmission(id: string) {
  const pool = await getPgPool()
  await pool.query(
    `UPDATE call_transcription_sessions SET delivery_state=NULL,delivery_updated_at=NULL,encrypted_submission=NULL
    WHERE session_id=$1 AND delivery_state='creating'`,
    [id],
  )
}

export async function linkSubmission(
  id: string,
  owner: string,
  leadId: number,
) {
  const pool = await getPgPool()
  const result = await pool.query(
    `UPDATE call_transcription_sessions s SET nutshell_lead_id=$3,expires_at=NULL,
    delivery_state='pending',delivery_updated_at=now() FROM nutshell_leads l
    WHERE s.session_id=$1 AND s.owner_id=$2 AND s.delivery_state='creating'
    AND l.nutshell_lead_id=$3 AND l.created_by_user_id=s.owner_id AND l.platform_created_at IS NOT NULL
    AND l.note_delivery IS NULL`,
    [id, owner, leadId],
  )
  if (!result.rowCount) throw new Error('Could not link submitted lead')
}

type Delivery = {
  session_id: string
  nutshell_lead_id: number
  encrypted_submission: string
  encrypted_evidence: string
  delivery_version: number
}

async function deliver(job: Delivery, key: string) {
  const {
    session_id: id,
    nutshell_lead_id: leadId,
    delivery_version: version,
  } = job
  const submission: Submission = JSON.parse(
    decrypt(job.encrypted_submission, `${id}:submission`),
  )
  const evidence: { formatted: string; captureGaps: unknown[] } = JSON.parse(
    decrypt(job.encrypted_evidence, `${id}:version:${version}`),
  )
  const parts = [...submission.details, '', '--- CALL TRANSCRIPT ---', '']
  if (evidence.captureGaps.length) parts.push('[Transcript incomplete]')
  if (evidence.formatted) parts.push(evidence.formatted)
  else parts.push('[No speech captured]')
  const credentials = Buffer.from(`${submission.email}:${key}`).toString(
    'base64',
  )
  const result = await deliverLeadNote(
    leadId,
    parts.join('\n'),
    credentials,
    undefined,
    true,
  )
  const verified = result.state === 'verified'
  const pool = await getPgPool()
  const saved = await pool.query(
    `WITH finished AS (
    UPDATE call_transcription_sessions SET delivery_state=$4,delivery_updated_at=now()
    WHERE session_id=$1 AND nutshell_lead_id=$2 AND delivery_version=$3 AND delivery_state='attempting'
    RETURNING nutshell_lead_id
  ) UPDATE nutshell_leads l SET note_delivery=$5,transcript_capture=$6
    FROM finished WHERE l.nutshell_lead_id=finished.nutshell_lead_id`,
    [
      id,
      leadId,
      version,
      verified ? 'verified' : 'unresolved',
      result,
      evidence.formatted
        ? {
            state: 'pending',
            attempts: 0,
            nextAttemptAt: new Date().toISOString(),
          }
        : null,
    ],
  )
  if (saved.rowCount && verified && evidence.formatted)
    scheduleTranscriptCapture(leadId)
}

export async function deliverTranscripts() {
  const key = serverConfig.nutshell.requireApiKey()
  const pool = await getPgPool()
  const { rows } = await pool.query<Delivery>(`WITH due AS (
    SELECT s.session_id,v.encrypted_evidence FROM call_transcription_sessions s
    JOIN call_transcription_versions v ON v.session_id=s.session_id AND v.version=s.completed_version
    WHERE s.delivery_state='pending' AND s.next_attempt_at IS NULL
    ORDER BY s.delivery_updated_at LIMIT 8 FOR UPDATE OF s SKIP LOCKED
  ) UPDATE call_transcription_sessions s SET delivery_state='attempting',delivery_version=s.completed_version,delivery_updated_at=now()
    FROM due WHERE s.session_id=due.session_id
    RETURNING s.session_id,s.nutshell_lead_id,s.encrypted_submission,s.delivery_version,due.encrypted_evidence`)
  const results = await Promise.allSettled(rows.map((job) => deliver(job, key)))
  if (results.some((result) => result.status === 'rejected'))
    throw new Error('Delivery unavailable')
  return { processed: rows.length }
}
