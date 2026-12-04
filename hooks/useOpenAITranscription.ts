'use client'

import { useRef, useState, useCallback } from 'react'
import { Call } from '@twilio/voice-sdk'
import type { TranscriptItem } from '@/types/sales-call'
import { callTranscriptionOptions } from '@/lib/call-transcription'

interface UseOpenAITranscriptionOptions {
  onStatusChange?: (status: string) => void
  assessmentsEnabled?: boolean
}

interface TranscriptionSession {
  pc: RTCPeerConnection
  dc: RTCDataChannel | null
  speaker: 'agent' | 'caller'
}

interface CostLog {
  logId: number
  model: string
  startedAt: number
}

interface TranscriptionToken {
  value: string
  logId?: number
  model?: string
}

interface AudioSource {
  stream: MediaStream | null | undefined
  speaker: 'agent' | 'caller'
}

interface CallCapture {
  callSid: string
  assessmentsEnabled: boolean
  turns: Map<string, TranscriptItem>
  pending: Set<string>
  starts: Map<string, number>
  speaking: Map<string, string>
  incomplete: boolean
  stopping: boolean
  closed: boolean
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

function recordCaptureEvent(
  capture: CallCapture,
  speaker: 'agent' | 'caller',
  message: { type: string; item_id: string; transcript: string },
) {
  const id = `${speaker}:${message.item_id}`
  if (message.type === 'input_audio_buffer.speech_started') {
    capture.starts.set(id, Date.now())
    capture.speaking.set(speaker, id)
    capture.pending.add(id)
  }
  if (message.type === 'input_audio_buffer.speech_stopped')
    capture.speaking.delete(speaker)
  if (message.type === 'input_audio_buffer.committed') capture.pending.add(id)
  if (
    message.type === 'conversation.item.input_audio_transcription.completed'
  ) {
    capture.pending.delete(id)
    if (capture.speaking.get(speaker) === id) capture.speaking.delete(speaker)
    capture.turns.set(id, {
      id,
      speaker,
      text: message.transcript,
      isFinal: true,
      timestamp: capture.starts.get(id) ?? Date.now(),
    })
  }
  if (
    ['error', 'conversation.item.input_audio_transcription.failed'].includes(
      message.type,
    )
  )
    capture.incomplete = true
}

async function drainCapture(
  capture: CallCapture,
  endingSessions: TranscriptionSession[],
  endedAt: number,
) {
  for (const session of endingSessions) {
    // Stop sending live microphone audio while receiving outstanding text.
    for (const sender of session.pc.getSenders()) {
      void sender.replaceTrack(null).catch(() => {
        capture.incomplete = true
      })
    }
    if (
      capture.speaking.has(session.speaker) &&
      session.dc?.readyState === 'open'
    ) {
      try {
        session.dc.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
      } catch {
        capture.incomplete = true
      }
    }
  }
  // Allow VAD and in-flight final events after hangup. Timeouts mean incomplete,
  // never poor rep performance.
  await delay(1200)
  const deadline = endedAt + 5000
  while (capture.pending.size && Date.now() < deadline) await delay(100)
  capture.closed = true
  endingSessions.forEach((session) => {
    session.dc?.close()
    session.pc.close()
  })
}

async function saveCapture(capture: CallCapture) {
  const body = JSON.stringify({
    callSid: capture.callSid,
    transcript: {
      turns: [...capture.turns.values()]
        .sort((a, b) => a.timestamp - b.timestamp)
        .map(({ id, speaker, text }) => ({ id, speaker, text })),
      incomplete: capture.incomplete || capture.pending.size > 0,
    },
  })
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch('/api/call-assessments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(15_000),
      })
      if (response.ok) return
      if (response.status < 500 && response.status !== 429) break
    } catch {
      /* Retry transport errors with the same immutable call payload. */
    }
    await delay(1000 * (attempt + 1))
  }
  throw new Error('Call assessment could not be saved')
}

async function fetchTranscriptionToken(
  speaker: 'agent' | 'caller',
): Promise<TranscriptionToken | null> {
  const response = await fetch('/api/token')
  const data = (await response.json()) as Partial<TranscriptionToken>
  if (!response.ok || !data.value) {
    console.error(`${speaker} token fetch failed:`, data)
    return null
  }
  return data as TranscriptionToken
}

function getTokenModel(model: unknown) {
  return typeof model === 'string' ? model : callTranscriptionOptions.model
}

function describeStream(stream: MediaStream | null | undefined) {
  return stream ? 'available' : 'not available'
}

function getTranscriptionStatus(sessionCount: number) {
  return sessionCount > 0
    ? 'Transcribing call...'
    : 'Could not start transcription'
}

async function createAvailableSessions(
  sources: AudioSource[],
  createSession: (
    stream: MediaStream,
    speaker: 'agent' | 'caller',
  ) => Promise<TranscriptionSession | null>,
) {
  const newSessions: TranscriptionSession[] = []
  for (const { stream, speaker } of sources) {
    if (!stream) continue
    const session = await createSession(stream, speaker)
    if (session) newSessions.push(session)
  }
  return newSessions
}

