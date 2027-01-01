import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { TranscriptItem } from '@/types/sales-call'
import type { AudioWindow } from './audio-windows'
import { bareBrand, speechRmsFloor, type Speaker } from './config'
import { cleanSpeech, partialText, sentences, type Reason } from './speech'
import type { SpeechTiming } from './twilio-evidence'

export type RawTurn = AudioWindow & {
  id: string
  speaker: Speaker
  rawText: string
  interrupted?: boolean
}
export type CaptureGap = {
  speaker?: Speaker
  reason:
    | 'track-unavailable'
    | 'channel-failed'
    | 'telemetry-unavailable'
    | 'realtime-error'
    | 'transcription-failed'
    | 'turn-interrupted'
    | 'all-quarantined'
}
type RawRecord = Omit<RawTurn, 'speaker' | 'timestamp'> & {
  speaker?: Speaker
  timestamp: number | null
}
type Quarantine = RawRecord & { reason: Reason; fragment: string }

function freezeItems<T extends object>(items: T[]) {
  items.forEach((item) => Object.freeze(item))
  Object.freeze(items)
  return items
}

const encoder = new TextEncoder()

function evidence<T extends Pick<Quarantine, 'id' | 'reason' | 'fragment'>>(
  records: RawRecord[],
  quarantined: T[],
  formatted: string,
  contentHash = bytesToHex(sha256(encoder.encode(JSON.stringify(records)))),
) {
  const captureGaps: CaptureGap[] = []
  if (!formatted && records.some((record) => record.rawText.trim()))
    captureGaps.push({ reason: 'all-quarantined' })
  return {
    sourceVersion: Object.freeze({
      records: freezeItems(records),
      contentHash,
    }),
    quarantined: freezeItems(quarantined),
    captureGaps: freezeItems(captureGaps),
  }
}

function silentStub(text: string, { peakRms, trailingSilenceMs }: RawRecord) {
  return (
    trailingSilenceMs === undefined &&
    peakRms !== undefined &&
    peakRms < speechRmsFloor &&
    (bareBrand.test(text) ||
      /^(?:thank you|thanks for watching|bye)[.!?,]*$/i.test(text))
  )
}

type Fragment = {
  text: string
  index: number
  record: RawRecord
  speaker?: Speaker
}

const nameRequest =
  /\b(?:repeat|say|spell|confirm|tell me|give me)\b.{0,60}\b(?:name|company|again)\b/i

function removeRepetitions(speech: Fragment[], quarantined: Quarantine[]) {
  let previousClause = ''
  return speech.filter(({ text, record }, position) => {
    if (!bareBrand.test(text)) {
      previousClause = text
      return true
    }
    const repeat = (offset: number) =>
      speech[position + offset]?.speaker === record.speaker &&
      bareBrand.test(speech[position + offset]?.text ?? '')
    if (
      record.peakRms === undefined &&
      previousClause &&
      !previousClause.endsWith('?') &&
      !nameRequest.test(previousClause) &&
      (repeat(-1) || repeat(1))
    ) {
      quarantined.push({ ...record, reason: 'repetition', fragment: text })
      return false
    }
    return true
  })
}

function prepare(record: RawRecord, verbatim = false) {
  const fragments: Fragment[] = []
  const rejected: Quarantine[] = []
  if (record.interrupted)
    rejected.push({
      ...record,
      reason: 'interrupted',
      fragment: record.rawText,
    })
  else
    for (const text of sentences(record.rawText, verbatim)) {
      if (silentStub(text, record))
        rejected.push({ ...record, reason: 'silence', fragment: text })
      else fragments.push({ text, index: 0, record, speaker: record.speaker })
    }
  return { fragments, rejected }
}

function filterTurns(
  records: ReturnType<typeof prepare>[],
  quarantined: Quarantine[],
) {
  const fragments = records.flatMap(({ fragments, rejected }, index) => {
    for (const item of rejected) quarantined.push(item)
    for (const fragment of fragments) fragment.index = index
    return fragments
  })
  const discard = ({ record, text }: Fragment, reason: Reason) =>
    quarantined.push({ ...record, reason, fragment: text })
  let speech = fragments
  let lecture: Fragment | undefined
  while (speech.length) {
    const previousLength = speech.length
    const cleaned = cleanSpeech(speech, discard)
    lecture ??= cleaned.lecture
    speech = removeRepetitions(cleaned.speech, quarantined)
    if (speech.length === previousLength) break
  }
  const kept = records.map((): string[] => [])
  for (const { text, index } of speech) kept[index].push(text)
  return {
    lines: kept.map((parts) => parts.join(' ')),
    lecture: lecture?.record,
  }
}

function formatSpeech(text: string, speaker?: Speaker) {
  if (!speaker) return text
  return `${speaker === 'agent' ? 'Sales Rep' : 'Caller'}: ${text}`
}

export type FinalFragment = {
  id: string
  speaker: Speaker
  text: string
  timestamp: number | null
  utteranceId?: string
  orderingUncertain?: boolean
  timing: SpeechTiming
}

function hasInterval(timing: SpeechTiming, earliestStart = 0) {
  return (
    !!timing?.clock &&
    timing.startMs !== null &&
    timing.startMs >= earliestStart &&
    timing.endMs !== null &&
    timing.startMs < timing.endMs
  )
}

function continuous(
  left: FinalFragment,
  right: FinalFragment,
  otherEnd: number,
) {
  if (!left.utteranceId || left.utteranceId !== right.utteranceId) return false
  if (
    left.speaker !== right.speaker ||
    left.orderingUncertain ||
    right.orderingUncertain
  )
    return false
  const a = left.timing
  const b = right.timing
  return (
    hasInterval(a, otherEnd) &&
    hasInterval(b) &&
    a.clock === b.clock &&
    a.endMs === b.startMs
  )
}

