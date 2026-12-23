'use client'

import { experimental_useObject as useObject } from '@ai-sdk/react'
import { billboardLeadSchema } from '@/lib/schemas'
import {
  useCallback,
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
} from 'react'
import type { z } from 'zod'
import { useFormStore } from '@/stores/formStore'

type ExtractedLead = z.infer<typeof billboardLeadSchema>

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

export function useBillboardFormExtraction() {
  const lastSubmittedTranscript = useRef<string | null>(null)
  const [callSession, setCallSession] = useState(() => new AbortController())

  const [extractionError, setExtractionError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [isExtracting, setIsExtracting] = useState(false)

  const [completedFormData, setCompletedFormData] =
    useState<ExtractedLead | null>(null)

  const [extractionCount, setExtractionCount] = useState(0)

  const MAX_EXTRACTION_RETRIES = 3

  const updateFromAI = useFormStore((s) => s.updateFromAI)
  const resetStore = useFormStore((s) => s.reset)

  const reportExtractionFailure = useCallback(() => {
    if (callSession.signal.aborted) return
    lastSubmittedTranscript.current = null
    setIsExtracting(false)
    setExtractionError('Could not extract lead details. Please try again.')
  }, [callSession])

  const { object, submit, stop } = useObject({
    api: '/api/extract-billboard-fields',
    schema: billboardLeadSchema,
    onError: reportExtractionFailure,
    onFinish: ({ object: finalObject }) => {
      if (!finalObject) return reportExtractionFailure()
      if (callSession.signal.aborted) return
      setIsExtracting(false)
      setExtractionError(null)
      setRetryCount(0)
      setCompletedFormData(finalObject)
      setExtractionCount((count) => count + 1)
    },
  })

  const { schedule, cancelPending } = useExtractionTimer(submit)

  useEffect(() => {
    if (completedFormData) updateFromAI(completedFormData)
  }, [completedFormData, extractionCount, updateFromAI])

  const extractFields = useCallback(
    (newTranscript: string, phase: 'live' | 'final' = 'live') => {
      if (isExtracting) {
        console.log('⏳ Extraction already in progress, skipping...')
        return false
      }

      if (!newTranscript || newTranscript.trim().length < 10) {
        console.log('⚠️ Transcript too short, skipping extraction')
        return false
      }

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

      schedule(
        newTranscript,
        () => {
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

  const clearError = useCallback(() => {
    setExtractionError(null)
    setRetryCount(0)
  }, [])

  const cleanup = useCallback(() => {
    cancelPending()
    stop()
  }, [stop, cancelPending])

  const reset = useCallback(() => {
    callSession.abort()
    lastSubmittedTranscript.current = null
    setCallSession(new AbortController())
    cleanup()
    setExtractionError(null)
    setRetryCount(0)
    setIsExtracting(false)
    setCompletedFormData(null)
    setExtractionCount(0)

    resetStore()
  }, [callSession, cleanup, resetStore])

  return {
    formData: completedFormData,
    streamingFormData: isExtracting ? object : completedFormData,
    extractionCount,
    isExtracting,
    cancelPending,
    extractFields,
    error: extractionError,
    overallConfidence: completedFormData?.confidence.overall ?? 0,
    clearError,
    reset,
    cleanup,
    canRetry: retryCount < MAX_EXTRACTION_RETRIES,
  }
}
