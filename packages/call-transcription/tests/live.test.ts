import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { createLiveCallTranscription } from '../live'
import { sanitizeCallTranscript, sellerBrands } from '../server'

type Options = NonNullable<Parameters<typeof createLiveCallTranscription>[0]>
type Channel = Parameters<NonNullable<Options['connect']>>[0]
const stream = { getAudioTracks: () => [{}] } as unknown as MediaStream
const delta = 'conversation.item.input_audio_transcription.delta'
const completed = 'conversation.item.input_audio_transcription.completed'

function harness(options: Options = {}) {
  vi.useFakeTimers()
  const channels: Channel[] = []
  const send = vi.fn()
  let rms: number | undefined = 0
  const controller = createLiveCallTranscription({
    connect: async (channel) => {
      channels.push(channel)
      return send
    },
    monitor: () => () => rms,
    ...options,
  })
  const emit = (channel: number, type: string, item_id: string, text = '') =>
    channels[channel].receive({ type, item_id, delta: text, transcript: text })
  return {
    ...controller,
    emit,
    send,
    channels,
    sample(value: number | undefined, ms: number) {
      rms = value
      vi.advanceTimersByTime(ms)
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each(['caller', 'agent'] as const)(
  'only filters the rep microphone for the %s session',
  async (speaker) => {
    const call = harness()
    await call.start({ [speaker]: stream })
    const input = call.send.mock.calls[0][0].session.audio.input
    expect(input.noise_reduction).toEqual(
      speaker === 'caller' ? null : { type: 'near_field' },
    )
    expect(input.transcription.delay).toBe('low')
    call.cancel()
  },
)

it('uses native hints and commits a client-detected turn after a pause, not mid-speech', async () => {
  const call = harness()
  await call.start({ caller: stream })
  expect(call.send).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'session.update' }),
  )
  const input = call.send.mock.calls[0][0].session.audio.input
  expect(input.turn_detection).toBeNull()
  expect(sellerBrands).toEqual(['Billboard Source'])
  expect(input.transcription).toMatchObject({
    model: 'gpt-live-transcribe',
    languages: ['en'],
    keywords: expect.arrayContaining([...sellerBrands, 'Nutshell']),
  })
  expect(input.transcription).not.toHaveProperty('prompt')
  expect(input.transcription).not.toHaveProperty('language')
  call.sample(0.1, 1500)
  expect(call.send).toHaveBeenCalledTimes(1)
  call.sample(0, 1000)
  expect(call.send).toHaveBeenLastCalledWith({
    type: 'input_audio_buffer.commit',
    event_id: expect.any(String),
  })
  call.emit(0, 'input_audio_buffer.committed', 'one')
  call.emit(0, completed, 'one', 'Billboard Source')
  expect(call.getSnapshot().formatted).toBe('Caller: Billboard Source')
  call.stop()
})

it('keeps a spoken name together across pauses shorter than a second', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.sample(0.03, 400)
  call.sample(0, 680)
  call.sample(0.02, 520)
  call.sample(0, 960)
  expect(call.send).toHaveBeenCalledTimes(1)
  call.sample(0, 40)
  expect(call.send).toHaveBeenCalledTimes(2)
  call.stop()
  expect(call.send).toHaveBeenCalledTimes(2)
})

it('recognizes quiet speech above a low background and keeps its greeting', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.sample(0.0005, 1200)
  call.sample(0.004, 480)
  call.sample(0.0005, 1000)
  expect(call.send).toHaveBeenCalledTimes(2)
  call.emit(0, 'input_audio_buffer.committed', 'quiet')
  call.emit(0, completed, 'quiet', 'Thank you.')
  expect(call.getSnapshot().formatted).toBe('Caller: Thank you.')
  expect(call.getSnapshot().sourceVersion.records[0].peakRms).toBe(0.004)
  call.stop()
})

it('ends a phrase over steady noise without splitting sustained speech', async () => {
  const call = harness()
  await call.start({ agent: stream })
  call.sample(0.007, 1200)
  call.sample(0.06, 3200)
  expect(call.send).toHaveBeenCalledTimes(1)
  call.sample(0.007, 1000)
  expect(call.send).toHaveBeenCalledTimes(2)
  call.sample(0.007, 2000)
  call.stop()
  expect(call.send).toHaveBeenCalledTimes(2)
})