type ProjectedTurn = Pick<
  FinalFragment,
  'id' | 'speaker' | 'text' | 'timestamp'
>

function rawRecord<T extends ProjectedTurn>({ text, ...turn }: T) {
  return { ...turn, rawText: text }
}

export function projectedEvidence<T extends ProjectedTurn>(
  turns: T[],
  records: RawRecord[] = turns.map(rawRecord),
  quarantined: Quarantine[] = [],
) {
  const formatted = turns
    .map((turn) => formatSpeech(turn.text, turn.speaker))
    .join('\n')
  return {
    ...evidence(records, quarantined, formatted),
    turns: freezeItems(turns),
    formatted,
    extractionReady: formatted.length > 50,
  }
}

export function finalEvidence<T extends FinalFragment>(
  raw: T[],
  gaps: CaptureGap[],
) {
  const records = raw.map(rawRecord)
  const quarantined: Quarantine[] = []
  const { lines } = filterTurns(
    records.map((record) => prepare(record, true)),
    quarantined,
  )
  const turns: T[] = []
  const speakerEnds = {
    agent: new Map<string, number>(),
    caller: new Map<string, number>(),
  }
  function trackOverlap(turn: T) {
    const { clock, endMs } = turn.timing ?? {}
    if (!clock) return 0
    const ends = speakerEnds[turn.speaker]
    if (endMs !== null) ends.set(clock, Math.max(ends.get(clock) ?? 0, endMs))
    const other = turn.speaker === 'agent' ? 'caller' : 'agent'
    return speakerEnds[other].get(clock) ?? 0
  }
  raw.forEach((turn, index) => {
    const otherEnd = trackOverlap(turn)
    const text = lines[index]
    if (!text) return
    const previous = turns.at(-1)
    if (previous && lines[index - 1] && continuous(previous, turn, otherEnd)) {
      previous.text += ` ${text}`
      previous.timing = { ...previous.timing, endMs: turn.timing.endMs }
    } else turns.push({ ...turn, text })
  })
  const source = projectedEvidence(turns, records, quarantined)
  return {
    ...source,
    captureGaps: [...gaps, ...source.captureGaps],
  }
}

export function createProjection(ordered: RawTurn[] = []) {
  const records = ordered.map((turn) => Object.freeze(turn))
  const prepared = records.map((record) => prepare(record))
  const visible = new Map<RawTurn, TranscriptItem>()
  const prefixes = [sha256.create().update(encoder.encode('['))]
  let lecture: RawRecord | undefined

  function insertionPoint(timestamp: number) {
    return records.findLastIndex((item) => item.timestamp <= timestamp) + 1
  }

  function snapshot(offset: number) {
    prefixes.length = offset + 1
    for (let i = offset; i < records.length; i++) {
      const json = (i ? ',' : '') + JSON.stringify(records[i])
      prefixes.push(prefixes[i].clone().update(encoder.encode(json)))
    }
    const digest = prefixes[records.length]
      .clone()
      .update(encoder.encode(']'))
      .digest()
    const quarantined: Quarantine[] = []
    const filtered = filterTurns(prepared, quarantined)
    lecture = filtered.lecture
    const turns: TranscriptItem[] = []
    filtered.lines.forEach((text, index) => {
      if (!text) return
      const record = records[index]
      let turn = visible.get(record)
      if (turn?.text !== text) {
        const { id, timestamp, speaker } = record
        turn = { id, timestamp, speaker, text, isFinal: true }
        visible.set(record, turn)
      }
      turns.push(turn)
    })
    const formatted = turns
      .map((turn) => formatSpeech(turn.text, turn.speaker))
      .join('\n')
    return {
      turns: freezeItems(turns),
      formatted,
      extractionReady: formatted.length > 50,
      ...evidence([...records], quarantined, formatted, bytesToHex(digest)),
    }
  }

  return {
    initial: snapshot(0),
    append(turn: RawTurn) {
      const record = Object.freeze({ ...turn })
      const offset = insertionPoint(turn.timestamp)
      records.splice(offset, 0, record)
      prepared.splice(offset, 0, prepare(record))
      return snapshot(offset)
    },
    partialText(raw: string, speaker: Speaker, timestamp: number) {
      const end = insertionPoint(timestamp)
      const context =
        end === records.length
          ? lecture
          : filterTurns(prepared.slice(0, end), []).lecture
      return partialText(raw, context?.speaker === speaker)
    },
  }
}

function cleanLines(raw: string, quarantined: Quarantine[]) {
  const lines = raw.split(/\r?\n/).map((line, index): RawRecord => {
    const label = line.match(/^\s*(Sales Rep|Caller):\s*/i)
    const speaker = label
      ? label[1].toLowerCase() === 'caller'
        ? 'caller'
        : 'agent'
      : undefined
    return {
      id: String(index),
      timestamp: 0,
      speaker,
      rawText: line.slice(label?.[0].length ?? 0),
    }
  })
  return filterTurns(
    lines.map((record) => prepare(record)),
    quarantined,
  )
    .lines.map(
      (text, index) => text && formatSpeech(text, lines[index].speaker),
    )
    .filter(Boolean)
    .join('\n')
}

export function sanitizeCallTranscript(raw: string) {
  return cleanLines(raw, [])
}

export function recordedEvidence(rawText: string) {
  const quarantined: Quarantine[] = []
  const text = cleanLines(rawText, quarantined)
  const record = { id: 'recording', timestamp: 0, rawText }
  return {
    text,
    ...evidence(
      [record],
      quarantined.map(({ reason, fragment }) => ({
        id: record.id,
        reason,
        fragment,
      })),
      text,
    ),
  }
}
