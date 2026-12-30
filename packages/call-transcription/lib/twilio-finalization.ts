import twilio from 'twilio'
import { getPgPool } from '@/db'
import { serverConfig } from '@/lib/config'
import { previousEvidence, readEvidence } from './twilio'
import { decrypt, encrypt } from './twilio-evidence'
import { persistedTranscript, reconcile } from './twilio-reconciliation'

export async function disconnectTwilioTranscription(
  taskSid: string | null,
  form: FormData,
  conferenceSession?: string,
) {
  const account = form.get('AccountSid')
  if (!taskSid || !account || account !== serverConfig.twilio.accountSid) return
  const save = () =>
    markDisconnected(
      account,
      taskSid,
      conferenceSession,
      form.get('CallSid'),
      form.get('ParentCallSid'),
    )
  await save().catch(save)
}

async function markDisconnected(
  account: string,
  taskSid: string,
  session?: string,
  leg?: FormDataEntryValue | null,
  parent?: FormDataEntryValue | null,
) {
  const pool = await getPgPool()
  await pool.query(
    `UPDATE call_transcription_sessions SET disconnected_at=now(), next_attempt_at=now(),revision=revision+1,
    expires_at=CASE WHEN expires_at IS NOT NULL THEN greatest(expires_at,now()+interval '1 day') END
    WHERE account_sid=$1 AND task_sid=$2 AND disconnected_at IS NULL AND (expires_at IS NULL OR expires_at>now())
    AND (session_id=$3 OR (leg_sid=$4 AND parent_call_sid=$5))`,
    [account, taskSid, session, leg, parent],
  )
}

async function recoverDisconnects() {
  const pool = await getPgPool()
  const { rows } = await pool.query<{
    task_sid: string
    session_id: string
    leg_sid: string
  }>(
    `SELECT task_sid,session_id,leg_sid FROM call_transcription_sessions
     WHERE account_sid=$1 AND disconnected_at IS NULL AND created_at<=now()-interval '1 minute'
     AND expires_at>now() ORDER BY random() LIMIT 8`,
    [serverConfig.twilio.accountSid],
  )
  if (!rows.length) return
  const { accountSid, authToken } =
    serverConfig.twilio.requireAccountCredentials()
  const client = twilio(accountSid, authToken, { timeout: 5000 })
  const results = await Promise.allSettled(
    rows.map(async (row) => {
      const leg = await client.calls(row.leg_sid).fetch()
      if (
        leg.sid === row.leg_sid &&
        leg.accountSid === accountSid &&
        leg.status === 'completed'
      )
        await markDisconnected(accountSid, row.task_sid, row.session_id)
    }),
  )
  if (results.some((result) => result.status === 'rejected'))
    console.error('Transcription disconnect verification unavailable')
}

type Job = {
  session_id: string
  owner_id: string
  finalization_claim: string
  recovery_attempts: number
  encrypted_provider: string | null
}

async function claim() {
  const pool = await getPgPool()
  const result = await pool.query<Job>(
    `WITH due AS (
    SELECT session_id FROM call_transcription_sessions WHERE next_attempt_at<=now() AND account_sid=$1
    AND (expires_at IS NULL OR expires_at>now()) ORDER BY next_attempt_at LIMIT 8 FOR UPDATE SKIP LOCKED
  ) UPDATE call_transcription_sessions s SET finalization_claim=gen_random_uuid(),next_attempt_at=now()+interval '2 minutes',recovery_attempts=recovery_attempts+1
    FROM due WHERE s.session_id=due.session_id RETURNING s.session_id,owner_id,finalization_claim,recovery_attempts,encrypted_provider`,
    [serverConfig.twilio.accountSid],
  )
  return result.rows
}

async function finalize(job: Job) {
  const pool = await getPgPool()
  const id = job.session_id
  const rows = await readEvidence(id, job.owner_id)
  if (!rows.length) return
  const previous = previousEvidence(id, rows[0])
  const key = `${id}:provider`
  const cached = job.encrypted_provider
    ? (JSON.parse(decrypt(job.encrypted_provider, key)) as Awaited<
        ReturnType<typeof persistedTranscript>
      >)
    : null
  const saved = (await persistedTranscript(rows[0]).catch(() => null)) ?? cached
  const provider = saved ? encrypt(JSON.stringify(saved), key) : null
  const evidence = reconcile(id, rows, saved)
  if (evidence.captureGaps.length && job.recovery_attempts < 6) {
    await pool.query(
      `UPDATE call_transcription_sessions SET finalization_claim=NULL,encrypted_provider=$3,
      next_attempt_at=now()+interval '1 minute'*power(2,recovery_attempts-1) WHERE session_id=$1 AND finalization_claim=$2`,
      [id, job.finalization_claim, provider],
    )
    return
  }
  const changed = JSON.stringify(previous) !== JSON.stringify(evidence)
  const version = (rows[0].completed_version ?? 0) + Number(changed)
  await pool.query(
    `WITH finished AS (
    UPDATE call_transcription_sessions SET finalization_claim=NULL,next_attempt_at=NULL,completed_version=$3,
      encrypted_provider=$4,revision=revision+1 WHERE session_id=$1 AND finalization_claim=$2 RETURNING session_id,completed_version
    ) INSERT INTO call_transcription_versions(session_id,version,encrypted_evidence,capture_gaps)
    SELECT session_id,completed_version,$5,$6 FROM finished WHERE $7`,
    [
      id,
      job.finalization_claim,
      version,
      provider,
      encrypt(JSON.stringify(evidence), `${id}:version:${version}`),
      JSON.stringify(evidence.captureGaps),
      changed,
    ],
  )
}

export async function finalizeTwilioTranscriptions() {
  await recoverDisconnects()
  const jobs = await claim()
  const results = await Promise.allSettled(jobs.map(finalize))
  if (results.some((result) => result.status === 'rejected'))
    throw new Error('Finalization unavailable')
  return { processed: jobs.length }
}
