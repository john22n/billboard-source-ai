import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { closeDb, getPgPool } from '@/db'
import {
  recordTwilioEvent,
  readTwilioSnapshot,
} from '@/packages/call-transcription/server'
import {
  reportTwilioSessions,
  type TwilioSessionObservation,
} from '@/packages/call-transcription/operations'
import { GET } from './route'

const request = (token = 'private-token') =>
  new Request('https://example.test', {
    headers: { authorization: `Bearer ${token}` },
  })

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('counts each session once, replacing estimates with actual charges and separating delivery from capture', () => {
  const captured: TwilioSessionObservation = {
    sessionId: 'secret-owner',
    started: true,
    startFailed: false,
    providerError: false,
    firstFinalMs: 1100,
    elapsedMs: 60000,
    missingTracks: 0,
    finalizationMs: 64000,
    recoveryAttempts: 2,
    delivery: 'verified',
    actualUsdMicros: 30000,
  }
  const report = reportTwilioSessions(
    [
      { ...captured, actualUsdMicros: null, delivery: 'unresolved' },
      captured,
      {
        ...captured,
        sessionId: 'other',
        firstFinalMs: 12000,
        missingTracks: 1,
        finalizationMs: null,
        recoveryAttempts: 3,
        delivery: 'unresolved',
        actualUsdMicros: null,
      },
    ],
    20000,
  )
  expect(report).toMatchObject({
    starts: 2,
    firstFinalMs: { count: 2, max: 12000 },
    finalizationMs: { count: 1, max: 64000 },
    missingTracks: 1,
    recoveryAttempts: 5,
    unresolvedDeliveries: 1,
    verifiedNotes: 1,
    usage: {
      provider: 'twilio',
      actualUsdMicros: 30000,
      estimatedUsdMicros: 20000,
    },
    alerts: expect.arrayContaining([
      'slow-first-final',
      'slow-finalization',
      'missing-tracks',
      'unresolved-delivery',
    ]),
  })
  expect(JSON.stringify(report)).not.toContain('secret-owner')
})

it('fails closed without scheduler credentials and never logs a database exception', async () => {
  vi.stubEnv('CRON_SECRET', '')
  expect((await GET(request())).status).toBe(503)
  vi.stubEnv('CRON_SECRET', 'private-token')
  expect((await GET(request('wrong'))).status).toBe(401)
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(await import('@/db'), 'getPgPool').mockRejectedValueOnce(
    new Error('private-token'),
  )
  const failure = await GET(request())
  expect(failure.status).toBe(503)
  expect(
    JSON.stringify([errors.mock.calls, await failure.json()]),
  ).not.toContain('private-token')
})