export function useOpenAITranscription(
  options: UseOpenAITranscriptionOptions = {},
) {
  const sessions = useRef<TranscriptionSession[]>([])
  const costLogs = useRef<CostLog[]>([])
  const transcriptionGeneration = useRef(0)
  const activeCapture = useRef<CallCapture | null>(null)
  const [pendingAssessments, setPendingAssessments] = useState(0)

  const [transcripts, setTranscripts] = useState<TranscriptItem[]>([])
  const [partials, setPartials] = useState<TranscriptItem[]>([])
  // History and extraction still use the latest partial as an activity signal.
  // The transcript view receives every pending utterance in speech-start order.
  const { text: interimTranscript, speaker: interimSpeaker } = partials.at(
    -1,
  ) ?? { text: '', speaker: null }

  const reportStatus = useCallback(
    (status: string) => {
      options.onStatusChange?.(status)
    },
    [options],
  )

  const createTranscriptionSession = useCallback(
    async (
      stream: MediaStream,
      speaker: 'agent' | 'caller',
      ephemeralKey: string,
      capture: CallCapture,
    ): Promise<TranscriptionSession | null> => {
      const pc = new RTCPeerConnection()
      try {
        const audioTrack = stream.getAudioTracks()[0]

        if (!audioTrack) {
          console.error(`No audio track for ${speaker}`)
          pc.close()
          return null
        }

        pc.addTrack(audioTrack, stream)
        console.log(`Added ${speaker} audio track`)

        const dc = pc.createDataChannel('oai-events')
        dc.onerror = () => {
          capture.incomplete = true
        }
        dc.onclose = () => {
          if (!capture.closed) capture.incomplete = true
        }
        pc.onconnectionstatechange = () => {
          if (
            !capture.closed &&
            ['failed', 'disconnected'].includes(pc.connectionState)
          )
            capture.incomplete = true
        }

        dc.onopen = () => {
          console.log(`${speaker} data channel opened`)

          const sessionConfig = {
            type: 'session.update',
            session: {
              type: 'transcription',
              audio: {
                input: {
                  format: { type: 'audio/pcm', rate: 24000 },
                  transcription: callTranscriptionOptions,
                  turn_detection: {
                    type: 'server_vad',
                    threshold: 0.5,
                    prefix_padding_ms: 500,
                    silence_duration_ms: 1000,
                  },
                },
              },
            },
          }

          dc.send(JSON.stringify(sessionConfig))
        }

        dc.onmessage = (event) => {
          // Keep accepting final turns during hangup drain, but never let an
          // older call update the current call's display.
          if (capture.closed) return
          try {
            const message = JSON.parse(event.data)
            const id = `${speaker}:${message.item_id}`
            if (capture.turns.has(id)) return
            recordCaptureEvent(capture, speaker, message)
            const isCurrent = activeCapture.current === capture
            const timestamp = capture.starts.get(id) ?? Date.now()

            if (
              message.type ===
                'conversation.item.input_audio_transcription.delta' &&
              isCurrent
            ) {
              capture.starts.set(id, timestamp)
              setPartials((prev) => [
                ...prev.filter((item) => item.id !== id),
                {
                  id,
                  text:
                    (prev.find((item) => item.id === id)?.text ?? '') +
                    message.delta,
                  isFinal: false,
                  timestamp,
                  speaker,
                },
              ])
            }

            if (
              message.type ===
                'conversation.item.input_audio_transcription.completed' &&
              isCurrent
            ) {
              const finalized = capture.turns.get(
                `${speaker}:${message.item_id}`,
              )!
              setTranscripts((previous) =>
                [
                  ...previous.filter((turn) => turn.id !== finalized.id),
                  finalized,
                ].sort((a, b) => a.timestamp - b.timestamp),
              )
              setPartials((prev) => prev.filter((item) => item.id !== id))
            }
          } catch (error) {
            capture.incomplete = true
            console.error('Parse error:', error)
          }
        }

        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)

        const sdpResponse = await fetch(
          'https://api.openai.com/v1/realtime/calls',
          {
            method: 'POST',
            body: offer.sdp,
            headers: {
              Authorization: `Bearer ${ephemeralKey}`,
              'Content-Type': 'application/sdp',
            },
          },
        )

        if (!sdpResponse.ok) {
          console.error(`${speaker} API error:`, await sdpResponse.text())
          pc.close()
          return null
        }

        const answer = {
          type: 'answer' as RTCSdpType,
          sdp: await sdpResponse.text(),
        }

        await pc.setRemoteDescription(answer)
        console.log(`${speaker} session connected`)

        return { pc, dc, speaker }
      } catch (error) {
        pc.close()
        console.error(`${speaker} session failed:`, error)
        return null
      }
    },
    [],
  )

  const createTrackedTranscriptionSession = useCallback(
    async (
      stream: MediaStream,
      speaker: 'agent' | 'caller',
      capture: CallCapture,
    ): Promise<TranscriptionSession | null> => {
      if (capture.stopping) return null
      const logs = costLogs.current
      reportStatus(`Fetching OpenAI token for ${speaker}...`)
      const token = await fetchTranscriptionToken(speaker).catch(() => null)
      if (!token || capture.stopping) return null

      const transcriptionSession = await createTranscriptionSession(
        stream,
        speaker,
        token.value,
        capture,
      )

      if (transcriptionSession && typeof token.logId === 'number') {
        logs.push({
          logId: token.logId,
          model: getTokenModel(token.model),
          startedAt: Date.now(),
        })
      }

      return transcriptionSession
    },
    [createTranscriptionSession, reportStatus],
  )

  const startTranscription = useCallback(
    async (call: Call) => {
      if (
        activeCapture.current?.callSid === call.parameters.CallSid &&
        !activeCapture.current.closed
      )
        return
      const generation = ++transcriptionGeneration.current
      const capture: CallCapture = {
        callSid: call.parameters.CallSid,
        assessmentsEnabled: options.assessmentsEnabled === true,
        turns: new Map(),
        pending: new Set(),
        starts: new Map(),
        speaking: new Map(),
        incomplete: false,
        stopping: false,
        closed: false,
      }
      activeCapture.current = capture
      if (capture.assessmentsEnabled)
        setPendingAssessments((count) => count + 1)
      setTranscripts([])
      setPartials([])
      try {
        reportStatus('Connecting transcription...')
        costLogs.current = []

        const remoteStream = call.getRemoteStream()
        const localStream = call.getLocalStream()

        console.log('Remote stream (caller):', describeStream(remoteStream))
        console.log('Local stream (agent):', describeStream(localStream))

        const newSessions = await createAvailableSessions(
          [
            { stream: remoteStream, speaker: 'caller' },
            { stream: localStream, speaker: 'agent' },
          ],
          (stream, speaker) =>
            createTrackedTranscriptionSession(stream, speaker, capture),
        )
        if (newSessions.length !== 2) capture.incomplete = true

        // A short-lived Twilio leg can disconnect while token/session setup is
        // in flight. Discard those late sessions instead of reviving a stopped
        // transcription after the call has already ended.
        if (generation !== transcriptionGeneration.current) {
          newSessions.forEach((session) => {
            session.dc?.close()
            session.pc.close()
          })
          return
        }

        sessions.current = newSessions
        reportStatus(getTranscriptionStatus(newSessions.length))
      } catch (error) {
        capture.incomplete = true
        if (generation !== transcriptionGeneration.current) return
        console.error('Setup failed:', error)
        reportStatus('Error during setup')
      }
    },
    [
      createTrackedTranscriptionSession,
      reportStatus,
      options.assessmentsEnabled,
    ],
  )

  const stopTranscription = useCallback(async () => {
    const capture = activeCapture.current
    if (!capture || capture.stopping) return
    capture.stopping = true
    transcriptionGeneration.current += 1
    setPartials([])
    const endedAt = Date.now()
    const logsToUpdate = costLogs.current
    costLogs.current = []

    const endingSessions = sessions.current
    sessions.current = []
    if (endingSessions.length !== 2) capture.incomplete = true
    await drainCapture(capture, endingSessions, endedAt)
    const saving = (
      capture.assessmentsEnabled ? saveCapture(capture) : Promise.resolve()
    )
      .catch(() => {
        console.error('Call assessment upload failed')
        reportStatus('Call assessment could not be saved. Contact support.')
      })
      .finally(() => {
        if (capture.assessmentsEnabled)
          setPendingAssessments((count) => count - 1)
      })

    if (logsToUpdate.length > 0) {
      try {
        await Promise.all(
          logsToUpdate.map(async (costLog) => {
            const durationSeconds = Math.max(
              0,
              (endedAt - costLog.startedAt) / 1000,
            )
            console.log(
              `Ended log ${costLog.logId} - Duration: ${durationSeconds.toFixed(2)}s`,
            )

            const costResponse = await fetch('/api/openai/update-cost', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              keepalive: true,
              body: JSON.stringify({
                logId: costLog.logId,
                durationSeconds,
                model: costLog.model,
              }),
            })

            if (costResponse.ok) {
              const costData = await costResponse.json()
              console.log(`Cost for log ${costLog.logId}: $${costData.cost}`)
            }
          }),
        )
      } catch (error) {
        console.error('Cost error:', error)
      }
    }

    await saving
    if (activeCapture.current === capture) {
      setPartials([])
    }
  }, [reportStatus])

  const clearTranscripts = useCallback(() => {
    setTranscripts([])
    setPartials([])
  }, [])

  const addTranscript = useCallback((transcript: TranscriptItem) => {
    setTranscripts((prev) => [...prev, transcript])
  }, [])

  return {
    isSavingAssessment: pendingAssessments > 0,
    transcripts,
    partialTranscripts: [...partials].sort((a, b) => a.timestamp - b.timestamp),
    interimTranscript,
    interimSpeaker,
    startTranscription,
    stopTranscription,
    clearTranscripts,
    addTranscript,
  }
}