it('takes a short pause near the limit and reports the measured window', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.sample(0.08, 10400)
  call.sample(0, 360)
  expect(call.send).toHaveBeenCalledTimes(1)
  call.sample(0, 40)
  expect(call.send).toHaveBeenCalledTimes(2)
  call.emit(0, 'input_audio_buffer.committed', 'long')
  call.emit(0, completed, 'long', 'Please send the rates.')
  expect(call.getSnapshot().sourceVersion.records[0]).toMatchObject({
    peakRms: 0.08,
    windowMs: 10800,
    trailingSilenceMs: 400,
  })
  call.stop()
})

it('still bounds uninterrupted speech at fifteen seconds', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.sample(0.08, 14960)
  expect(call.send).toHaveBeenCalledTimes(1)
  call.sample(0.08, 40)
  expect(call.send).toHaveBeenCalledTimes(2)
  call.stop()
})

it('discards only the rejected audio window before matching later acknowledgements', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.sample(0.1, 400)
  call.sample(0, 1000)
  call.sample(0, 15000)
  const rejected = call.send.mock.lastCall?.[0]
  call.sample(0.2, 400)
  call.sample(0, 1000)
  const rejection = {
    type: 'error',
    error: {
      code: 'input_audio_buffer_commit_empty',
      event_id: rejected.event_id,
    },
  }
  call.channels[0].receive(rejection)
  call.emit(0, 'input_audio_buffer.committed', 'first')
  call.emit(0, 'input_audio_buffer.committed', 'last')
  call.emit(0, completed, 'last', 'Billboard Source')
  call.emit(0, completed, 'first', 'Hello.')
  expect(call.getSnapshot().formatted).toBe(
    'Caller: Hello.\nCaller: Billboard Source',
  )
  expect(
    call.getSnapshot().sourceVersion.records.map((r) => r.peakRms),
  ).toEqual([0.1, 0.2])
  expect(call.getSnapshot().captureGaps).toContainEqual({
    speaker: 'caller',
    reason: 'realtime-error',
  })
  call.stop()
})

it('quarantines each silent stub without losing real clauses or audible greetings', () => {
  const call = createLiveCallTranscription()
  const greeting = 'Billboard Source. Billboard Source.'
  const turns = [
    { id: '1', timestamp: 1, peakRms: 0.2, rawText: greeting },
    { id: '2', timestamp: 2, peakRms: 0, rawText: greeting },
    {
      id: '3',
      timestamp: 3,
      peakRms: 0,
      rawText: 'Thank you. I work at Mazda. Bye.',
    },
  ]
  for (const turn of turns) call.appendTurn({ ...turn, speaker: 'caller' })
  const snapshot = call.getSnapshot()
  expect(snapshot.formatted).toBe(
    `Caller: ${greeting}\nCaller: I work at Mazda.`,
  )
  expect(snapshot.quarantined).toMatchObject([
    { id: '2', reason: 'silence', fragment: 'Billboard Source.' },
    { id: '2', reason: 'silence', fragment: 'Billboard Source.' },
    { id: '3', reason: 'silence', fragment: 'Thank you.' },
    { id: '3', reason: 'silence', fragment: 'Bye.' },
  ])
  expect(snapshot.sourceVersion.records).toMatchObject(turns)
})

it('does not apply a rejected silent window to the next greeting without an event id', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.sample(0, 15000)
  const rejection = {
    type: 'error',
    error: { code: 'input_audio_buffer_commit_empty' },
  }
  call.channels[0].receive(rejection)
  call.sample(0.1, 400)
  call.sample(0, 1000)
  call.emit(0, 'input_audio_buffer.committed', 'spoken')
  call.emit(0, completed, 'spoken', 'Billboard Source')
  expect(call.getSnapshot().formatted).toBe('Caller: Billboard Source')
  call.stop()
})

it('preserves a requested company name, format question and commercial offer through server cleanup', () => {
  const call = createLiveCallTranscription()
  const dialogue = [
    'Please repeat the company name.',
    'Billboard Source',
    'Billboard Source',
    'Bulletins, posters, digital billboards and LED?',
    'Posters are a cheaper option. They include installation.',
  ]
  dialogue.forEach((rawText, timestamp) =>
    call.appendTurn({
      id: String(timestamp),
      timestamp,
      speaker: timestamp === 0 ? 'caller' : 'agent',
      rawText,
      peakRms: 0.12,
    }),
  )
  const expected = dialogue
    .map((text, i) => `${i === 0 ? 'Caller' : 'Sales Rep'}: ${text}`)
    .join('\n')
  expect.soft(call.getSnapshot().formatted).toBe(expected)
  expect.soft(sanitizeCallTranscript(expected)).toBe(expected)
  expect(sanitizeCallTranscript(call.getSnapshot().formatted)).toBe(expected)
})