it.runIf(process.env.BILLBOARD_DB_TEST === '1')(
  'expires only due evidence, reporting encrypted final callbacks once after replay and restart',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'health-'))
    const run = (cmd: string, ...args: string[]) =>
      execFileSync(cmd, ['-D', directory, ...args], { stdio: 'pipe' })
    run('initdb', '-U', 'postgres', '-A', 'trust', '--no-locale')
    run(
      'pg_ctl',
      '-l',
      join(directory, 'server.log'),
      '-o',
      `-h '' -k ${directory}`,
      '-w',
      'start',
    )
    try {
      vi.stubEnv('DATABASE_DRIVER', 'postgres')
      vi.stubEnv(
        'DATABASE_URL',
        `postgresql://postgres@localhost/postgres?host=${encodeURIComponent(directory)}`,
      )
      vi.stubEnv('CRON_SECRET', 'private-token')
      vi.stubEnv(
        'LEAD_CAPTURE_ENCRYPTION_KEY',
        Buffer.alloc(32, 5).toString('base64'),
      )
      vi.stubEnv('TWILIO_ACCOUNT_SID', 'private-account')
      vi.stubEnv('TWILIO_TRANSCRIPTION_USD_MICROS_PER_MINUTE', '25000')
      const db = await getPgPool()
      await db.query(
        `CREATE TABLE "User" (id varchar(21) PRIMARY KEY); INSERT INTO "User" VALUES ('private-owner')`,
      )
      await db.query(
        readFileSync('drizzle/0034_call_transcription.sql', 'utf8'),
      )
      await db.query(
        readFileSync('drizzle/0035_finalize_transcriptions.sql', 'utf8'),
      )
      await db.query(
        'CREATE TABLE nutshell_leads (nutshell_lead_id integer PRIMARY KEY)',
      )
      await db.query(
        readFileSync('drizzle/0036_deliver_transcripts.sql', 'utf8'),
      )
      await db.query(`INSERT INTO call_transcription_sessions
      (session_id,account_sid,parent_call_sid,leg_sid,task_sid,worker_sid,inbound_speaker,owner_id,transcription_sid,expires_at)
      SELECT id,'private-account',id,id,id,id,'caller','private-owner',id,expiry FROM
      (VALUES ('private-linked',null), ('private-future',now()+interval '1 hour'), ('private-due',now()), ('private-pending',now())) AS sessions(id,expiry)`)
      await db.query(
        `UPDATE call_transcription_sessions SET next_attempt_at=now() WHERE session_id='private-pending'`,
      )
      const output = vi.spyOn(console, 'info').mockImplementation(() => {})
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const start = Date.now() - 60000
      for (const [sequence, kind, offset] of [
        [1, 'started', 0],
        [2, 'partial', 300],
        [3, 'content', 1500],
        [4, 'stopped', 60000],
        [3, 'content', 1500],
      ] as const) {
        const form = new FormData()
        for (const [key, value] of Object.entries({
          AccountSid: 'private-account',
          CallSid: 'private-linked',
          TranscriptionSid: 'private-linked',
          SequenceId: String(sequence),
          Timestamp: new Date(start + offset).toISOString(),
          TranscriptionEvent: `transcription-${kind === 'partial' ? 'content' : kind}`,
          Track: 'inbound_track',
          Final: String(kind !== 'partial'),
          TranscriptionData: JSON.stringify({ transcript: 'private-dialogue' }),
        }))
          form.set(key, value)
        expect(await recordTwilioEvent('private-linked', form)).toBe(true)
      }
      expect(await readTwilioSnapshot('private-linked', 'other')).toBeNull()
      expect(
        JSON.stringify(
          (
            await db.query(
              'SELECT encrypted_text FROM call_transcription_events',
            )
          ).rows,
        ),
      ).not.toContain('private-dialogue')
      await db.query(`UPDATE call_transcription_sessions SET disconnected_at=now()-interval '65 seconds',
        recovery_attempts=3,completed_version=1,delivery_state='verified',delivery_version=1 WHERE session_id='private-linked';
        UPDATE call_transcription_sessions SET delivery_state='unresolved',expires_at=NULL WHERE session_id='private-future';
        INSERT INTO call_transcription_versions(session_id,version,encrypted_evidence,capture_gaps)
        VALUES ('private-linked',1,'private-evidence','[]')`)
      const response = await GET(request())
      expect(response.headers.get('cache-control')).toBe('no-store')
      const report = await response.json()
      expect(report).toMatchObject({
        expired: 1,
        starts: 1,
        firstFinalMs: { count: 1, max: 1500 },
        usage: {
          provider: 'twilio',
          elapsedMs: 60000,
          actualUsdMicros: null,
          estimatedUsdMicros: 25000,
        },
        recoveryAttempts: 2,
        finalizationMs: { count: 1, max: 65000 },
        missingTracks: 0,
        verifiedNotes: 1,
        unresolvedDeliveries: 1,
        alerts: ['slow-finalization', 'unresolved-delivery'],
      })
      expect(warnings).toHaveBeenCalledWith('transcription-health', report)
      expect(
        JSON.stringify([report, output.mock.calls, warnings.mock.calls]),
      ).not.toContain('private-')
      expect(
        (
          await db.query(
            'SELECT session_id FROM call_transcription_sessions ORDER BY 1',
          )
        ).rows,
      ).toEqual([
        { session_id: 'private-future' },
        { session_id: 'private-linked' },
        { session_id: 'private-pending' },
      ])
      await closeDb()
      expect(await (await GET(request())).json()).toEqual({
        ...report,
        expired: 0,
      })
      await (
        await getPgPool()
      )
        .query(`UPDATE call_transcription_sessions SET created_at=now()-interval '2 days';
        UPDATE call_transcription_sessions SET completed_version=2 WHERE session_id='private-linked'`)
      expect(await (await GET(request())).json()).toMatchObject({
        starts: 0,
        unresolvedDeliveries: 2,
        alerts: ['unresolved-delivery'],
        usage: { elapsedMs: null, estimatedUsdMicros: null },
      })
    } finally {
      await closeDb()
      run('pg_ctl', '-m', 'fast', '-w', 'stop')
      rmSync(directory, { recursive: true, force: true })
    }
  },
  15000,
)
