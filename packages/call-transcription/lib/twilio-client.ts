import type { TranscriptItem } from '@/types/sales-call'
import type { createLiveCallTranscription } from './browser'
import {
  createProjection,
  projectedEvidence,
  type CaptureGap,
} from './integrity'

export type Snapshot = ReturnType<
  ReturnType<typeof createLiveCallTranscription>['getSnapshot']
> & {
  sessionId?: string
  completedVersion?: number | null
  orderingUncertain?: boolean
  revoked?: boolean
}

const labels = {
  active: 'Live transcript',
  stopped: 'Finalizing transcript',
  finalizing: 'Finalizing transcript',
  complete: 'Transcript complete',
  incomplete: 'Transcript incomplete',
  error: 'Transcript unavailable',
  'start-failed': 'Transcript unavailable',
}

type Revision = {
  sessionId: string
  revision: number
  status: keyof typeof labels
  completedVersion?: number | null
  orderingUncertain?: boolean
  captureGaps?: CaptureGap[]
  turns: Required<TranscriptItem>[]
}

function transcriptStatus(data: Revision, gaps: CaptureGap[]) {
  const status =
    gaps.length && data.status === 'complete'
      ? labels.incomplete
      : labels[data.status]
  return data.orderingUncertain
    ? `${status} · Speaker order is approximate`
    : status
}

function project(data: Revision): Snapshot {
  const finals = data.turns.filter((turn) => turn.isFinal)
  const evidence =
    data.completedVersion != null
      ? projectedEvidence(finals)
      : createProjection(
          finals.map(({ id, timestamp, speaker, text }) => ({
            id,
            timestamp,
            speaker,
            rawText: text,
          })),
        ).initial
  const partials = data.turns.filter((turn) => !turn.isFinal)
  const interim = partials.at(-1)
  const captureGaps = [...evidence.captureGaps, ...(data.captureGaps ?? [])]
  return Object.freeze({
    ...evidence,
    sessionId: data.sessionId,
    completedVersion: data.completedVersion ?? null,
    orderingUncertain: data.orderingUncertain,
    partials,
    interimText: interim?.text ?? '',
    interimSpeaker: interim?.speaker ?? null,
    isDraining: ['stopped', 'finalizing'].includes(data.status),
    status: transcriptStatus(data, captureGaps),
    captureGaps,
  })
}

async function readRevision(query: URLSearchParams, signal: AbortSignal) {
  const response = await fetch(`/api/call-transcription?${query}`, {
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  })
  if (
    [401, 403].includes(response.status) ||
    (response.status === 404 && query.has('after'))
  )
    return 'revoked'
  if (!response.ok) throw new Error('Snapshot unavailable')
  if (response.status === 204) return 'unchanged'
  const data: Revision = await response.json()
  if (
    data.sessionId !== query.get('sessionId') ||
    !Number.isSafeInteger(data.revision)
  )
    throw new Error('Invalid revision')
  return data
}

export function followTwilio(
  sessionId: string,
  publish: (snapshot: Snapshot) => void,
  signal: AbortSignal,
  empty: Snapshot,
) {
  const query = new URLSearchParams({ sessionId })
  let latest: Snapshot = { ...empty, sessionId }
  let timer: ReturnType<typeof setTimeout>
  let retry = 0
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })

  function reconnect() {
    if (!retry)
      publish({ ...latest, status: 'Transcript unavailable · Reconnecting…' })
    retry = Math.min(8000, retry * 2 || 1000)
  }

  async function poll() {
    try {
      const data = await readRevision(query, signal)
      if (data === 'revoked') {
        publish({ ...empty, revoked: true })
        return
      }
      if (data !== 'unchanged') {
        latest = project(data)
        query.set('after', String(data.revision))
        publish(latest)
      } else if (retry) publish(latest)
      retry = 0
    } catch {
      if (signal.aborted) return
      reconnect()
    }
    if (!signal.aborted)
      timer = setTimeout(
        poll,
        retry || (latest.completedVersion == null ? 1000 : 5000),
      )
  }
  void poll()
}