it('keeps partial evidence until a well-formed completion arrives', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.emit(0, delta, 'one', 'I need ')
  call.channels[0].receive({ type: completed, item_id: 'one' })
  expect(call.getSnapshot().interimText).toBe('I need ')
  expect(call.getSnapshot().sourceVersion.records).toEqual([])
  call.emit(0, completed, 'one', 'I need pricing.')
  expect(call.getSnapshot().formatted).toBe('Caller: I need pricing.')
  call.stop()
})

it('keeps measuring an unacknowledged turn after the first partial', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.sample(0, 120)
  call.emit(0, delta, 'one', 'Bill')
  call.sample(0.12, 160)
  call.emit(0, completed, 'one', 'Billboard Source')
  expect(call.getSnapshot().formatted).toBe('Caller: Billboard Source')
  call.stop()
  expect(call.send).toHaveBeenCalledTimes(1)
})

it('commits the last words on hangup and closes on the final without waiting for a pause', async () => {
  const call = harness()
  await call.start({ caller: stream, agent: stream })
  call.sample(0.12, 320)
  call.emit(0, delta, 'last', 'My number')
  call.stop()
  call.stop()
  expect(call.channels[0].captureSignal.aborted).toBe(true)
  expect(call.send.mock.calls.map(([event]) => event.type)).toEqual([
    'session.update',
    'session.update',
    'input_audio_buffer.commit',
    'input_audio_buffer.commit',
  ])
  call.emit(0, 'input_audio_buffer.committed', 'last')
  call.emit(0, delta, 'last', ' is')
  expect(call.channels[0].signal.aborted).toBe(false)
  call.emit(0, completed, 'last', 'My number is 555-1234.')
  expect(call.channels[0].signal.aborted).toBe(true)
  expect(call.getSnapshot().formatted).toBe('Caller: My number is 555-1234.')
  expect(call.getSnapshot().captureGaps).toEqual([])
  call.sample(0, 20000)
  expect(call.channels[1].signal.aborted).toBe(true)
  expect(call.getSnapshot().captureGaps).toEqual([
    { speaker: 'agent', reason: 'turn-interrupted' },
  ])
  call.emit(1, completed, 'late', 'Too late.')
  expect(call.getSnapshot().sourceVersion.records).toHaveLength(1)
})

it('keeps both speakers when acknowledged and streaming turns finish late after hangup', async () => {
  const call = harness()
  await call.start({ caller: stream, agent: stream })
  call.emit(1, completed, 'hello', 'Welcome.')
  call.sample(0.1, 160)
  call.stop()
  call.sample(0, 2500)
  call.emit(0, 'input_audio_buffer.committed', 'question')
  call.sample(0, 1500)
  call.emit(1, delta, 'answer', 'For how')
  call.sample(0, 7000)
  call.emit(0, completed, 'question', 'What are the rates?')
  call.emit(1, completed, 'answer', 'For how many days?')
  expect(call.getSnapshot().formatted).toBe(
    'Sales Rep: Welcome.\nCaller: What are the rates?\nSales Rep: For how many days?',
  )
  expect(call.getSnapshot().isDraining).toBe(false)
})

it('drains an existing commit once and cancels the drain on restart', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.sample(0.12, 320)
  call.sample(0, 1000)
  call.stop()
  expect(call.send).toHaveBeenCalledTimes(2)
  expect(call.channels[0].signal.aborted).toBe(false)
  await call.start({ caller: stream })
  expect(call.channels[0].signal.aborted).toBe(true)
  call.emit(0, completed, 'late', 'Previous call.')
  call.sample(0, 3000)
  expect(call.getSnapshot().sourceVersion.records).toEqual([])
  expect(call.channels[1].signal.aborted).toBe(false)
  call.stop()
})

it('records an interrupted turn as a gap and stops sending after hangup', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.sample(0.15, 500)
  call.emit(0, delta, 'incomplete', ' My number')
  call.emit(0, delta, 'incomplete', ' is ')
  call.stop()
  expect(call.send).toHaveBeenLastCalledWith({
    type: 'input_audio_buffer.commit',
    event_id: expect.any(String),
  })
  call.sample(0, 20000)
  expect(call.send).toHaveBeenCalledTimes(2)
  expect(call.getSnapshot().captureGaps).toContainEqual({
    speaker: 'caller',
    reason: 'turn-interrupted',
  })
  expect(call.getSnapshot().partials).toEqual([])
  expect(call.getSnapshot().formatted).toBe('')
  expect(call.getSnapshot()).toMatchObject({
    turns: [],
    sourceVersion: { records: [{ rawText: ' My number is ' }] },
    quarantined: [{ reason: 'interrupted', fragment: ' My number is ' }],
  })
})

