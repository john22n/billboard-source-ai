import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import twilio from 'twilio'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { POST as dial } from '../simultaneous-dial/route'
import { POST as answer } from './route'

const provider = vi.hoisted(() => ({
  create: vi.fn(),
  calls: vi.fn(),
  fetch: vi.fn(),
  update: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('twilio', async (original) => {
  const sdk = await original<{ default: typeof twilio }>()
  return {
    default: Object.assign(
      () => ({
        httpClient: { lastResponse: { headers: { etag: '1' } } },
        taskrouter: {
          v1: {
            workspaces: () => ({
              tasks: () => ({
                fetch: provider.fetch,
                update: provider.update,
                reservations: () => ({
                  fetch: async () => ({
                    workerSid: 'WKrep',
                    reservationStatus: 'accepted',
                  }),
                }),
              }),
            }),
          },
        },
        calls: provider.calls,
      }),
      sdk.default,
    ),
  }
})
let owner: string | null = 'rep'
vi.mock('@/lib/auth', () => ({
  getSession: async () =>
    owner && { userId: owner, taskRouterWorkerSid: 'WKrep' },
}))
let pool: Pool
vi.mock('@/db', () => ({ getPgPool: async () => pool }))

const origin = 'https://voice.example.test'
const token = 'test-signing-key'
const account = 'ACtest'
const enabled =
  process.env.TEST_VOICE_POSTGRES === '1' && process.env.PGHOST === 'localhost'
const snapshotEntry = '../../call-transcription/route'
const eventEntry = '../../call-transcription/events/route'

function signed(url: string, params: Record<string, string>) {
  return new Request(url, {
    method: 'POST',
    body: new URLSearchParams(params),
    headers: {
      'X-Twilio-Signature': twilio.getExpectedTwilioSignature(
        token,
        url,
        params,
      ),
    },
  })
}

async function offer(reservationSid: string) {
  vi.stubEnv('TWILIO_LIVE_TRANSCRIPTION_ENABLED', 'true')
  const url = `${origin}/api/taskrouter/simultaneous-dial?taskSid=WTtask&workerSid=WKrep&workspaceSid=WSworkspace&reservationSid=${reservationSid}&clientIdentity=rep&cellPhone=123`
  const xml = await (await dial(signed(url, { AccountSid: account }))).text()
  expect(xml).toContain(
    `<Parameter name="transcriptionSession" value="${reservationSid}"`,
  )
  vi.stubEnv('TWILIO_LIVE_TRANSCRIPTION_ENABLED', 'false')
  const status = xml
    .match(/<Client statusCallback="([^"]+)/)![1]
    .replaceAll('&amp;', '&')
  const parent = `CAparent${reservationSid}`
  provider.fetch.mockResolvedValue({
    assignmentStatus: 'assigned',
    attributes: JSON.stringify({
      call_sid: parent,
      call_offer: {
        workerSid: 'WKrep',
        reservationSid,
        mode: 'simultaneous',
        status: 'ringing',
        channel: null,
      },
    }),
  })
  return () =>
    answer(
      signed(status, {
        AccountSid: account,
        CallSid: `CAleg${reservationSid}`,
        ParentCallSid: parent,
        CallStatus: 'in-progress',
      }),
    )
}

beforeAll(async () => {
  vi.stubEnv('TWILIO_ACCOUNT_SID', account)
  vi.stubEnv('TWILIO_AUTH_TOKEN', token)
  vi.stubEnv('TWILIO_INTELLIGENCE_SERVICE_SID', 'GAtest')
  vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  vi.stubEnv(
    'LEAD_CAPTURE_ENCRYPTION_KEY',
    Buffer.alloc(32, 1).toString('base64'),
  )
  provider.calls.mockReturnValue({
    transcriptions: { create: provider.create },
  })
  if (!enabled) return
  pool = new Pool()
  await pool.query(
    `CREATE TABLE "User" (id varchar(21) PRIMARY KEY, taskrouter_worker_sid text); INSERT INTO "User" VALUES ('rep','WKrep')`,
  )
})

afterAll(async () => {
  await pool?.end()
  vi.unstubAllEnvs()
})

it('pins a single provider in the dial instructions before the browser connects', async () => {
  await offer('WRaccepted')
})

it.skipIf(!enabled)(
  'replays signed events only to the accepting rep, preserving repeated speech and late finals',
  async () => {
    const connect = await offer('WRaccepted')
    await pool.query(
      readFileSync('drizzle/0034_call_transcription.sql', 'utf8'),
    )
    await pool.query(
      readFileSync('drizzle/0035_finalize_transcriptions.sql', 'utf8'),
    )
    const { GET } = await import(snapshotEntry)
    const { POST } = await import(eventEntry)
    const read = (suffix = '') =>
      GET(
        new Request(
          `${origin}/api/call-transcription?sessionId=WRaccepted${suffix}`,
        ),
      )
    let callback = ''
    function event(
      sequence: number,
      kind: string,
      fields: Record<string, string> = {},
    ) {
      return signed(callback, {
        AccountSid: account,
        CallSid: 'CAlegWRaccepted',
        TranscriptionSid: 'GTtest',
        SequenceId: String(sequence),
        TranscriptionEvent: `transcription-${kind}`,
        Timestamp: `2026-01-01T10:00:0${sequence}.000Z`,
        ...fields,
      })
    }
    const early: number[] = []
    provider.create.mockImplementationOnce(async (options) => {
      callback = options.statusCallbackUrl
      early.push(
        (await POST(event(1, 'started'))).status,
        (
          await POST(
            event(2, 'content', {
              Final: 'true',
              Track: 'inbound_track',
              TranscriptionData: JSON.stringify({ transcript: 'Good morning' }),
            }),
          )
        ).status,
        (await read()).status,
      )
      return { sid: 'GTtest' }
    })
    expect((await connect()).status).toBe(204)
    await connect()
    expect(provider.calls).toHaveBeenCalledWith('CAlegWRaccepted')
    expect(provider.create).toHaveBeenCalledTimes(1)
    expect(provider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        track: 'both_tracks',
        speechModel: 'nova-3',
        transcriptionEngine: 'deepgram',
        languageCode: 'en-US',
        intelligenceService: 'GAtest',
      }),
    )
    expect(early).toEqual([204, 204, 404])
    expect((await (await read()).json()).turns).toMatchObject([
      { speaker: 'agent', text: 'Good morning' },
    ])
    const forged = event(2, 'stopped')
    forged.headers.set('X-Twilio-Signature', 'invalid')
    expect((await POST(forged)).status).toBe(403)
    const mismatches: Record<string, string>[] = [
      { AccountSid: 'ACother' },
      { CallSid: 'CAother' },
      { TranscriptionSid: 'GTother' },
    ]
    for (const fields of mismatches) {
      expect((await POST(event(2, 'stopped', fields))).status).toBe(403)
    }
    const dialogue = [
      ['agent', 'Good morning'],
      ['caller', 'Denver'],
      ['agent', 'Yes'],
      ['caller', 'Denver'],
      ['agent', 'Confirmed'],
    ]
    await POST(event(7, 'stopped'))
    for (const i of [2, 0, 1, 1, 3, 4]) {
      const [speaker, transcript] = dialogue[i]
      expect(
        (
          await POST(
            event(i + 2, 'content', {
              Final: 'true',
              Track: speaker === 'agent' ? 'inbound_track' : 'outbound_track',
              TranscriptionData: JSON.stringify({ transcript }),
            }),
          )
        ).status,
      ).toBe(204)
    }
    const snapshot = await (await read()).json()
    expect(snapshot.status).toBe('stopped')
    expect(
      snapshot.turns.map(
        ({ speaker, text }: { speaker: string; text: string }) => [
          speaker,
          text,
        ],
      ),
    ).toEqual(dialogue)
    expect((await read(`&after=${snapshot.revision}`)).status).toBe(204)
    vi.stubEnv(
      'LEAD_CAPTURE_ENCRYPTION_KEY',
      Buffer.alloc(32, 2).toString('base64'),
    )
    expect((await read()).status).toBe(503)
    vi.stubEnv(
      'LEAD_CAPTURE_ENCRYPTION_KEY',
      Buffer.alloc(32, 1).toString('base64'),
    )
    expect((await POST(event(8, 'error'))).status).toBe(204)
    expect(
      (await (await read(`&after=${snapshot.revision}`)).json()).status,
    ).toBe('error')
    owner = 'other'
    expect((await read()).status).toBe(404)
    owner = null
    expect((await read()).status).toBe(401)
    owner = 'rep'
    const failed = await offer('WRfailed')
    provider.create.mockRejectedValueOnce(new Error('provider unavailable'))
    expect((await failed()).status).toBe(204)
    const failure = await GET(
      new Request(`${origin}/api/call-transcription?sessionId=WRfailed`),
    )
    expect((await failure.json()).status).toBe('start-failed')
  },
)
