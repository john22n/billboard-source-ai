import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import twilio from 'twilio'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { reserveSubmission } from '@/packages/call-transcription/delivery'
import { POST as assign } from '../assignment/route'
import { POST as conference } from '../call-complete/route'
import { POST as screen } from '../cell-screen/route'
import { POST as confirm } from '../cell-screen-accept/route'
import { POST as dial } from '../simultaneous-dial/route'
import { POST as answer } from './route'

const provider = vi.hoisted(() => ({
  cell: vi.fn(),
  create: vi.fn(),
  calls: vi.fn(),
  fetch: vi.fn(),
  participants: vi.fn(),
  update: vi.fn(),
}))
vi.mock('@/lib/dal', () => ({ getUserCellPhoneByEmail: provider.cell }))
const pending: Array<() => Promise<void>> = []
vi.mock('next/server', () => ({
  after: (run: () => Promise<void>) => pending.push(run),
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
        conferences: () => ({ participants: { list: provider.participants } }),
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
const database = vi.fn(async () => pool)
vi.mock('@/db', () => ({ getPgPool: () => database() }))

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
  return (leg = `CAleg${reservationSid}`) =>
    answer(
      signed(status, {
        AccountSid: account,
        CallSid: leg,
        ParentCallSid: parent,
        CallStatus: 'in-progress',
      }),
    )
}

beforeAll(async () => {
  vi.stubEnv('TASKROUTER_ACTIVITY_AVAILABLE_SID', 'WAavailable')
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
  await pool.query(readFileSync('drizzle/0034_call_transcription.sql', 'utf8'))
  await pool.query(
    readFileSync('drizzle/0035_finalize_transcriptions.sql', 'utf8'),
  )
  await pool.query(
    'CREATE TABLE nutshell_leads (nutshell_lead_id integer PRIMARY KEY)',
  )
  await pool.query(readFileSync('drizzle/0036_deliver_transcripts.sql', 'utf8'))
  await pool.query(
    readFileSync('drizzle/0037_recover_transcript_delivery.sql', 'utf8'),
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

it.skipIf(!enabled)(
  'recovers a transient storage failure on the accepted leg only',
  async () => {
    const connect = await offer('WRretry')
    let attributes = (await provider.fetch()).attributes
    provider.fetch.mockImplementation(async () => ({
      assignmentStatus: 'assigned',
      attributes,
    }))
    provider.update.mockImplementation(({ attributes: next }) => {
      attributes = next
    })
    provider.create.mockClear().mockResolvedValue({ sid: 'GTretry' })
    database
      .mockRejectedValueOnce(new Error('Temporary outage'))
      .mockRejectedValueOnce(new Error('Temporary outage'))
    expect((await connect()).status).toBe(204)
    expect(
      JSON.parse(attributes).call_offer.transcriptionSession,
    ).toBeUndefined()
    await connect('CAloser')
    expect(provider.create).not.toHaveBeenCalled()
    await connect()
    await connect()
    const { GET } = await import(snapshotEntry)
    const response = await GET(
      new Request(`${origin}/api/call-transcription?sessionId=WRretry`),
    )
    expect(response.status).toBe(200)
    expect(provider.create).toHaveBeenCalledTimes(1)
  },
)

it.each(['main', 'direct'])(
  'pins the %s conference invitation before a worker joins',
  async (callType) => {
    vi.stubEnv('TWILIO_LIVE_TRANSCRIPTION_ENABLED', 'true')
    provider.cell.mockResolvedValue(null)
    const result = await (
      await assign(
        signed(`${origin}/api/taskrouter/assignment`, {
          AccountSid: account,
          TaskSid: 'WTtask',
          WorkspaceSid: 'WSworkspace',
          WorkerSid: 'WKrep',
          ReservationSid: 'WRjoin',
          WorkerAttributes: JSON.stringify({ contact_uri: 'client:rep' }),
          TaskAttributes: JSON.stringify({ callType, call_sid: 'CAparent' }),
        }),
      )
    ).json()
    expect(result.to).toBe('client:rep?transcriptionSession=WRjoin')
  },
)

it.skipIf(!enabled).each([
  ['main', 'cell'],
  ['direct', 'cell'],
  ['direct', 'cell', 'short'],
  ['main', 'browser'],
  ['direct', 'browser'],
  ['main', 'conference', 'conference-start'],
  ['direct', 'conference', 'participant-join'],
])(
  'reads only the %s %s winning leg after duplicate callbacks',
  async (callType, channel, scenario = '') => {
    const id = `WR${callType}${channel}${scenario}`
    const parent = `CAparent${id}`
    const leg = `CArep${id}`
    let attributes = '{}'
    provider.update.mockImplementation(({ attributes: next }) => {
      attributes = next
    })
    provider.fetch.mockImplementation(async () => ({
      assignmentStatus: 'assigned',
      attributes,
    }))
    provider.cell.mockResolvedValue(
      channel === 'conference' ? null : '+12025550123',
    )
    let callback = ''
    provider.create.mockImplementation(async (options) => {
      callback = options.statusCallbackUrl
      return { sid: `GT${id}` }
    })
    vi.stubEnv('TWILIO_LIVE_TRANSCRIPTION_ENABLED', 'true')
    const offer = await (
      await assign(
        signed(`${origin}/api/taskrouter/assignment`, {
          AccountSid: account,
          TaskSid: 'WTtask',
          WorkspaceSid: 'WSworkspace',
          WorkerSid: 'WKrep',
          ReservationSid: id,
          WorkerAttributes: JSON.stringify({ email: 'rep@example.test' }),
          TaskAttributes: JSON.stringify({
            callType,
            call_sid: parent,
            ...(callType === 'direct'
              ? {
                  primary_owner: 'missed@example.test',
                  excluded_workers: ['WKmissed'],
                  attempt_count: 1,
                }
              : {}),
          }),
        }),
      )
    ).json()
    const fields = { AccountSid: account, CallSid: leg, ParentCallSid: parent }
    if (channel === 'conference') {
      vi.stubEnv('TWILIO_LIVE_TRANSCRIPTION_ENABLED', 'false')
      attributes = JSON.stringify({
        ...JSON.parse(attributes),
        conference: {
          sid: 'CFtest',
          participants: { customer: parent, worker: leg },
        },
      })
      const notify = (event: string) =>
        conference(
          signed(offer.conference_status_callback, {
            AccountSid: account,
            ConferenceSid: 'CFtest',
            StatusCallbackEvent: event,
          }),
        )
      const connected = [parent, leg].map((callSid) => ({
        callSid,
        status: 'connected',
        hold: false,
      }))
      provider.participants
        .mockResolvedValueOnce([
          ...connected,
          { callSid: 'CAother', status: 'connected' },
        ])
        .mockResolvedValue(connected)
      expect((await notify('conference-start')).status).toBe(200)
      expect(callback).toBe('')
      expect((await notify(scenario)).status).toBe(200)
      expect((await notify(scenario)).status).toBe(200)
    } else {
      const xml = await (
        await dial(signed(offer.url, { AccountSid: account }))
      ).text()
      vi.stubEnv('TWILIO_LIVE_TRANSCRIPTION_ENABLED', 'false')
      const browser = xml
        .match(/<Client statusCallback="([^"]+)/)![1]
        .replaceAll('&amp;', '&')
      const cell = xml
        .match(/<Number url="([^"]+)/)![1]
        .replaceAll('&amp;', '&')
      const prompt = await (await screen(signed(cell, fields))).text()
      const action = prompt
        .match(/action="([^"]+)/)![1]
        .replaceAll('&amp;', '&')
      const press = (Digits: string) =>
        confirm(signed(action, { ...fields, Digits }))
      expect(await (await press('2')).text()).toContain('<Hangup/>')
      expect(callback).toBe('')
      if (scenario === 'short') {
        await press('1')
        const completed = xml
          .match(/<Number url="[^"]+"\s+statusCallback="([^"]+)/)![1]
          .replaceAll('&amp;', '&')
        expect(
          (
            await answer(
              signed(completed, { ...fields, CallStatus: 'completed' }),
            )
          ).status,
        ).toBe(204)
        await Promise.all(pending.splice(0).map((run) => run()))
        const { GET } = await import(snapshotEntry)
        const response = await GET(
          new Request(`${origin}/api/call-transcription?sessionId=${id}`),
        )
        expect(await response.json()).toMatchObject({ status: 'finalizing' })
        expect(callback).toBe('')
        const manual = { email: 'rep@example.test', details: ['Manual intake'] }
        expect(await reserveSubmission(id, 'other', manual)).toBe('forbidden')
        expect(await reserveSubmission('forged', 'rep', manual)).toBe(
          'forbidden',
        )
        expect(await reserveSubmission(id, 'rep', manual)).toBe('reserved')
        expect(await reserveSubmission(id, 'rep', manual)).toBe('duplicate')
        return
      }
      if (channel === 'cell') {
        expect(await (await press('1')).text()).toContain(
          '<Response></Response>',
        )
        expect(callback).toBe('')
        await Promise.all(pending.splice(0).map((run) => run()))
        await press('1')
      }
      await answer(
        signed(browser, {
          ...fields,
          CallSid: channel === 'cell' ? 'CAloser' : leg,
          CallStatus: 'in-progress',
        }),
      )
      await Promise.all(pending.splice(0).map((run) => run()))
    }
    expect(JSON.parse(attributes).call_offer).toMatchObject({
      status: 'answered',
      transcriptionSession: id,
    })
    expect(callback).toContain(`sessionId=${id}`)
    const { POST } = await import(eventEntry)
    const { GET } = await import(snapshotEntry)
    for (const [index, track] of [
      'inbound_track',
      'outbound_track',
    ].entries()) {
      const response = await POST(
        signed(callback, {
          AccountSid: account,
          CallSid: leg,
          TranscriptionSid: `GT${id}`,
          SequenceId: String(index + 1),
          Timestamp: `2026-01-01T10:00:0${index}.000Z`,
          TranscriptionEvent: 'transcription-content',
          Final: 'true',
          Track: track,
          TranscriptionData: JSON.stringify({
            transcript: index ? 'Denver' : 'Hello',
          }),
        }),
      )
      expect(response.status).toBe(204)
    }
    const snapshot = await GET(
      new Request(`${origin}/api/call-transcription?sessionId=${id}`),
    )
    expect((await snapshot.json()).turns).toMatchObject([
      { speaker: 'agent', text: 'Hello' },
      { speaker: 'caller', text: 'Denver' },
    ])
    const sessions = await pool.query(
      'SELECT leg_sid FROM call_transcription_sessions WHERE parent_call_sid=$1',
      [parent],
    )
    expect(sessions.rows).toEqual([{ leg_sid: leg }])
  },
)