it('hides complete assistant replies and glossaries but streams the unfinished suffix verbatim', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.emit(
    0,
    delta,
    'one',
    'Sure! What do you need help with regarding billboard advertising sales?',
  )
  expect(call.getSnapshot().partials).toEqual([])
  call.emit(
    0,
    delta,
    'one',
    ' Billboard Source, Nutshell, bulletin, poster, LED. I need  bill board sour ',
  )
  expect(call.getSnapshot().interimText).toBe('I need  bill board sour ')
  call.stop()
})

it('hides completed lecture sentences without editing an unfinished delta', async () => {
  const call = harness()
  await call.start({ caller: stream })
  call.emit(
    0,
    delta,
    'one',
    'Yes. Out-of-home (OOH) advertising refers to advertising outside the home. It includes billboards. I want  to ',
  )
  expect(call.getSnapshot().interimText).toBe('Yes. I want  to ')
  call.stop()
})

it('keeps lecture context across a final and a partial without losing source turns', async () => {
  const call = harness()
  await call.start({ caller: stream })
  const definition =
    'Out-of-home (OOH) advertising refers to advertising outside the home.'
  const continuation = 'It includes billboards.'
  call.emit(0, completed, 'first', definition)
  call.emit(0, delta, 'second', `${continuation} I want  to `)
  expect(call.getSnapshot().interimText).toBe('I want  to ')
  const final = `${continuation} I want to advertise.`
  call.emit(0, completed, 'second', final)
  const snapshot = call.getSnapshot()
  expect(snapshot.formatted).toBe('Caller: I want to advertise.')
  expect(
    snapshot.sourceVersion.records.map((record) => record.rawText),
  ).toEqual([definition, final])
  expect(snapshot.quarantined).toMatchObject([
    { reason: 'lecture', fragment: definition, rawText: definition },
    { reason: 'lecture', fragment: continuation, rawText: final },
  ])
  call.stop()
})

it('publishes eligible speech immediately and reuses unaffected turns after a late insertion', () => {
  const call = createLiveCallTranscription()
  const updates = vi.fn(() => call.getSnapshot())
  call.subscribe(updates)
  const first = {
    id: 'one',
    timestamp: 1,
    speaker: 'caller' as const,
    rawText: 'I need a digital billboard near Denver airport for three months.',
  }
  const last = {
    ...first,
    id: 'three',
    timestamp: 3,
    rawText: 'Please send me the pricing.',
  }
  const late = {
    ...first,
    id: 'two',
    timestamp: 2,
    rawText: 'Our budget is $5000.',
  }
  call.appendTurn(first)
  const initial = call.getSnapshot()
  expect(updates).toHaveReturnedWith(initial)
  expect(initial.extractionReady).toBe(true)
  expect(initial.formatted).toBe(`Caller: ${first.rawText}`)
  call.appendTurn(last)
  const before = call.getSnapshot()
  call.appendTurn(late)
  const after = call.getSnapshot()
  expect(updates).toHaveBeenCalledTimes(3)
  expect(after.turns.map((turn) => turn.id)).toEqual(['one', 'two', 'three'])
  expect(after.turns[0]).toBe(initial.turns[0])
  expect(after.turns[2]).toBe(before.turns[1])
  expect(before.sourceVersion.records).toEqual([first, last])
  expect(after.sourceVersion.contentHash).toBe(
    createHash('sha256')
      .update(JSON.stringify([first, late, last]))
      .digest('hex'),
  )
  call.clear()
  call.appendTurn(last)
  expect(call.getSnapshot().sourceVersion.contentHash).toBe(
    createHash('sha256')
      .update(JSON.stringify([last]))
      .digest('hex'),
  )
})

it('matches batch cleanup when late repetitions trigger another pass across speakers', () => {
  const call = createLiveCallTranscription()
  const lines = [
    'I work at Mazda.',
    'Billboard Source.',
    'Billboard Source.',
    'Please send pricing.',
    'Posters are printed advertisements.',
    'Out-of-home (OOH) advertising refers to outdoor ads.',
    'They include signs.',
    'I need Denver. ###',
  ]
  const arrived: string[] = []
  for (const timestamp of [0, 1, 3, 4, 5, 6, 7, 2]) {
    const speaker = timestamp === 4 || timestamp === 6 ? 'agent' : 'caller'
    const rawText = lines[timestamp]
    call.appendTurn({ id: String(timestamp), timestamp, speaker, rawText })
    arrived[timestamp] =
      `${speaker === 'agent' ? 'Sales Rep' : 'Caller'}: ${rawText}`
    expect(call.getSnapshot().formatted).toBe(
      sanitizeCallTranscript(arrived.filter(Boolean).join('\n')),
    )
  }
  expect(call.getSnapshot().quarantined.map(({ id }) => id)).toEqual([
    '7',
    '5',
    '1',
    '2',
    '4',
    '6',
  ])
})

