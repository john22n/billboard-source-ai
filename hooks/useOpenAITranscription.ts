'use client'

import { useRef, useState, useCallback } from 'react'
import { Call } from '@twilio/voice-sdk'
import type { TranscriptItem } from '@/types/sales-call'
import { callTranscriptionOptions } from '@/lib/call-transcription'
import { cleanTranscript } from '@/lib/transcript-cleanup'

interface UseOpenAITranscriptionOptions {
  onStatusChange?: (status: string) => void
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

  const [transcripts, setTranscripts] = useState<TranscriptItem[]>([])
  const [rawPartials, setPartials] = useState<TranscriptItem[]>([])
  // Append deltas to the original text: later words may change a tentative match.
  const partials = rawPartials.flatMap((item) => {
    const text = cleanTranscript(item.text)
    return text.trim() ? [{ ...item, text }] : []
  })
  // History and extraction still use the latest partial as an activity signal.
  // The transcript view receives every pending utterance in speech-start order.
  const interim = partials.at(-1)
  const interimTranscript = interim?.text ?? ''
  const interimSpeaker = interim?.speaker ?? null

  const addTranscript = useCallback((item: TranscriptItem) => {
    const text = cleanTranscript(item.text)
    if (!text.trim()) return
    setTranscripts((prev) =>
      [...prev, { ...item, text }].sort((a, b) => a.timestamp - b.timestamp),
    )
  }, [])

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
      generation: number,
    ): Promise<TranscriptionSession | null> => {
      const startedAt = new Map<string, number>()
      const completed = new Set<string>()
      try {
        const pc = new RTCPeerConnection()
        const audioTrack = stream.getAudioTracks()[0]

        if (!audioTrack) {
          console.error(`No audio track for ${speaker}`)
          return null
        }

        pc.addTrack(audioTrack, stream)
        console.log(`Added ${speaker} audio track`)

        const dc = pc.createDataChannel('oai-events')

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
          if (generation !== transcriptionGeneration.current) return
          try {
            const message = JSON.parse(event.data)
            const id = `${generation}:${speaker}:${message.item_id}`
            if (completed.has(id)) return
            const timestamp = startedAt.get(id) ?? Date.now()

            if (message.type === 'input_audio_buffer.speech_started') {
              // The two sessions have separate audio clocks. Use the local
              // speech-start notification time, not completion arrival time.
              startedAt.set(id, timestamp)
            }

            if (
              message.type ===
              'conversation.item.input_audio_transcription.delta'
            ) {
              startedAt.set(id, timestamp)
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
              'conversation.item.input_audio_transcription.completed'
            ) {
              completed.add(id)
              startedAt.delete(id)
              setPartials((prev) => prev.filter((item) => item.id !== id))
              addTranscript({
                id,
                text: message.transcript,
                isFinal: true,
                timestamp,
                speaker,
              })
            }

            if (message.type === 'error') {
              console.error(`${speaker} error:`, message)
            }
          } catch (error) {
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
        console.error(`${speaker} session failed:`, error)
        return null
      }
    },
    [addTranscript],
  )

  const createTrackedTranscriptionSession = useCallback(
    async (
      stream: MediaStream,
      speaker: 'agent' | 'caller',
      generation: number,
    ): Promise<TranscriptionSession | null> => {
      if (generation !== transcriptionGeneration.current) return null
      reportStatus(`Fetching OpenAI token for ${speaker}...`)
      const token = await fetchTranscriptionToken(speaker)
      if (!token || generation !== transcriptionGeneration.current) return null

      const transcriptionSession = await createTranscriptionSession(
        stream,
        speaker,
        token.value,
        generation,
      )

      if (transcriptionSession && typeof token.logId === 'number') {
        costLogs.current.push({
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
      const generation = ++transcriptionGeneration.current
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
            createTrackedTranscriptionSession(stream, speaker, generation),
        )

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
        if (generation !== transcriptionGeneration.current) return
        console.error('Setup failed:', error)
        reportStatus('Error during setup')
      }
    },
    [createTrackedTranscriptionSession, reportStatus],
  )

  const stopTranscription = useCallback(async () => {
    transcriptionGeneration.current += 1
    setPartials([])
    const endedAt = Date.now()
    const logsToUpdate = costLogs.current
    costLogs.current = []

    // Close all sessions
    sessions.current.forEach((session) => {
      session.dc?.close()
      session.pc.close()
    })
    sessions.current = []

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
  }, [])

  const clearTranscripts = useCallback(() => {
    setTranscripts([])
    setPartials([])
  }, [])

  return {
    transcripts,
    partialTranscripts: partials.sort((a, b) => a.timestamp - b.timestamp),
    interimTranscript,
    interimSpeaker,
    startTranscription,
    stopTranscription,
    clearTranscripts,
    addTranscript,
  }
}
