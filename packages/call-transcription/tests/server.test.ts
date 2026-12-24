import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import {
  createLiveTranscriptionToken,
  sanitizeCallTranscript,
  transcribeRecordedCall,
} from '../server'

it('removes only injected sentences and repairs technical vocabulary in context', () => {
  const transcript = [
    'Caller: I found bill board source online. Sure! What do you need help with regarding billboard advertising sales?',
    'Sales Rep: Out-of-home (OOH) advertising refers to ads outside the home. It includes posters and billboards. We offer try vision billboards.',
    'Sales Rep: Put the C.P.M. and D.E.C. for the O.O.H. L.E.D. billboard in nut shell CRM.',
    'Caller: In a nut shell, try vision therapy.',
  ].join('\n')
  const clean = sanitizeCallTranscript(transcript)
  expect(clean).toBe(
    [
      'Caller: I found Billboard Source online.',
      'Sales Rep: We offer trivision billboards.',
      'Sales Rep: Put the CPM and DEC for the OOH LED billboard in Nutshell CRM.',
      'Caller: In a nut shell, try vision therapy.',
    ].join('\n'),
  )
  expect(sanitizeCallTranscript(clean)).toBe(clean)
})

it('mints a transcription secret with the same safe hints as file uploads', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      value: 'ephemeral',
      session: { id: 'nested' },
      id: 'outer',
      expires_at: 123,
    }),
  )
  expect(await createLiveTranscriptionToken('test', 'agent', request)).toEqual({
    value: 'ephemeral',
    sessionId: 'nested',
    expiresAt: 123,
    model: 'gpt-live-transcribe',
  })
  const { session } = JSON.parse(String(request.mock.calls[0][1]?.body))
  const input = session.audio.input
  expect(input.turn_detection).toBeNull()
  expect(input.noise_reduction).toEqual({ type: 'near_field' })
  expect(input.transcription).toEqual({
    model: 'gpt-live-transcribe',
    languages: ['en'],
    keywords: expect.arrayContaining(['Billboard Source', 'DEC', 'trivision']),
    delay: 'low',
  })
})

it('accepts flat session identifiers and hides invalid provider responses', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ value: 'token', id: 'flat' }))
    .mockResolvedValueOnce(Response.json({ error: 'private' }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ id: 'missing-token' }))
  expect(
    await createLiveTranscriptionToken('test', 'agent', request),
  ).toMatchObject({
    sessionId: 'flat',
  })
  expect(
    await createLiveTranscriptionToken('test', 'agent', request),
  ).toBeNull()
  expect(
    await createLiveTranscriptionToken('test', 'agent', request),
  ).toBeNull()
})

it('references one raw recording across noisy fragments', async () => {
  const text = '###\n'.repeat(1100)
  const result = await transcribeRecordedCall(
    new File([], 'noisy.wav'),
    async () => ({ text }),
  )
  expect(result.sourceVersion.records[0].rawText).toBe(text)
  expect(result.quarantined).toHaveLength(1100)
  expect(result.quarantined[0]).toEqual({
    id: result.sourceVersion.records[0].id,
    reason: 'noise',
    fragment: '###',
  })
  expect(JSON.stringify(result).length).toBeLessThan(100_000)
})

it('retains the verbatim recording even when every sentence is quarantined', async () => {
  const file = new File([], 'call.wav')
  const raw =
    '  ###\nBillboard Source, Nutshell, bulletin, poster, digital billboard, static bulletin, LED.'
  const upload = vi.fn(async () => ({ text: raw, usage: { seconds: 17.5 } }))
  const result = await transcribeRecordedCall(file, upload)
  expect(upload).toHaveBeenCalledWith({
    file,
    model: 'gpt-transcribe',
    response_format: 'json',
    languages: ['en'],
    keywords: expect.arrayContaining(['Billboard Source', 'DEC', 'trivision']),
  })
  expect(result).toMatchObject({
    text: '',
    segments: [],
    durationSeconds: 17.5,
    captureGaps: [{ reason: 'all-quarantined' }],
  })
  expect(result.sourceVersion.records[0].rawText).toBe(raw)
  expect(Object.isFrozen(result.sourceVersion.records[0])).toBe(true)
  expect(result.sourceVersion.contentHash).toBe(
    createHash('sha256')
      .update(JSON.stringify(result.sourceVersion.records))
      .digest('hex'),
  )
  expect(result.quarantined.map((item) => item.reason)).toEqual([
    'noise',
    'glossary',
  ])
})

it('preserves answers to questions and removes phantom runs even across quarantined lines', () => {
  const input =
    'Sales Rep: We have openings.\nCaller: Billboard Source\nCaller: ###\nCaller: Billboard Source\nSales Rep: Who did you call?\nCaller: Billboard Source\nCaller: Billboard Source'
  const clean = sanitizeCallTranscript(input)
  expect(clean).toBe(
    'Sales Rep: We have openings.\nSales Rep: Who did you call?\nCaller: Billboard Source\nCaller: Billboard Source',
  )
  expect(sanitizeCallTranscript(clean)).toBe(clean)
})