it('revises a partial immediately when a delayed final changes its preceding context', async () => {
  const call = harness()
  await call.start({ caller: stream })
  const raw = 'It includes billboards. I need  a '
  call.emit(0, delta, 'second', raw)
  const onset = call.getSnapshot().partials[0].timestamp
  const previous = {
    speaker: 'caller' as const,
    id: 'one',
    timestamp: onset - 2,
    rawText:
      'Out-of-home (OOH) advertising refers to advertising outside the home.',
  }
  call.appendTurn(previous)
  expect(call.getSnapshot().interimText).toBe('I need  a ')
  call.appendTurn({
    ...previous,
    id: 'later',
    timestamp: onset + 1,
    rawText: 'Which market?',
  })
  expect(call.getSnapshot().interimText).toBe('I need  a ')
  call.appendTurn({
    ...previous,
    id: 'between',
    timestamp: onset - 1,
    rawText: 'What does that include?',
  })
  expect(call.getSnapshot().interimText).toBe(raw)
  call.stop()
})

it('preserves overlapping partials and orders late finals by onset across channels', async () => {
  const call = harness()
  await call.start({ caller: stream, agent: stream })
  const unfinished = 'I wanted to ask about '.repeat(20) + 'Billboard Sour'
  call.emit(0, 'input_audio_buffer.speech_started', 'one')
  call.emit(0, delta, 'one', unfinished)
  call.sample(0, 100)
  call.emit(1, 'input_audio_buffer.speech_started', 'one')
  call.emit(1, delta, 'one', 'Which ')
  call.emit(1, delta, 'one', 'city?')
  expect(call.getSnapshot()).toMatchObject({
    interimSpeaker: 'agent',
    interimText: 'Which city?',
    partials: [{ text: unfinished }, { text: 'Which city?' }],
  })
  call.emit(1, completed, 'one', 'Which city?')
  expect(call.getSnapshot().interimText).toBe(unfinished)
  call.emit(0, completed, 'one', 'I found Billboard Source online.')
  call.emit(0, completed, 'one', 'duplicate')
  expect(call.getSnapshot().formatted).toBe(
    'Caller: I found Billboard Source online.\nSales Rep: Which city?',
  )
  call.stop()
})

it('retains the original lead 27364 artifacts for audit without projecting them into intake', async () => {
  const call = harness()
  await call.start({ caller: stream })
  const glossary =
    'Billboard Source, Nutshell, bulletin, poster, digital billboard, static bulletin, out-of-home, OOH, CPM, impressions, DEC, daily effective circulation, vinyl, trivision, and LED.'
  const artifacts = [
    glossary,
    glossary.replace('and LED', 'LED'),
    'Sure! What do you need help with regarding billboard advertising sales?',
    'Out-of-home (OOH) advertising refers to advertising outside the home. It includes billboards. Posters are printed advertisements. CPM stands for cost per thousand. DEC measures daily effective circulation.',
    '###',
    'Billboard Source',
    'Billboard Source',
  ]
  call.emit(0, delta, '0', glossary)
  expect(call.getSnapshot().partials).toEqual([])
  artifacts.forEach((raw, i) => call.emit(0, completed, String(i), raw))
  const evidence = call.getSnapshot()
  expect(
    evidence.sourceVersion.records.map((record) => record.rawText),
  ).toEqual(artifacts)
  expect(evidence.formatted).toBe('')
  expect(evidence.captureGaps).toContainEqual({ reason: 'all-quarantined' })
  expect(evidence.quarantined.map((item) => item.reason)).toEqual(
    expect.arrayContaining(['glossary', 'lecture', 'silence']),
  )
  call.emit(
    0,
    completed,
    'real',
    'Thanks for calling Billboard Source. We can help with Denver.',
  )
  expect(call.getSnapshot().extractionReady).toBe(true)
  expect(evidence.sourceVersion.records).toHaveLength(artifacts.length)
  expect(Object.isFrozen(evidence.sourceVersion.records[0])).toBe(true)
  call.stop()
})

