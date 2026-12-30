import twilio from 'twilio'
import { z } from 'zod'
import { serverConfig } from '@/lib/config'
import type { Speaker } from './config'
import { finalEvidence, type CaptureGap } from './integrity'
import { streamedTurns, type Evidence, type TwilioTurn } from './twilio'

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
  startTime: z.string().nullable(),
  transcript: z.string(),
})

function offset(value: string | null) {
  if (!value) return 0
  const seconds = value
    .replace(/s$/, '')
    .split(':')
    .reduce((total, part) => total * 60 + Number(part), 0)
  if (!Number.isFinite(seconds) || seconds < 0)
    throw new Error('Invalid sentence timing')
  return Math.round(seconds * 1000)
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
  const start = result.mediaStartTime?.getTime() ?? row.spoken_at.getTime()
  const sentences = z
    .array(sentence)
    .parse(await transcript.sentences.list({ pageSize: 1000 }))
  const turns = providerTurns(sentences, speakers, start, row.inbound_speaker)
  return { turns, speakers: [...speakers.values()] }
}

function providerTurns(
  sentences: z.infer<typeof sentence>[],
  speakers: Map<number, Speaker>,
  start: number,
  inbound: Speaker,
) {
  const last = new Map<Speaker, number>()
  return sentences
    .sort((a, b) => a.sentenceIndex - b.sentenceIndex)
    .map((item): TwilioTurn => {
      const speaker = speakers.get(item.mediaChannel)
      if (!speaker) throw new Error('Unbound transcript participant')
      const timestamp = Math.max(
        last.get(speaker) ?? 0,
        start + offset(item.startTime),
      )
      last.set(speaker, timestamp)
      return {
        id: item.sid,
        sequenceId: item.sentenceIndex,
        speaker,
        text: item.transcript,
        track: speaker === inbound ? 'inbound_track' : 'outbound_track',
        timestamp,
        isFinal: true,
      }
    })
}

type Persisted = Awaited<ReturnType<typeof persistedTranscript>>

function words(turn: TwilioTurn) {
  return turn.text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function matchingSpan(live: string[], saved: string[], i: number, j: number) {
  let left = live[i],
    right = saved[j]
  const start = j
  while (left !== right) {
    if (left.startsWith(right + ' ') && j + 1 < saved.length)
      right += ' ' + saved[++j]
    else if (right.startsWith(left + ' ') && i + 1 < live.length)
      left += ' ' + live[++i]
    else return null
  }
  return { i, j, count: j - start + 1 }
}

function align(live: TwilioTurn[], saved: TwilioTurn[]) {
  const streamWords = live.map(words),
    savedWords = saved.map(words)
  const extras: TwilioTurn[] = []
  let next = 0,
    recovered = saved.length
  for (let i = 0; i < live.length; i++) {
    let match = null
    for (let j = next; j < saved.length && !match; j++)
      match = matchingSpan(streamWords, savedWords, i, j)
    if (!match) extras.push(live[i])
    else {
      i = match.i
      next = match.j + 1
      recovered -= match.count
    }
  }
  return { turns: [...saved, ...extras], recovered }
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

function gapsFor(rows: Evidence[], saved: Persisted, recovered: number) {
  const started = rows.find((row) => row.kind === 'started')
  const gaps = unavailableTracks(rows[0], started, saved)
  const missing = rows[rows.length - 1].sequence_id - rows.length
  if (
    !saved ||
    !started ||
    missing > recovered ||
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
  const channels = (['agent', 'caller'] as const).map((speaker) =>
    align(
      live.filter((turn) => turn.speaker === speaker),
      saved?.turns.filter((turn) => turn.speaker === speaker) ?? [],
    ),
  )
  const turns = channels
    .flatMap((c) => c.turns)
    .sort(
      (a, b) =>
        a.timestamp - b.timestamp ||
        a.sequenceId - b.sequenceId ||
        a.id.localeCompare(b.id),
    )
  const gaps = gapsFor(
    rows,
    saved,
    channels[0].recovered + channels[1].recovered,
  )
  return finalEvidence(turns, gaps)
}
