import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import twilio from 'twilio'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { startTwilioTranscription } from '@/packages/call-transcription/server'
import { mediaSentences } from '@/tests/transcript-fixtures'
import { GET as finalize } from '../cron/finalize-transcriptions/route'
import { POST as disconnect } from '../taskrouter/client-status/route'
import { POST } from './events/route'
import { GET } from './route'

const provider = vi.hoisted(() => ({ fetch: vi.fn(), list: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ userId: 'rep' }) }))
vi.mock('@/db', () => ({ getPgPool: async () => pool }))
vi.mock('twilio', async (original) => {
  const sdk = await original<{ default: typeof twilio }>()
  return {
    default: Object.assign(
      () => ({
        calls: (leg: string) => ({
          fetch: async () => ({
            sid: leg,
            accountSid: 'ACtest',
            status: 'completed',
          }),
          transcriptions: { create: async () => ({ sid: `GT${leg}` }) },
        }),
        intelligence: {
          v2: {
            transcripts: (sid: string) => ({
              fetch: () => provider.fetch(sid),
              sentences: { list: provider.list },
            }),
          },
        },
      }),
      sdk.default,
    ),
  }
})

const origin = 'https://example.test'
const start = new Date('2026-01-01T12:00:00Z')
const it = test.runIf(process.env.BILLBOARD_DB_TEST === '1')
let directory: string
let pool: Pool
beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'finalization-'))
  vi.stubEnv('TWILIO_ACCOUNT_SID', 'ACtest')
  vi.stubEnv('TWILIO_AUTH_TOKEN', 'token')
  vi.stubEnv('TWILIO_INTELLIGENCE_SERVICE_SID', 'GAservice')
  vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  vi.stubEnv('CRON_SECRET', 'secret')
  vi.stubEnv(
    'LEAD_CAPTURE_ENCRYPTION_KEY',
    Buffer.alloc(32, 1).toString('base64'),
  )
  execFileSync('initdb', [
    '-D',
    directory,
    '-U',
    'postgres',
    '-A',
    'trust',
    '--no-locale',
  ])
  execFileSync('pg_ctl', [
    '-D',
    directory,
    '-l',
    join(directory, 'db.log'),
    '-o',
    `-h '' -k ${directory}`,
    '-w',
    'start',
  ])
  pool = new Pool({ host: directory, user: 'postgres', database: 'postgres' })
  await pool.query(
    `CREATE TABLE "User" (id varchar(21) PRIMARY KEY, taskrouter_worker_sid text); INSERT INTO "User" VALUES ('rep','WKrep')`,
  )
  for (const file of readdirSync('drizzle')
    .filter((name) => /^003[45]_.*sql$/.test(name))
    .sort())
    await pool.query(readFileSync(join('drizzle', file), 'utf8'))
})
afterAll(async () => {
  await pool?.end()
  if (pool)
    execFileSync('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop'])
  rmSync(directory, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

function signed(path: string, fields: Record<string, string>) {
  const url = origin + path
  const params = { AccountSid: 'ACtest', ...fields }
  return new Request(url, {
    method: 'POST',
    body: new URLSearchParams(params),
    headers: {
      'X-Twilio-Signature': twilio.getExpectedTwilioSignature(
        'token',
        url,
        params,
      ),
    },
  })
}

async function runWorker() {
  const response = await finalize(
    new Request(`${origin}/api/cron/finalize-transcriptions`, {
      headers: { authorization: 'Bearer secret' },
    }),
  )
  expect(response.status).toBe(200)
}

async function call(id: string, mediaStartTime: Date | null = start) {
  const legSid = `CA${id}`
  await startTwilioTranscription({
    legSid,
    parentCallSid: `CAparent${id}`,
    reservationSid: id,
    taskSid: `WT${id}`,
    workerSid: 'WKrep',
    inboundSpeaker: 'agent',
  })
  const participants = [
    { channel_participant: 1, role: 'Agent' },
    { channel_participant: 2, role: 'Customer' },
  ]
  provider.fetch.mockImplementation(async (sid: string) => ({
    sid,
    accountSid: 'ACtest',
    serviceSid: 'GAservice',
    status: 'completed',
    mediaStartTime,
    channel: { participants },
  }))
  provider.list.mockResolvedValue([])
  async function send(
    sequence: number,
    kind: string,
    track = 'both_tracks',
    text = '',
    timing?: { start: number; duration?: number; connected?: boolean },
    callbackSeconds = sequence,
  ) {
    const response = await POST(
      signed(`/api/call-transcription/events?sessionId=${id}`, {
        CallSid: legSid,
        TranscriptionSid: `GT${legSid}`,
        SequenceId: String(sequence),
        Timestamp: new Date(+start + callbackSeconds * 1000).toISOString(),
        TranscriptionEvent: `transcription-${kind}`,
        Track: track,
        Final: String(text !== 'draft'),
        TranscriptionData: JSON.stringify({ transcript: text }),
        TranscriptionProviderData: JSON.stringify({
          ProviderConnectTime: timing?.connected === false ? undefined : start,
          ProviderData: timing,
        }),
      }),
    )
    expect(response.status).toBe(204)
  }
  return {
    send,
    participants,
    read: async () =>
      (
        await GET(
          new Request(`${origin}/api/call-transcription?sessionId=${id}`),
        )
      ).json(),
    hangup: async () => {
      const response = await disconnect(
        signed(
          `/api/taskrouter/client-status?taskSid=WT${id}&reservationSid=${id}&transcriptionSession=${id}`,
          {
            CallSid: legSid,
            ParentCallSid: `CAparent${id}`,
            CallStatus: 'completed',
          },
        ),
      )
      expect(response.status).toBe(204)
    },
  }
}

it.each([
  [1, ['Welcome', 'I am', 'Sam']],
  [4, ['I am', 'Sam', 'Welcome']],
  [2, ['I am', 'Welcome', 'Sam']],
] as const)(
  'orders overlapping speech with a greeting at %ss independently of delivery',
  async (greeting, expected) => {
    for (const order of [
      [2, 3, 4, 5, 5],
      [5, 3, 2, 3, 4],
    ]) {
      const { send, read, hangup } = await call(`WRorder${greeting}${order[0]}`)
      await send(1, 'started')
      const events = [
        ['draft', 2],
        ['I am', 2],
        ['Sam', 3],
        ['Welcome', greeting],
      ] as const
      for (const sequence of order) {
        const [text, offset] = events[sequence - 2]
        await send(
          sequence,
          'content',
          sequence === 5 ? 'inbound_track' : 'outbound_track',
          text,
          { start: offset, duration: 1.5 },
        )
      }
      const live = await read()
      expect(live.turns.map(({ text }: { text: string }) => text)).toEqual(
        expected,
      )
      expect(live).toMatchObject({
        orderingUncertain: false,
        turns: expected.map((text) => ({
          text,
          timing: { source: 'provider', endMs: expect.any(Number) },
        })),
      })
      await send(6, 'stopped')
      await hangup()
      await send(8, 'content', 'outbound_track', 'Thanks', { start: 7 })
      await send(7, 'content', 'inbound_track', 'Call back', { start: 6 })
      await runWorker()
      const final = await read()
      expect(final).toMatchObject({
        status: 'complete',
        orderingUncertain: false,
        turns: [...live.turns, { text: 'Call back' }, { text: 'Thanks' }],
      })
      expect(await read()).toEqual(final)
    }
  },
)

it('keeps inconsistent and unanchored speech separate without reporting lost audio', async () => {
  const { send, read, hangup } = await call('WRunknown')
  await send(1, 'started')
  await send(2, 'content', 'outbound_track', 'First', { start: 9 })
  await send(3, 'content', 'inbound_track', 'Yes', {
    start: 0,
    connected: false,
  })
  await send(4, 'content', 'outbound_track', 'Second', { start: 2 })
  await send(5, 'stopped')
  await hangup()
  await runWorker()
  expect(await read()).toMatchObject({
    status: 'complete',
    captureGaps: [],
    orderingUncertain: true,
    turns: [
      { text: 'First', timing: { startMs: +start + 9000, endMs: null } },
      { text: 'Yes', timing: { clock: null, startMs: 0 } },
      { text: 'Second', timing: { startMs: +start + 2000 } },
    ],
  })
})

it('retains untimed and many-to-one stream identities without copying raw text', async () => {
  const { send, read, hangup } = await call('WRsources')
  provider.list.mockResolvedValue(
    mediaSentences([
      [1, 'Welcome.', 1, 2],
      [1, 'Good morning.', 2, 4],
    ]),
  )
  await send(1, 'started')
  await send(2, 'content', 'inbound_track', 'WELCOME')
  await send(3, 'content', 'inbound_track', 'GOOD', { start: 2, duration: 1 })
  await send(4, 'content', 'inbound_track', 'MORNING', {
    start: 3,
    duration: 1,
  })
  await send(5, 'stopped')
  await hangup()
  await runWorker()
  const snapshot = await read()
  expect(snapshot.turns).toMatchObject([
    {
      id: 'GX0',
      utteranceId: 'GTCAWRsources:2',
      streamTiming: { startMs: null },
    },
    {
      id: 'GX1',
      streamMatches: [
        {
          id: 'GTCAWRsources:3',
          timing: { startMs: +start + 2000, endMs: +start + 3000 },
        },
        {
          id: 'GTCAWRsources:4',
          timing: { startMs: +start + 3000, endMs: +start + 4000 },
        },
      ],
    },
  ])
  expect(JSON.stringify(snapshot)).not.toMatch(/WELCOME|GOOD|MORNING/)
})

it('orders a stream-only greeting against a matched relative sentence on shared UTC', async () => {
  const { send, read, hangup } = await call('WRshared', null)
  provider.list.mockResolvedValue(mediaSentences([[2, 'Maria', 0, 1]]))
  await send(1, 'started')
  await send(2, 'content', 'outbound_track', 'Maria', { start: 2 })
  await send(3, 'content', 'inbound_track', 'Hello', { start: 1 })
  await send(4, 'stopped')
  await hangup()
  await runWorker()
  expect((await read()).turns).toMatchObject([
    { text: 'Hello' },
    { text: 'Maria', timestamp: null },
  ])
})

it('keeps distant untimed acknowledgements separate without repeating a long final', async () => {
  const { send, read, hangup } = await call('WRdistant')
  const phrase = 'Please send the proposal to my office in Denver.'
  provider.list.mockResolvedValue(
    mediaSentences([
      [1, 'Yes', 1, 2],
      [2, phrase, 2, 25],
    ]),
  )
  await send(1, 'started')
  await send(2, 'content', 'inbound_track', 'Yes', undefined, 30)
  await send(3, 'content', 'outbound_track', phrase, undefined, 31)
  await send(4, 'stopped')
  await hangup()
  await runWorker()
  expect(await read()).toMatchObject({
    orderingUncertain: true,
    turns: [
      { text: 'Yes' },
      { text: phrase },
      { text: 'Yes', timestamp: null },
    ],
  })
})

it('keeps adjacent caller fragments separate while the rep is still talking', async () => {
  const { send, read, hangup } = await call('WRtalkover')
  provider.list.mockResolvedValue(
    mediaSentences([
      [1, 'Hello', 0, 3],
      [2, 'Near', 1, 2],
      [2, 'Denver', 2, 4],
    ]),
  )
  await send(1, 'started')
  await send(2, 'content', 'inbound_track', 'Hello')
  await send(3, 'content', 'outbound_track', 'Near Denver')
  await send(4, 'stopped')
  await hangup()
  await runWorker()
  expect((await read()).turns).toMatchObject([
    { text: 'Hello' },
    { text: 'Near' },
    { text: 'Denver' },
  ])
})

it('retains media and stream intervals without anchoring relative offsets to callbacks', async () => {
  const { send, read, hangup } = await call('WRrelative', null)
  const greeting = {
    sid: 'GXrep',
    sentenceIndex: 1,
    mediaChannel: 1,
    transcript: 'Hello',
    startTime: '00:00:01.150',
    endTime: '2s',
  }
  provider.list.mockResolvedValue([
    greeting,
    {
      sid: 'GXcaller',
      sentenceIndex: 0,
      mediaChannel: 2,
      transcript: 'Maria',
      startTime: '1.5',
      endTime: '3',
    },
    greeting,
  ])
  await send(1, 'started')
  await send(2, 'content', 'outbound_track', 'Maria', { start: 2, duration: 1 })
  await send(3, 'content', 'inbound_track', 'Hello', { start: 1, duration: 1 })
  await send(4, 'content', 'outbound_track', 'Here', { start: 4 })
  await send(5, 'stopped')
  await hangup()
  await runWorker()
  expect(await read()).toMatchObject({
    status: 'complete',
    captureGaps: [],
    orderingUncertain: true,
    turns: [
      {
        id: 'GXrep',
        text: 'Hello',
        timestamp: null,
        timing: { clock: 'media', startMs: 1150, endMs: 2000 },
        streamTiming: {
          clock: 'utc',
          startMs: +start + 1000,
          endMs: +start + 2000,
        },
      },
      {
        id: 'GXcaller',
        text: 'Maria',
        timing: { clock: 'media', startMs: 1500, endMs: 3000 },
      },
      { text: 'Here', timestamp: +start + 4000 },
    ],
  })
})

it('waits for disconnect and reconciles overlapping, repeated and late finals exactly once', async () => {
  const { send, read, hangup } = await call('WRsales')
  const dialogue: [number, string][] = [
    [1, 'Good morning'],
    [2, 'Denver'],
    [2, 'Denver'],
    [2, 'Next week'],
    [1, 'Yes'],
    [2, 'Near the airport'],
    [2, 'Budget is $300'],
    [2, 'Actually $500'],
    [1, 'I will confirm today'],
  ]
  const sentences = dialogue.map(
    ([mediaChannel, transcript], sentenceIndex) => ({
      mediaChannel,
      transcript,
      sentenceIndex,
      startTime: String(sentenceIndex === 4 ? 3 : sentenceIndex),
      sid: `GX${sentenceIndex}`,
    }),
  )
  provider.list.mockResolvedValue([...sentences].reverse())
  await send(1, 'started')
  await send(2, 'content', 'outbound_track', 'draft')
  await send(12, 'stopped')
  for (const i of [4, 3, 0, 2, 1, 1, 5, 6, 7]) {
    const [channel, text] = dialogue[i]
    await send(
      i + 3,
      'content',
      channel === 1 ? 'inbound_track' : 'outbound_track',
      text,
    )
  }
  expect((await read()).status).toBe('stopped')
  await hangup()
  expect(await read()).toMatchObject({
    status: 'finalizing',
    completedVersion: null,
  })
  await Promise.all([runWorker(), runWorker()])
  const snapshot = await read()
  expect(snapshot).toMatchObject({
    status: 'complete',
    completedVersion: 1,
    captureGaps: [],
  })
  expect(
    snapshot.turns.map(
      ({ speaker, text }: { speaker: string; text: string }) => [speaker, text],
    ),
  ).toEqual(
    dialogue.map(([channel, text]) => [
      channel === 1 ? 'agent' : 'caller',
      text,
    ]),
  )
  await send(11, 'content', 'inbound_track', 'I will confirm today')
  await hangup()
  await runWorker()
  const matched = await read()
  expect(matched).toMatchObject({
    status: 'complete',
    completedVersion: 2,
    turns: snapshot.turns,
  })
  expect(matched.turns.at(-1).utteranceId).toBe('GTCAWRsales:11')
  await send(11, 'content', 'inbound_track', 'I will confirm today')
  await runWorker()
  expect(await read()).toEqual(matched)
  await send(13, 'content', 'outbound_track', 'Thank you')
  await runWorker()
  const updated = await read()
  expect(updated.completedVersion).toBe(3)
  expect(updated.turns.at(-1)).toMatchObject({
    speaker: 'caller',
    text: 'Thank you',
  })
})

it('does not let anonymous requests advance the queue', async () => {
  expect(
    (await finalize(new Request(`${origin}/api/cron/finalize-transcriptions`)))
      .status,
  ).toBe(401)
})

it('joins only touching intervals in one utterance without crossing gaps, overlaps or independent finals', async () => {
  const { send, hangup, read } = await call('WRboundaries')
  provider.list.mockResolvedValue(
    mediaSentences([
      [2, 'Near', 0, 1],
      [2, 'Denver,', 1, 2],
      [2, 'not', 2, 3],
      [2, 'Boulder.', 4, 5],
      [2, 'Yes.', 4.5, 6],
      [2, 'Yes.', 6, 7],
    ]),
  )
  await send(1, 'started')
  await send(2, 'content', 'outbound_track', 'Near Denver, not Boulder. Yes.')
  await send(3, 'content', 'outbound_track', 'Yes.')
  await send(4, 'stopped')
  await hangup()
  await runWorker()
  expect((await read()).turns).toMatchObject([
    {
      text: 'Near Denver, not',
      timing: { startMs: +start, endMs: +start + 3000 },
    },
    { text: 'Boulder.' },
    { text: 'Yes.' },
    { text: 'Yes.' },
  ])
})

it('does not duplicate a split sentence when a later final is available only in the stream', async () => {
  const { send, hangup, read } = await call('WRsplit')
  provider.list.mockResolvedValue(
    ['Good morning.', 'Who is calling?'].map((transcript, sentenceIndex) => ({
      transcript,
      sentenceIndex,
      mediaChannel: 1,
      startTime: String(sentenceIndex),
      sid: `GX${sentenceIndex}`,
    })),
  )
  await send(1, 'started')
  await send(2, 'content', 'inbound_track', 'Good morning. Who is calling?')
  await send(3, 'content', 'inbound_track', 'Hello?')
  await send(4, 'stopped')
  await hangup()
  await runWorker()
  expect((await read()).turns).toMatchObject([
    {
      text: 'Good morning.',
      utteranceId: 'GTCAWRsplit:2',
      timing: { source: 'media', startMs: +start },
    },
    {
      text: 'Who is calling?',
      utteranceId: 'GTCAWRsplit:2',
      timing: { source: 'media', startMs: +start + 1000 },
    },
    { text: 'Hello?' },
  ])
})

it('recovers a lost disconnect after confirming the leg ended with Twilio', async () => {
  const { send, read } = await call('WRlost')
  await send(1, 'started')
  await send(2, 'stopped')
  await pool.query(
    `UPDATE call_transcription_sessions SET created_at=now()-interval '10 minutes' WHERE session_id='WRlost'`,
  )
  await runWorker()
  expect((await read()).status).toBe('complete')
})

it('aligns spoken currency without losing a separate repetition or counting unrelated extras as recovery', async () => {
  const { send, read, hangup } = await call('WRmoney')
  provider.list.mockResolvedValue([
    {
      mediaChannel: 2,
      transcript: 'Budget is $5,000.',
      sentenceIndex: 0,
      startTime: '2',
      sid: 'GXbudget',
    },
    {
      mediaChannel: 1,
      transcript: 'Goodbye',
      sentenceIndex: 1,
      startTime: '40',
      sid: 'GXend',
    },
  ])
  await send(1, 'started')
  await send(2, 'content', 'outbound_track', 'Budget is five thousand dollars')
  await send(4, 'content', 'inbound_track', 'Goodbye')
  await send(41, 'stopped')
  await hangup()
  await pool.query(
    `UPDATE call_transcription_sessions SET recovery_attempts=5 WHERE session_id='WRmoney'`,
  )
  await runWorker()
  const snapshot = await read()
  expect(snapshot.turns.map(({ text }: { text: string }) => text)).toEqual([
    'Budget is $5,000.',
    'Goodbye',
    'Goodbye',
  ])
  expect(snapshot.status).toBe('incomplete')
})

it('does not clear a sequence hole with an extra sentence outside its time range', async () => {
  const { send, read, hangup } = await call('WRhole')
  provider.list.mockResolvedValue([
    {
      mediaChannel: 2,
      transcript: 'Hello',
      sentenceIndex: 0,
      startTime: '0',
      sid: 'GXhello',
    },
  ])
  await send(1, 'started')
  await send(2, 'content', 'outbound_track', 'Denver')
  await send(4, 'stopped')
  await hangup()
  await runWorker()
  expect((await read()).status).toBe('finalizing')
})

it('accepts a quiet participant when both tracks were captured', async () => {
  const { send, hangup, read } = await call('WRquiet')
  await send(1, 'started')
  await send(2, 'stopped')
  await hangup()
  await runWorker()
  expect(await read()).toMatchObject({
    status: 'complete',
    turns: [],
    captureGaps: [],
    completedVersion: 1,
  })
})

async function failedCall(reason: string) {
  const { send, hangup, read, participants } = await call(`WR${reason}`)
  const text = reason === 'noise' ? '[music]' : 'Yes'
  if (reason === 'missing') participants.pop()
  if (reason === 'unavailable')
    provider.fetch.mockRejectedValue(new Error('unavailable'))
  if (reason === 'mismatch')
    provider.fetch.mockResolvedValue({ sid: 'GTother', status: 'completed' })
  provider.list.mockResolvedValue([
    {
      mediaChannel: 1,
      transcript: text,
      sentenceIndex: 0,
      startTime: '1',
      sid: 'GXone',
    },
  ])
  await send(
    1,
    'started',
    reason === 'missing' ? 'inbound_track' : 'both_tracks',
  )
  await send(2, 'content', 'inbound_track', text)
  await send(reason === 'gap' ? 4 : 3, reason === 'error' ? 'error' : 'stopped')
  await hangup()
  return read
}

it.each([
  ['unavailable', { reason: 'transcription-failed' }],
  ['mismatch', { reason: 'transcription-failed' }],
  ['error', { reason: 'realtime-error' }],
  ['missing', { reason: 'track-unavailable', speaker: 'caller' }],
  ['noise', { reason: 'all-quarantined' }],
  ['gap', { reason: 'transcription-failed' }],
] as const)(
  'durably exhausts retries for %s and keeps only usable dialogue',
  async (reason, expectedGap) => {
    const read = await failedCall(reason)
    await runWorker()
    expect((await read()).status).toBe('finalizing')
    await pool.end()
    pool = new Pool({ host: directory, user: 'postgres', database: 'postgres' })
    for (let retry = 0; retry < 5; retry++) {
      await pool.query(
        'UPDATE call_transcription_sessions SET next_attempt_at=now() WHERE next_attempt_at IS NOT NULL',
      )
      await runWorker()
    }
    const final = await read()
    expect(final).toMatchObject({
      status: 'incomplete',
      completedVersion: 1,
      turns: reason === 'noise' ? [] : [{ text: 'Yes', speaker: 'agent' }],
    })
    expect(final.captureGaps).toContainEqual(expectedGap)
  },
)
