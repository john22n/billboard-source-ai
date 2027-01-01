import { getPgPool } from '@/db'
import { serverConfig } from '@/lib/config'
import { scheduleTranscriptCapture } from '@/lib/lead-transcript-capture'
import {
  deliverInitialLeadNote,
  deliverLeadNote,
  noteHash,
} from '@/lib/nutshell-notes'
import type { NoteDelivery } from '@/types/note-delivery'
import { decrypt, encrypt } from './twilio-evidence'

type Submission = { email: string; details: string[] }
type Receipt = Submission & {
  lead: Parameters<typeof deliverInitialLeadNote>[0]['lead'] & {
    createdByUserId: string
    platformCreatedAt: Date
    nutshellCreatedAt: Date
  }
}
const maxAttempts = 6

export async function reserveSubmission(
  id: string,
  owner: string,
  submission: Submission,
) {
  if (typeof id !== 'string' || !id) return 'forbidden'
  const pool = await getPgPool()
  const result = await pool.query(
    `UPDATE call_transcription_sessions SET delivery_state='creating',delivery_updated_at=now(),encrypted_submission=$4,expires_at=NULL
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
    `UPDATE call_transcription_sessions SET delivery_state=NULL,delivery_updated_at=NULL,encrypted_submission=NULL,
    expires_at=greatest(created_at+interval '7 days', disconnected_at+interval '1 day')
    WHERE session_id=$1 AND delivery_state='creating' AND delivery_attempts=0`,
    [id],
  )
}

export async function linkSubmission(id: string, submission: Receipt) {
  const encrypted = encrypt(JSON.stringify(submission), `${id}:submission`)
  const checkpoint = async () => {
    const pool = await getPgPool()
    const saved = await pool.query(
      `UPDATE call_transcription_sessions SET encrypted_submission=$3,delivery_updated_at=now()
      WHERE session_id=$1 AND owner_id=$2 AND delivery_state='creating' AND delivery_attempts=0`,
      [id, submission.lead.createdByUserId, encrypted],
    )
    if (!saved.rowCount) throw new Error('Could not save lead receipt')
  }
  await checkpoint().catch(checkpoint)
  return persistReceipt(id, submission, 0).catch(() => ({
    recoverable: false,
    noteDelivery: undefined,
  }))
}

async function persistReceipt(
  id: string,
  submission: Receipt,
  attempt: number,
) {
  const { lead, email, details } = submission
  const saved = await deliverInitialLeadNote({
    lead: {
      ...lead,
      platformCreatedAt: new Date(lead.platformCreatedAt),
      nutshellCreatedAt: new Date(lead.nutshellCreatedAt),
    },
    text: '',
    credentials: '',
    hasTranscript: false,
  })
  if (!saved.recoverable) return saved
  const pool = await getPgPool()
  const result = await pool.query(
    `UPDATE call_transcription_sessions s SET nutshell_lead_id=$3,expires_at=NULL,
    delivery_state='pending',delivery_updated_at=now(),delivery_attempts=0,encrypted_submission=$5 FROM nutshell_leads l
    WHERE s.session_id=$1 AND s.owner_id=$2 AND s.delivery_state='creating' AND s.delivery_attempts=$4
    AND l.nutshell_lead_id=$3 AND l.created_by_user_id=s.owner_id AND l.platform_created_at IS NOT NULL
    AND l.note_delivery IS NULL`,
    [
      id,
      lead.createdByUserId,
      lead.nutshellLeadId,
      attempt,
      encrypt(JSON.stringify({ email, details }), `${id}:submission`),
    ],
  )
  if (!result.rowCount) throw new Error('Could not link submitted lead')
  return saved
}

type SubmissionJob = {
  session_id: string
  encrypted_submission: string
  delivery_attempts: number
}

type NoteJob = SubmissionJob & {
  previous_state: 'pending' | 'attempting'
  nutshell_lead_id: number
  encrypted_evidence: string
  delivery_version: number
  delivery_result: NoteDelivery | null
}

type Delivery = NoteJob | (SubmissionJob & { previous_state: 'creating' })

async function deliver(job: Delivery, key: string) {
  const id = job.session_id
  const submission: Submission & { lead?: Receipt['lead'] } = JSON.parse(
    decrypt(job.encrypted_submission, `${id}:submission`),
  )
  if (job.previous_state === 'creating') {
    if (submission.lead)
      return persistReceipt(
        id,
        { ...submission, lead: submission.lead },
        job.delivery_attempts,
      )
    const pool = await getPgPool()
    await pool.query(
      `UPDATE call_transcription_sessions SET delivery_state='unresolved',delivery_updated_at=now()
      WHERE session_id=$1 AND delivery_state='creating' AND delivery_attempts=$2`,
      [id, job.delivery_attempts],
    )
    return
  }
  await deliverNote(job, submission, key)
}

async function deliverNote(job: NoteJob, submission: Submission, key: string) {
  const {
    session_id: id,
    nutshell_lead_id: leadId,
    delivery_version: version,
  } = job
  const evidence: {
    formatted: string
    captureGaps: unknown[]
    orderingUncertain?: boolean
  } = JSON.parse(decrypt(job.encrypted_evidence, `${id}:version:${version}`))
  const parts = [...submission.details, '']
  if (evidence.orderingUncertain)
    parts.push('[Speaker order is approximate]', '')
  parts.push('--- CALL TRANSCRIPT ---', '')
  if (evidence.captureGaps.length) parts.push('[Transcript incomplete]')
  if (evidence.formatted) parts.push(evidence.formatted)
  else parts.push('[No speech captured]')
  const credentials = Buffer.from(`${submission.email}:${key}`).toString(
    'base64',
  )
  const text = parts.join('\n')
  const previous =
    job.previous_state === 'attempting'
      ? {
          state: 'unknown' as const,
          noteId: job.delivery_result?.noteId ?? null,
          contentHash: noteHash(text),
          checkedAt: new Date().toISOString(),
        }
      : (job.delivery_result ?? undefined)
  const result = await deliverLeadNote(
    leadId,
    text,
    credentials,
    previous,
    !previous || previous.state === 'rejected',
    'live',
  )
  await saveDelivery(job, result, !!evidence.formatted)
}

async function saveDelivery(
  job: NoteJob,
  result: NoteDelivery & { conflict?: boolean },
  hasTranscript: boolean,
) {
  const {
    session_id: id,
    nutshell_lead_id: leadId,
    delivery_version: version,
  } = job
  const verified = result.state === 'verified'
  const retry =
    !verified && !result.conflict && job.delivery_attempts < maxAttempts
  const pool = await getPgPool()
  const saved = await pool.query(
    `WITH finished AS (
    UPDATE call_transcription_sessions SET delivery_state=CASE WHEN completed_version=$3 THEN $4 ELSE 'unresolved' END,
    delivery_updated_at=now(),delivery_result=$5
    WHERE session_id=$1 AND nutshell_lead_id=$2 AND delivery_version=$3 AND delivery_state='attempting' AND delivery_attempts=$7
    RETURNING nutshell_lead_id,delivery_state
  ) UPDATE nutshell_leads l SET note_delivery=$5,transcript_capture=CASE WHEN finished.delivery_state='verified' THEN $6::jsonb END
    FROM finished WHERE l.nutshell_lead_id=finished.nutshell_lead_id AND finished.delivery_state<>'pending'
    RETURNING finished.delivery_state`,
    [
      id,
      leadId,
      version,
      verified ? 'verified' : retry ? 'pending' : 'unresolved',
      result,
      hasTranscript
        ? {
            state: 'pending',
            attempts: 0,
            nextAttemptAt: new Date().toISOString(),
          }
        : null,
      job.delivery_attempts,
    ],
  )
  if (saved.rows[0]?.delivery_state === 'verified' && hasTranscript)
    scheduleTranscriptCapture(leadId)
}

export async function deliverTranscripts() {
  const key = serverConfig.nutshell.requireApiKey()
  const pool = await getPgPool()
  const account = serverConfig.twilio.accountSid
  await pool.query(
    `UPDATE call_transcription_sessions SET delivery_state='unresolved',delivery_updated_at=now()
    WHERE account_sid=$1 AND (
      (delivery_state IN ('verified','pending','attempting') AND delivery_version<>completed_version)
      OR (delivery_state IN ('creating','attempting') AND delivery_attempts>=$2 AND delivery_updated_at<=now()-interval '2 minutes')
    )`,
    [account, maxAttempts],
  )
  const { rows } = await pool.query<Delivery>(
    `WITH due AS (
    SELECT s.session_id,s.delivery_state AS previous_state,v.encrypted_evidence FROM call_transcription_sessions s
    LEFT JOIN call_transcription_versions v ON v.session_id=s.session_id AND v.version=s.completed_version
    WHERE s.account_sid=$1 AND s.delivery_attempts<$2 AND (
      (s.delivery_state='creating' AND s.delivery_updated_at<=now()-interval '2 minutes'*power(2,s.delivery_attempts))
      OR (s.next_attempt_at IS NULL AND v.version IS NOT NULL AND (s.delivery_version IS NULL OR s.delivery_version=v.version) AND (
        (s.delivery_state='pending' AND (s.delivery_attempts=0 OR s.delivery_updated_at<=now()-interval '1 minute'*power(2,s.delivery_attempts-1)))
        OR (s.delivery_state='attempting' AND s.delivery_updated_at<=now()-interval '2 minutes')
      ))
    )
    ORDER BY s.delivery_updated_at LIMIT 8 FOR UPDATE OF s SKIP LOCKED
  ) UPDATE call_transcription_sessions s SET delivery_state=CASE WHEN due.previous_state='creating' THEN 'creating' ELSE 'attempting' END,
    delivery_version=CASE WHEN due.previous_state<>'creating' THEN s.completed_version END,
    delivery_updated_at=now(),delivery_attempts=s.delivery_attempts+1
    FROM due WHERE s.session_id=due.session_id
    RETURNING s.session_id,s.nutshell_lead_id,s.encrypted_submission,s.delivery_version,due.encrypted_evidence,
    due.previous_state,s.delivery_result,s.delivery_attempts`,
    [account, maxAttempts],
  )
  const results = await Promise.allSettled(rows.map((job) => deliver(job, key)))
  if (results.some((result) => result.status === 'rejected'))
    throw new Error('Delivery unavailable')
  return { processed: rows.length }
}
