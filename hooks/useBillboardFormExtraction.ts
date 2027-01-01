'use client'

import { experimental_useObject as useObject } from '@ai-sdk/react'
import { billboardLeadSchema } from '@/lib/schemas'
import { useCallback, useRef, useState, useLayoutEffect } from 'react'
import type { z } from 'zod'
import { useFormStore } from '@/stores/formStore'

type ExtractedLead = z.infer<typeof billboardLeadSchema>
type Phase = 'live' | 'final' | 'retry'
type ExtractionPhase = Phase | 'scheduled' | 'final-failed'

function afterFailure(phase: ExtractionPhase): ExtractionPhase {
  return phase === 'final' ? 'final-failed' : phase
}

function finalExtractionStatus(phase: ExtractionPhase, extracting: boolean) {
  if (phase === 'live' || phase === 'scheduled' || extracting) return 'pending'
  if (phase === 'final-failed') return 'retry'
  return 'settled'
}

function useExtractionTimer(submit: (input: { transcript: string }) => void) {
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null)
  const latestSubmit = useRef(submit)
  useLayoutEffect(() => {
    latestSubmit.current = submit
  }, [submit])
  const cancelPending = useCallback(() => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
  }, [])
  const schedule = useCallback(
    (transcript: string, onStart: () => void, onError: () => void) => {
      debounceTimerRef.current = setTimeout(() => {
        onStart()
        try {
          latestSubmit.current({ transcript })
        } catch {
          onError()
        }
      }, 500)
    },
    [],
  )
  return { schedule, cancelPending }
}

function useExtractionStream(
  signal: AbortSignal,
  onError: () => void,
  onComplete: (lead: ExtractedLead) => void,
) {
  return useObject({
    api: '/api/extract-billboard-fields',
    schema: billboardLeadSchema,
    onError,
    onFinish: ({ object }) => {
      if (signal.aborted) return
      if (!object) return onError()
      onComplete(object)
    },
  })
}

export function useBillboardFormExtraction() {
  const lastSubmittedTranscript = useRef<string | null>(null)
  const [callSession, setCallSession] = useState(() => new AbortController())

  const [extractionError, setExtractionError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [isExtracting, setIsExtracting] = useState(false)
  const [phase, setPhase] = useState<ExtractionPhase>('live')

  const [completedFormData, setCompletedFormData] =
    useState<ExtractedLead | null>(null)

  const [extractionCount, setExtractionCount] = useState(0)

  const updateFromAI = useFormStore((s) => s.updateFromAI)

  const reportExtractionFailure = useCallback(() => {
    if (callSession.signal.aborted) return
    lastSubmittedTranscript.current = null
    setPhase(afterFailure)
    setIsExtracting(false)
    setExtractionError('Could not extract lead details. Please try again.')
  }, [callSession])

  const { object, submit, stop } = useExtractionStream(
    callSession.signal,
    reportExtractionFailure,
    (finalObject) => {
      updateFromAI(finalObject)
      setIsExtracting(false)
      setExtractionError(null)
      setRetryCount(0)
      setCompletedFormData(finalObject)
      setExtractionCount((count) => count + 1)
    },
  )

  const clearError = useCallback(() => {
    setExtractionError(null)
    setRetryCount(0)
  }, [])

  const { schedule, cancelPending } = useExtractionTimer(submit)
  const resetStore = useFormStore((s) => s.reset)
  const MAX_EXTRACTION_RETRIES = 3

  const extractFields = useCallback(
    (newTranscript: string, phase: Phase = 'live') => {
      if (isExtracting || newTranscript.trim().length < 10) return false

      if (phase === 'live' && retryCount >= MAX_EXTRACTION_RETRIES) {
        console.error('🚫 Max retries reached, stopping extraction')
        setExtractionError(
          'Maximum retry attempts reached. Please refresh the page.',
        )
        return false
      }

      cancelPending()

      if (phase === 'live' && newTranscript === lastSubmittedTranscript.current)
        return false

      stop()
      setPhase('scheduled')
      schedule(
        newTranscript,
        () => {
          setPhase(phase)
          setIsExtracting(true)
          lastSubmittedTranscript.current = newTranscript
          setRetryCount((prev) => prev + 1)
        },
        reportExtractionFailure,
      )
      return true
    },
    [
      retryCount,
      isExtracting,
      stop,
      reportExtractionFailure,
      cancelPending,
      schedule,
    ],
  )

  const cleanup = useCallback(() => {
    cancelPending()
    stop()
  }, [stop, cancelPending])

  const reset = useCallback(() => {
    callSession.abort()
    lastSubmittedTranscript.current = null
    setCallSession(new AbortController())
    clearError()
    setIsExtracting(false)
    setCompletedFormData(null)
    setExtractionCount(0)
    cleanup()
    setPhase('live')
    resetStore()
  }, [callSession, clearError, cleanup, resetStore])

  return {
    formData: completedFormData,
    streamingFormData: isExtracting ? object : completedFormData,
    extractionCount,
    isExtracting,
    error: extractionError,
    overallConfidence: completedFormData?.confidence.overall ?? 0,
    clearError,
    finalStatus: finalExtractionStatus(phase, isExtracting),
    cancelPending,
    extractFields,
    reset,
    cleanup,
    canRetry: retryCount < MAX_EXTRACTION_RETRIES,
  }
}