it('commits on a fallback timer without assuming silence when monitoring fails', async () => {
  const call = harness({
    monitor() {
      throw Error('unsupported')
    },
  })
  await call.start({ caller: stream })
  call.sample(undefined, 4100)
  expect(call.send).toHaveBeenLastCalledWith({
    type: 'input_audio_buffer.commit',
    event_id: expect.any(String),
  })
  call.emit(0, 'input_audio_buffer.committed', 'first')
  call.emit(0, completed, 'first', 'Billboard Source')
  expect(call.getSnapshot().formatted).toBe('Caller: Billboard Source')
  expect(call.getSnapshot().captureGaps).toEqual(
    expect.arrayContaining([
      { reason: 'telemetry-unavailable', speaker: 'caller' },
      { reason: 'track-unavailable', speaker: 'agent' },
    ]),
  )
  call.stop()
})

it('continues the surviving speaker and rejects events from stopped and restarted calls', async () => {
  const channels: Channel[] = []
  const call = harness({
    connect: async (channel) => {
      channels.push(channel)
      if (channels.length === 1) throw Error('offline')
      return () => undefined
    },
  })
  await call.start({ caller: stream, agent: stream })
  expect(call.getSnapshot().captureGaps).toContainEqual({
    speaker: 'caller',
    reason: 'channel-failed',
  })
  const event = { type: completed, item_id: 'one', transcript: 'Welcome!' }
  channels[1].receive(event)
  expect(call.getSnapshot().formatted).toBe('Sales Rep: Welcome!')
  await call.start({ caller: stream })
  expect(channels[1].signal.aborted).toBe(true)
  channels[1].receive({ ...event, item_id: 'late' })
  call.stop()
  channels[2].receive(event)
  expect(call.getSnapshot().turns).toEqual([])
})

it.each([completed, 'conversation.item.input_audio_transcription.failed'])(
  'retires an empty %s without interrupting the next answer',
  async (type) => {
    const call = harness()
    await call.start({ agent: stream })
    call.sample(0.1, 400)
    call.sample(0, 1000)
    call.emit(0, 'input_audio_buffer.committed', 'old')
    call.emit(0, type, 'old', '')
    call.sample(0, 15000)
    call.emit(0, completed, 'silence', '')
    call.sample(0, 3000)
    call.sample(0.1, 3000)
    call.emit(0, completed, 'answer', 'I will send the rates.')
    expect(call.getSnapshot().formatted).toBe(
      'Sales Rep: I will send the rates.',
    )
    call.stop()
  },
)

it('reports readiness only once both requested speakers are connected', async () => {
  const pending = Promise.withResolvers<() => void>()
  const call = harness({
    connect: async ({ speaker }) =>
      speaker === 'agent' ? pending.promise : () => undefined,
  })
  const start = call.start({ caller: stream, agent: stream })
  await vi.advanceTimersByTimeAsync(600)
  expect(call.getSnapshot().status).toBe('Connecting transcription...')
  pending.resolve(() => undefined)
  await start
  expect(call.getSnapshot().status).toBe('Transcribing call...')
  call.cancel()
})

it('finishes buffered speech after a quick hangup within the original deadline', async () => {
  const pending = Promise.withResolvers<() => void>()
  const send = vi.fn()
  const startTime = Date.now()
  const call = harness({
    connect: () => pending.promise,
    buffer: ({ level, drained, track }) => ({
      stream,
      track,
      stop: vi.fn(),
      async play() {
        if (track.id === 'mic')
          level({
            rms: 0.1,
            capturedFrom: startTime,
            playedThrough: startTime + 40,
          })
        drained()
      },
    }),
  })
  const mic = {
    getAudioTracks: () => [{ id: 'mic' }],
  } as unknown as MediaStream
  const start = call.start({ agent: mic, caller: stream })
  call.stop()
  expect(call.getSnapshot().isDraining).toBe(true)
  await vi.advanceTimersByTimeAsync(4000)
  pending.resolve(send)
  await start
  expect(call.getSnapshot().affectedSpeakers).toEqual([])
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: 'input_audio_buffer.commit' }),
  )
  await vi.advanceTimersByTimeAsync(15999)
  expect(call.getSnapshot().isDraining).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(call.getSnapshot().isDraining).toBe(false)
  expect(call.getSnapshot().affectedSpeakers).toEqual(['Sales Rep'])
})

