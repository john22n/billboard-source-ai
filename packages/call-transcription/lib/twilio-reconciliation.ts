import twilio from 'twilio'
import { z } from 'zod'
import { serverConfig } from '@/lib/config'
import type { Speaker } from './config'
import { finalEvidence, type CaptureGap } from './integrity'
import {
  mergeSpeech,
  orderSpeech,
  streamedTurns,
  type Evidence,
  type TwilioTurn,
} from './twilio'

const channel = z.object({
  participants: z.array(
    z.object({
      channel_participant: z.number().int().min(1).max(2),
      role: z
        .string()
        .toLowerCase()
        .pipe(z.enum(['agent', 'customer'])),
    }),
  ),
})

const sentence = z.object({
  sid: z.string().min(1),
  mediaChannel: z.number().int(),
  sentenceIndex: z.number().int().nonnegative(),
  startTime: z.string().nullish(),
  endTime: z.string().nullish(),
  transcript: z.string(),
})

function offset(value: string | null | undefined, origin: number | undefined) {
  if (!value || !/^(?:\d+:){0,2}\d+(?:\.\d+)?s?$/.test(value)) return null
  const seconds = value
    .replace(/s$/, '')
    .split(':')
    .reduce((total, part) => total * 60 + Number(part), 0)
  const ms = (origin ?? 0) + Math.round(seconds * 1000)
  return Number.isSafeInteger(ms) ? ms : null
}

export async function persistedTranscript(row: Evidence) {
  const { accountSid, authToken } =
    serverConfig.twilio.requireAccountCredentials()
  const serviceSid = serverConfig.twilio.intelligenceServiceSid
  if (!row.transcription_sid || !serviceSid) return null
  const transcript = twilio(accountSid, authToken, {
    timeout: 8000,
  }).intelligence.v2.transcripts(row.transcription_sid)
  const result = await transcript.fetch()
  if (
    result.status !== 'completed' ||
    result.sid !== row.transcription_sid ||
    result.accountSid !== accountSid ||
    result.serviceSid !== serviceSid
  )
    return null
  const { participants } = channel.parse(result.channel)
  const speakers = new Map<number, Speaker>()
  for (const participant of participants)
    speakers.set(
      participant.channel_participant,
      participant.role === 'agent' ? 'agent' : 'caller',
    )
  if (new Set(speakers.values()).size !== participants.length) return null
  const start = result.mediaStartTime?.getTime()
  const sentences = z
    .array(sentence)
    .parse(await transcript.sentences.list({ pageSize: 1000 }))
  const turns = providerTurns(sentences, speakers, start, row.inbound_speaker)
  return { turns, speakers: [...speakers.values()] }
}

function providerTurns(
  sentences: z.infer<typeof sentence>[],
  speakers: Map<number, Speaker>,
  start: number | undefined,
  inbound: Speaker,
) {
  const seen = new Set<string>()
  return sentences
    .sort(
      (a, b) => a.sentenceIndex - b.sentenceIndex || a.sid.localeCompare(b.sid),
    )
    .filter(({ sid }) => !seen.has(sid) && seen.add(sid))
    .map((item): TwilioTurn => {
      const speaker = speakers.get(item.mediaChannel)
      if (!speaker) throw new Error('Unbound transcript participant')
      const startMs = offset(item.startTime, start)
      const endMs = offset(item.endTime, start)
      return {
        id: item.sid,
        sequenceId: item.sentenceIndex,
        speaker,
        text: item.transcript,
        track: speaker === inbound ? 'inbound_track' : 'outbound_track',
        timing: {
          source: 'media',
          clock: start === undefined ? 'media' : 'utc',
          startMs,
          endMs,
        },
        timestamp: start === undefined ? null : startMs,
        isFinal: true,
      }
    })
}

type Persisted = Awaited<ReturnType<typeof persistedTranscript>>

const smallNumbers =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  )
const tens =
  'zero ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ')

function spokenNumber(value: number): string {
  if (value < 20) return smallNumbers[value]
  const scale =
    value >= 1000000 ? 1000000 : value >= 1000 ? 1000 : value >= 100 ? 100 : 10
  const whole = Math.floor(value / scale)
  const unit =
    scale === 100 ? 'hundred' : scale === 1000 ? 'thousand' : 'million'
  const prefix = scale === 10 ? tens[whole] : `${spokenNumber(whole)} ${unit}`
  return value % scale ? `${prefix} ${spokenNumber(value % scale)}` : prefix
}

