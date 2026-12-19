'use client'

import { experimental_useObject as useObject } from '@ai-sdk/react'
import { billboardLeadSchema } from '@/lib/schemas'
import { useCallback, useRef, useState, useEffect } from 'react'
import type { z } from 'zod'
import { useFormStore } from '@/stores/formStore'

type ExtractedLead = z.infer<typeof billboardLeadSchema>

export function useBillboardFormExtraction() {
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null)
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

      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }

      if (phase === 'live' && newTranscript === lastSubmittedTranscript.current)
        return false

      stop()

      debounceTimerRef.current = setTimeout(() => {
        try {
          console.log(
            '🚀 Starting extraction, transcript length:',
            newTranscript.length,
          )
          setIsExtracting(true)
          lastSubmittedTranscript.current = newTranscript
          submit({ transcript: newTranscript })

          setRetryCount((prev) => prev + 1)
        } catch {
          reportExtractionFailure()
        }
      }, 500)
      return true
    },
    [submit, retryCount, isExtracting, stop, reportExtractionFailure],
  )

  const clearError = useCallback(() => {
    setExtractionError(null)
    setRetryCount(0)
  }, [])

  const cleanup = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
    }
    stop()
  }, [stop])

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
    extractFields,
    error: extractionError,
    overallConfidence: completedFormData?.confidence.overall ?? 0,
    clearError,
    reset,
    cleanup,
    canRetry: retryCount < MAX_EXTRACTION_RETRIES,
  }
}