it('flags the speaker still connecting at hangup but not on cancellation', async () => {
  const pending = Promise.withResolvers<() => void>()
  const call = harness({
    connect: async ({ speaker }) =>
      speaker === 'agent' ? pending.promise : () => undefined,
  })
  const first = call.start({ caller: stream, agent: stream })
  await vi.advanceTimersByTimeAsync(1)
  call.cancel()
  expect(call.getSnapshot().affectedSpeakers).toEqual([])
  const second = call.start({ caller: stream, agent: stream })
  await vi.advanceTimersByTimeAsync(1)
  call.stop()
  pending.resolve(() => undefined)
  await Promise.all([first, second])
  expect(call.getSnapshot().affectedSpeakers).toEqual(['Sales Rep'])
})

const microphone = { ...stream } as MediaStream
const monitorRep: NonNullable<Options['monitor']> = (source) => () =>
  source === microphone ? 0.1 : 0

it('recovers stalled speech but leaves a quiet listener and completed speech connected', async () => {
  const call = harness({ monitor: monitorRep })
  await call.start({ caller: stream, agent: microphone })
  await vi.advanceTimersByTimeAsync(16000)
  call.emit(0, completed, 'quiet-1', '')
  call.emit(1, completed, 'hello', 'Welcome.')
  await vi.advanceTimersByTimeAsync(21000)
  call.emit(0, completed, 'quiet-2', '')
  expect(call.channels).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(15000)
  expect(call.channels.map((c) => c.speaker)).toEqual([
    'caller',
    'agent',
    'agent',
  ])
  call.stop()
})

it.each([0, undefined])(
  'keeps a listening rep connected with level %s',
  async (level) => {
    const call = harness()
    await call.start({ caller: stream, agent: stream })
    for (let i = 0; i < 3; i++) {
      call.sample(level, level === undefined ? 4000 : 15000)
      call.emit(0, completed, String(i), 'We need several locations.')
      call.emit(1, completed, String(i), '')
    }
    await vi.advanceTimersByTimeAsync(500)
    call.sample(0.1, 400)
    call.emit(1, completed, 'answer', 'Which locations?')
    expect(call.getSnapshot().formatted).toContain(
      'Sales Rep: Which locations?',
    )
    expect(call.getSnapshot().affectedSpeakers).toEqual([])
    call.cancel()
  },
)

it.each([true, false])(
  'recovers stalled transcription without levels (acknowledged: %s)',
  async (acknowledged) => {
    const call = harness({ monitor: () => () => undefined })
    await call.start({ caller: stream, agent: microphone })
    call.emit(1, completed, 'hello', 'Welcome.')
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(4000)
      call.emit(0, 'input_audio_buffer.committed', String(i))
      call.emit(0, completed, String(i), '')
      if (acknowledged) call.emit(1, 'input_audio_buffer.committed', String(i))
    }
    await vi.advanceTimersByTimeAsync(500)
    expect(call.channels.map((channel) => channel.speaker)).toEqual([
      'caller',
      'agent',
      'agent',
    ])
    call.emit(2, completed, 'reply', 'How many locations?')
    expect(call.getSnapshot().formatted).toContain(
      'Sales Rep: How many locations?',
    )
    call.cancel()
  },
)

it('flags speech during successful connection setup only on the speaking channel', async () => {
  const pending = Promise.withResolvers<() => void>()
  const call = harness({
    monitor: monitorRep,
    connect: () => pending.promise,
  })
  const start = call.start({ caller: stream, agent: microphone })
  await vi.advanceTimersByTimeAsync(600)
  pending.resolve(() => undefined)
  await start
  expect(call.getSnapshot().affectedSpeakers).toEqual(['Sales Rep'])
  call.cancel()
})

it.each([completed, 'conversation.item.input_audio_transcription.failed'])(
  'recovers repeated %s without requiring the caller to speak',
  async (event) => {
    const call = harness({ monitor: monitorRep })
    await call.start({ caller: stream, agent: microphone })
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(15000)
      call.emit(0, completed, String(i), '')
      call.emit(1, 'input_audio_buffer.committed', String(i))
      call.emit(1, event, String(i), '')
    }
    await vi.advanceTimersByTimeAsync(500)
    expect(call.channels.map((channel) => channel.speaker)).toEqual([
      'caller',
      'agent',
      'agent',
    ])
    call.cancel()
  },
)