function words(turn: TwilioTurn) {
  return turn.text
    .toLowerCase()
    .replace(/\$([\d,]+)(?![\d,]|\.\d)/g, (raw, amount: string) => {
      const value = Number(amount.replaceAll(',', ''))
      return Number.isSafeInteger(value)
        ? `${spokenNumber(value)} ${value === 1 ? 'dollar' : 'dollars'}`
        : raw
    })
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function matchingSpan(live: string[], saved: string[], i: number, j: number) {
  let left = live[i],
    right = saved[j]
  while (left !== right) {
    if (left.startsWith(right + ' ') && j + 1 < saved.length)
      right += ' ' + saved[++j]
    else if (right.startsWith(left + ' ') && i + 1 < live.length)
      left += ' ' + live[++i]
    else return null
  }
  return { i, j, phrase: left }
}

function matchedTurn(
  saved: TwilioTurn,
  streams: TwilioTurn[],
  split: boolean,
  index: number,
): TwilioTurn {
  if (streams.length > 1)
    return {
      ...saved,
      streamMatches: streams.map(({ id, sequenceId, timing }) => ({
        id,
        sequenceId,
        timing,
      })),
    }
  const [stream] = streams
  if (index > 0) return { ...saved, utteranceId: stream.id }
  const turn = { ...saved, utteranceId: stream.id, streamTiming: stream.timing }
  if (!split && saved.timing?.startMs == null && stream.timestamp !== null) {
    turn.timing = stream.timing
    turn.timestamp = stream.timestamp
  }
  return turn
}

function withinMatchWindow(
  stream: TwilioTurn,
  saved: TwilioTurn,
  callback: number | undefined,
  phrase: string,
) {
  if (saved.timestamp === null) return true
  if (stream.timestamp !== null)
    return Math.abs(stream.timestamp - saved.timestamp) <= 5000
  if (callback === undefined) return true
  if (saved.timestamp > callback + 5000) return false
  const shortPhrase = phrase.split(' ', 3).length <= 2
  return (
    !shortPhrase || callback <= (saved.timing?.endMs ?? saved.timestamp) + 5000
  )
}

function align(
  live: TwilioTurn[],
  saved: TwilioTurn[],
  callbacks: Map<number, number>,
) {
  const streamWords = live.map(words),
    savedWords = saved.map(words)
  const turns: TwilioTurn[] = []
  const unmatched = new Set(saved)
  const anchors = new Map<number, number | null>()
  let next = 0
  let pending = 0
  for (let i = 0; i < live.length; i++) {
    let match = null
    for (let j = next; j < saved.length && !match; j++) {
      const span = matchingSpan(streamWords, savedWords, i, j)
      if (!span) continue
      if (
        !withinMatchWindow(
          live[i],
          saved[j],
          callbacks.get(live[i].sequenceId),
          span.phrase,
        )
      )
        continue
      turns.push(...mergeSpeech(saved.slice(next, j), live.slice(pending, i)))
      const streams = live.slice(i, span.i + 1)
      saved.slice(j, span.j + 1).forEach((turn, index) => {
        unmatched.delete(turn)
        turns.push(matchedTurn(turn, streams, span.j > j, index))
      })
      anchors.set(live[i].sequenceId, saved[j].timestamp)
      anchors.set(live[span.i].sequenceId, saved[span.j].timestamp)
      match = span
    }
    if (match) {
      i = match.i
      pending = i + 1
      next = match.j + 1
    }
  }
  turns.push(...mergeSpeech(saved.slice(next), live.slice(pending)))
  return { turns, unmatched, anchors }
}

function unavailableTracks(
  row: Evidence,
  started: Evidence | undefined,
  saved: Persisted,
) {
  const gaps: CaptureGap[] = []
  for (const speaker of ['agent', 'caller'] as const) {
    const track =
      speaker === row.inbound_speaker ? 'inbound_track' : 'outbound_track'
    if (
      (saved && !saved.speakers.includes(speaker)) ||
      (started?.track &&
        started.track !== 'both_tracks' &&
        started.track !== track)
    )
      gaps.push({ reason: 'track-unavailable', speaker })
  }
  return gaps
}

function missingEvents(rows: Evidence[], channels: ReturnType<typeof align>[]) {
  const anchors = new Map(channels.flatMap((channel) => [...channel.anchors]))
  const candidates = channels
    .flatMap((channel) => [...channel.unmatched])
    .filter((turn) => words(turn))
  if (rows[0].sequence_id > 1) return true
  for (let i = 1; i < rows.length; i++) {
    const before = rows[i - 1],
      after = rows[i]
    let missing = after.sequence_id - before.sequence_id - 1
    const from =
      anchors.get(before.sequence_id) ??
      before.speech_at?.getTime() ??
      before.occurred_at.getTime()
    const to =
      anchors.get(after.sequence_id) ??
      after.speech_at?.getTime() ??
      after.occurred_at.getTime()
    while (missing-- > 0) {
      const index = candidates.findIndex(
        (turn) =>
          turn.timestamp !== null &&
          turn.timestamp > from &&
          turn.timestamp < to,
      )
      if (index < 0) return true
      candidates.splice(index, 1)
    }
  }
  return false
}

function gapsFor(
  rows: Evidence[],
  saved: Persisted,
  channels: ReturnType<typeof align>[],
) {
  const started = rows.find((row) => row.kind === 'started')
  const gaps = unavailableTracks(rows[0], started, saved)
  if (
    !saved ||
    !started ||
    missingEvents(rows, channels) ||
    !rows.some((row) => row.kind === 'stopped')
  )
    gaps.push({ reason: 'transcription-failed' })
  if (rows.some((row) => row.kind === 'error'))
    gaps.push({ reason: 'realtime-error' })
  return gaps
}

export function reconcile(
  sessionId: string,
  rows: Evidence[],
  saved: Persisted,
) {
  const live = streamedTurns(sessionId, rows)
  const callbacks = new Map(
    rows.map((row) => [row.sequence_id, row.occurred_at?.getTime()]),
  )
  const channels = (['agent', 'caller'] as const).map((speaker) =>
    align(
      live.filter((turn) => turn.speaker === speaker),
      saved?.turns.filter((turn) => turn.speaker === speaker) ?? [],
      callbacks,
    ),
  )
  const { turns, orderingUncertain } = orderSpeech(
    channels.flatMap((c) => c.turns),
  )
  const gaps = gapsFor(rows, saved, channels)
  return { ...finalEvidence(turns, gaps), orderingUncertain }
}
