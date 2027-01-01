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
}: { onStatusChange?: (status: string) => void } = {}) {
  const [controller] = useState(() => createLiveCallTranscription())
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
    if (snapshot.status) notifyStatus(snapshot.status)
  }, [snapshot.status])
  const startTranscription = useCallback(
    (call: Call) =>
      controller.start({
        get caller() {
          return call.getRemoteStream()
        },
        get agent() {
          return call.getLocalStream()
        },
      }),
    [controller],
  )
  return {
    ...snapshot,
    transcripts: snapshot.turns,
    partialTranscripts: snapshot.partials,
    interimTranscript: snapshot.interimText,
    startTranscription,
    stopTranscription: controller.stop,
    clearTranscripts: controller.clear,
  }
}
