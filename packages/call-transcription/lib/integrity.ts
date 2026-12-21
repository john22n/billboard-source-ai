import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { TranscriptItem } from '@/types/sales-call'
import { cleanSpeech, type Reason } from './speech'

export { partialText } from './speech'

type Speaker = 'caller' | 'agent'
export type RawTurn = {
  id: string
  timestamp: number
  speaker: Speaker
  rawText: string
  peakRms?: number
}
export type CaptureGap = { speaker?: Speaker; reason: string }
type RawRecord = Omit<RawTurn, 'speaker'> & { speaker?: Speaker }
type Quarantine = RawRecord & { reason: Reason; fragment: string }

function freezeItems<T extends object>(items: T[]) {
  items.forEach((item) => Object.freeze(item))
  Object.freeze(items)
  return items
}

function evidence(
  records: readonly RawRecord[],
  quarantined: Quarantine[],
  formatted: string,
) {
  const contentHash = bytesToHex(
    sha256(new TextEncoder().encode(JSON.stringify(records))),
  )
  const captureGaps: CaptureGap[] = []
  if (!formatted && records.some((record) => record.rawText.trim()))
    captureGaps.push({ reason: 'all-quarantined' })
  return {
    sourceVersion: Object.freeze({
      records: freezeItems(records.map((record) => ({ ...record }))),
      contentHash,
    }),
    quarantined: freezeItems(quarantined),
    captureGaps: freezeItems(captureGaps),
  }
}

const bareBrand = /^billboard source[.!?,]*$/i

function silentStub(text: string, peakRms?: number) {
  return (
    peakRms !== undefined &&
    peakRms < 0.005 &&
    /^(?:billboard source|thank you|thanks for watching|bye)[.!?,]*$/i.test(
      text,
    )
  )
}

function filterTurns(records: readonly RawRecord[], quarantined: Quarantine[]) {
  const speech = records.map((record) =>
    cleanSpeech(record.rawText, (reason, fragment) =>
      quarantined.push({ ...record, reason, fragment }),
    ),
  )
  let previousClause = ''
  const active = speech.flatMap((text, index) => (text ? [index] : []))
  const kept = [...speech]
  active.forEach((index, position) => {
    const text = speech[index]
    const record = records[index]
    const repeat = (offset: number) =>
      records[active[position + offset]]?.speaker === record.speaker &&
      bareBrand.test(speech[active[position + offset]])
    if (silentStub(text, record.peakRms)) {
      quarantined.push({ ...record, reason: 'silence', fragment: text })
      kept[index] = ''
      return
    }
    if (
      bareBrand.test(text) &&
      record.peakRms === undefined &&
      previousClause &&
      !previousClause.endsWith('?') &&
      (repeat(-1) || repeat(1))
    ) {
      quarantined.push({ ...record, reason: 'repetition', fragment: text })
      kept[index] = ''
    }
    if (!bareBrand.test(text)) previousClause = text
  })
  return kept
}

export function project(records: readonly RawTurn[]) {
  const ordered = [...records].sort((a, b) => a.timestamp - b.timestamp)
  const quarantined: Quarantine[] = []
  const turns: TranscriptItem[] = []
  const speech = filterTurns(ordered, quarantined)
  ordered.forEach(({ id, timestamp, speaker }, index) => {
    const text = speech[index]
    if (text) turns.push({ id, timestamp, speaker, text, isFinal: true })
  })
  const formatted = turns
    .map(
      (turn) =>
        `${turn.speaker === 'agent' ? 'Sales Rep' : 'Caller'}: ${turn.text}`,
    )
    .join('\n')
  return {
    turns: freezeItems(turns),
    formatted,
    extractionReady: formatted.length > 50,
    ...evidence(ordered, quarantined, formatted),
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
  return filterTurns(lines, quarantined)
    .flatMap((text, index) => {
      const { speaker } = lines[index]
      if (!text) return []
      if (!speaker) return [text]
      return [`${speaker === 'agent' ? 'Sales Rep' : 'Caller'}: ${text}`]
    })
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
      quarantined.map((item) => ({ ...item, ...record })),
      text,
    ),
  }
}
