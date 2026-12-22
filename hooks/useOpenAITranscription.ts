'use client'

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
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
  useEffect(() => {
    if (snapshot.status) onStatusChange?.(snapshot.status)
  }, [snapshot.status, onStatusChange])
  const startTranscription = useCallback(
    (call: Call) =>
      controller.start({
        caller: call.getRemoteStream(),
        agent: call.getLocalStream(),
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