it('quarantines mid-recording stubs without dropping opening greetings or answers', async () => {
  const raw =
    'Billboard Source. I work at Mazda. Billboard Source. Billboard Source. Call me tomorrow. Who did you call? Billboard Source. Billboard Source.'
  const clean =
    'Billboard Source. I work at Mazda. Call me tomorrow. Who did you call? Billboard Source. Billboard Source.'
  const recording = await transcribeRecordedCall(
    new File([], 'call.wav'),
    async () => ({ text: raw }),
  )
  expect(recording.text).toBe(clean)
  expect(recording.sourceVersion.records[0].rawText).toBe(raw)
  expect(recording.quarantined.map((item) => item.reason)).toEqual([
    'repetition',
    'repetition',
  ])
  expect(sanitizeCallTranscript(raw)).toBe(clean)
  expect(sanitizeCallTranscript(clean)).toBe(clean)
})

it('removes interrupted lectures in one pass without joining different speakers', () => {
  const raw = [
    'Caller: Posters are printed advertisements. What do you need help with regarding billboard advertising sales? They include billboards.',
    'Caller: I work at Mazda.',
    'Sales Rep: Out-of-home (OOH) advertising refers to advertising outside the home.',
    'Sales Rep: It includes billboards.',
    'Sales Rep: Posters are printed advertisements.',
    'Sales Rep: CPM stands for cost per thousand.',
    'Sales Rep: DEC measures daily effective circulation.',
    'Caller: They include installation.',
  ].join('\n')
  const clean = sanitizeCallTranscript(raw)
  expect(clean).toBe(
    'Caller: I work at Mazda.\nCaller: They include installation.',
  )
  expect(sanitizeCallTranscript(clean)).toBe(clean)
})

it.each([
  [
    'Posters are printed advertisements. Billboard Source. Billboard Source. They include billboards.',
    '',
  ],
  [
    'Billboard Source, Nutshell, bulletin, poster, digital billboard, static bulletin, out of home, OOH, CPM, impressions, DEC, daily effective circulation, vinyl, trivision, and LED.',
    '',
  ],
  [
    'Billboard Source; digital-billboard; out–of–home; daily effective circulation & LED.',
    '',
  ],
  [
    'We sell digital billboards, posters, out of home and LED.',
    'We sell digital billboards, posters, out of home and LED.',
  ],
  [
    'My billboard should say Try Vision Therapy.',
    'My billboard should say Try Vision Therapy.',
  ],
  [
    'Our try vision billboard should say Try Vision Therapy.',
    'Our trivision billboard should say Try Vision Therapy.',
  ],
])('cleans artifacts once without rewriting ad copy: %s', (raw, expected) => {
  const clean = sanitizeCallTranscript(raw)
  expect(clean).toBe(expected)
  expect(sanitizeCallTranscript(clean)).toBe(clean)
})

it('drops dense vocabulary lists with filler but keeps conversational offers', () => {
  const list =
    'Billboard Source, Nutshell, bulletin, poster, digital billboard, LED, and more.'
  const offer =
    'We offer bulletins, posters, digital billboards, LED, and more.'
  expect(sanitizeCallTranscript(`${list} ${offer}`)).toBe(offer)
})

it('stabilizes newly adjacent lecture fragments before publishing the transcript', () => {
  const input = [
    'Sales Rep: Posters are printed advertisements.',
    'Caller: Out-of-home (OOH) advertising refers to advertising outside the home.',
    'Sales Rep: They include billboards.',
    'Caller: Please send me pricing.',
  ].join('\n')
  const clean = sanitizeCallTranscript(input)
  expect(clean).toBe('Caller: Please send me pricing.')
  expect(sanitizeCallTranscript(clean)).toBe(clean)
})

it('keeps price comparisons intact across repeated sanitization', () => {
  const clean = sanitizeCallTranscript(
    'Posters are printed advertisements. ... They are cheaper.',
  )
  expect(clean).toBe('Posters are printed advertisements. They are cheaper.')
  expect(sanitizeCallTranscript(clean)).toBe(clean)
})

it.each([
  'Posters are available. They are cheaper.',
  'Billboard Source offers various advertising options, including posters near my dealership.',
])('preserves conversational availability and offer details: %s', (speech) => {
  expect(sanitizeCallTranscript(speech)).toBe(speech)
})

it('isolates technical repairs from ordinary words in adjacent sentences', () => {
  const speech =
    'We sell billboards. Try vision therapy. In a nut shell, we use a CRM.'
  expect(sanitizeCallTranscript(speech)).toBe(speech)
})