it.each([
  { identified: true, intermittent: false },
  { identified: false, intermittent: false },
  { identified: true, intermittent: true },
  { identified: false, intermittent: true },
])(
  'recovers rejected speech but not rejected silence (event ID: $identified, intermittent: $intermittent)',
  async ({ identified, intermittent }) => {
    let missing = false
    const call = harness({
      monitor: (source, signal) => {
        const sample = monitorRep(source, signal)
        return () => (missing ? undefined : sample())
      },
    })
    await call.start({ caller: stream, agent: microphone })
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(intermittent ? 3960 : 14960)
      missing = intermittent
      await vi.advanceTimersByTimeAsync(40)
      missing = false
      const event_id = identified
        ? call.send.mock.lastCall?.[0].event_id
        : undefined
      for (const channel of call.channels) {
        channel.receive({
          type: 'error',
          error: { code: 'input_audio_buffer_commit_empty', event_id },
        })
      }
    }
    await vi.advanceTimersByTimeAsync(500)
    expect(call.channels.map((channel) => channel.speaker)).toEqual([
      'caller',
      'agent',
      'agent',
    ])
    call.cancel()
  },
)

it('detects untranscribed rep speech after the greeting and resumes without losing caller turns', async () => {
  const call = harness({ monitor: monitorRep })
  await call.start({ caller: stream, agent: microphone })
  call.emit(1, completed, 'hello', 'Welcome.')
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(i === 0 ? 15000 : 14000)
    call.emit(1, 'input_audio_buffer.committed', String(i))
    await vi.advanceTimersByTimeAsync(1000)
    call.emit(0, completed, String(i), 'What are the rates?')
    call.emit(1, completed, String(i), '')
  }
  await vi.advanceTimersByTimeAsync(1500)
  expect(call.channels.map((c) => c.speaker)).toEqual([
    'caller',
    'agent',
    'agent',
  ])
  call.emit(1, completed, 'late', 'It depends on duration.')
  call.emit(2, completed, 'answer', 'For how many days?')
  call.stop()
  expect(call.getSnapshot().turns).toHaveLength(6)
  expect(call.getSnapshot().formatted).toContain(
    'Sales Rep: It depends on duration.',
  )
  expect(call.getSnapshot().formatted).toContain(
    'Sales Rep: For how many days?',
  )
  expect(call.getSnapshot().captureGaps).toContainEqual(
    expect.objectContaining({ speaker: 'agent' }),
  )
})

it.each([
  { speaker: 'agent', lost: 1, survivor: 0, other: 'caller' },
  { speaker: 'caller', lost: 0, survivor: 1, other: 'agent' },
])(
  'recovers a dropped $speaker without restarting the other speaker',
  async ({ speaker, lost, survivor, other }) => {
    const call = harness()
    await call.start({ caller: stream, agent: stream })
    call.emit(1, completed, 'one', 'Welcome.')
    call.channels[lost].disconnected()
    call.emit(survivor, completed, 'two', 'Pricing?')
    await vi.advanceTimersByTimeAsync(1500)
    expect(call.channels.map((c) => c.speaker)).toEqual([
      'caller',
      'agent',
      speaker,
    ])
    call.emit(2, completed, 'one', 'Akron.')
    call.emit(survivor, completed, 'three', 'Which street?')
    expect(call.getSnapshot().turns.map((t) => [t.speaker, t.text])).toEqual([
      ['agent', 'Welcome.'],
      [other, 'Pricing?'],
      [speaker, 'Akron.'],
      [other, 'Which street?'],
    ])
    call.channels[2].disconnected()
    call.stop()
    await vi.advanceTimersByTimeAsync(30000)
    expect(call.channels).toHaveLength(3)
  },
)

it('follows a replacement Twilio microphone even when the old track stops without an ended event', async () => {
  const call = harness()
  const track = { readyState: 'live' }
  let mic = { getAudioTracks: () => [track] } as unknown as MediaStream
  await call.start({
    caller: stream,
    get agent() {
      return mic
    },
  })
  call.emit(1, completed, 'start', 'Welcome.')
  track.readyState = 'ended'
  mic = stream
  await vi.advanceTimersByTimeAsync(1500)
  expect(call.channels[2]?.stream).toBe(mic)
  call.emit(0, completed, 'a', 'Pricing?')
  call.emit(2, completed, 'b', 'For how many days?')
  expect(call.getSnapshot().formatted).toBe(
    'Sales Rep: Welcome.\nCaller: Pricing?\nSales Rep: For how many days?',
  )
  call.stop()
})

it('cancels an in-flight token fetch on stop', async () => {
  const request = vi.fn(
    (_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      ),
  )
  vi.stubGlobal('fetch', request)
  const call = createLiveCallTranscription({ monitor: () => () => 0 })
  const pending = call.start({ caller: stream })
  call.stop()
  expect(request.mock.calls[0][0]).toBe('/api/token?speaker=caller')
  expect(request.mock.calls[0][1].signal.aborted).toBe(true)
  await pending
  expect(call.getSnapshot().status).toBe('')
})
