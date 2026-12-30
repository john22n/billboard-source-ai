'use client'

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useState,
  useSyncExternalStore,
} from 'react'
import type { Call } from '@twilio/voice-sdk'
import { createLiveCallTranscription } from '@/packages/call-transcription/live'

export function useOpenAITranscription({
  onStatusChange,
  sessionIssuedAt,
}: {
  onStatusChange?: (status: string) => void
  sessionIssuedAt?: number
} = {}) {
  const [controller] = useState(() => createLiveCallTranscription())
  const key = `call-transcription:${sessionIssuedAt}`
  const savedSession = useCallback(() => {
    try {
      return sessionStorage.getItem(key)
    } catch {
      return null
    }
  }, [key])
  const clearTranscripts = useCallback(() => {
    controller.clear()
    try {
      sessionStorage.removeItem(key)
    } catch {
      return
    }
  }, [controller, key])
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  )
  useEffect(() => controller.cancel, [controller])
  const notifyStatus = useEffectEvent((status: string) =>
    onStatusChange?.(status),
  )
  useEffect(() => {
    if (snapshot.status && !snapshot.sessionId) notifyStatus(snapshot.status)
  }, [snapshot.status, snapshot.sessionId])
  const followSession = useCallback(
    (sessionId: string) => {
      const started = controller.start({ provider: 'twilio', sessionId })
      try {
        sessionStorage.setItem(key, sessionId)
      } catch {
        return started
      }
      return started
    },
    [controller, key],
  )
  const startTranscription = useCallback(
    (call: Call) => {
      const sessionId = call.customParameters?.get('transcriptionSession')
      if (sessionId) return followSession(sessionId)
      return controller.start({
        sessionId: call.parameters?.CallSid,
        caller: call.getRemoteStream(),
        agent: call.getLocalStream(),
      })
    },
    [controller, followSession],
  )
  const stopTranscription = useCallback(() => {
    if (!controller.getSnapshot().sessionId) controller.stop()
  }, [controller])
  return {
    ...snapshot,
    transcripts: snapshot.turns,
    partialTranscripts: snapshot.partials,
    interimTranscript: snapshot.interimText,
    savedSession,
    followSession,
    startTranscription,
    stopTranscription,
    clearTranscripts,
  }
}
