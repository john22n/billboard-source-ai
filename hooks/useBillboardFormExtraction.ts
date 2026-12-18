'use client'

import { experimental_useObject as useObject } from '@ai-sdk/react'
import { billboardLeadSchema } from '@/lib/schemas'
import { useCallback, useRef, useState, useEffect } from 'react'
import type { CallIntakeLead } from '@/types/lead-intake'
import { useFormStore } from '@/stores/formStore'

export type BillboardFormData = CallIntakeLead

export function useBillboardFormExtraction() {
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null)
  const [callSession, setCallSession] = useState(() => new AbortController())

  const [extractionError, setExtractionError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [isExtracting, setIsExtracting] = useState(false)

  const [completedFormData, setCompletedFormData] =
    useState<Partial<BillboardFormData> | null>(null)

  const [extractionCount, setExtractionCount] = useState(0)

  const MAX_EXTRACTION_RETRIES = 3

  const updateFromAI = useFormStore((s) => s.updateFromAI)
  const resetStore = useFormStore((s) => s.reset)

  const { object, submit, stop } = useObject({
    api: '/api/extract-billboard-fields',
    schema: billboardLeadSchema,
    onError: (err) => {
      if (callSession.signal.aborted) return
      setIsExtracting(false)
      setExtractionError(err.message || 'Failed to extract fields')
    },
    onFinish: ({ object: finalObject, error }) => {
      if (callSession.signal.aborted) return
      setIsExtracting(false)
      if (!finalObject) {
        setExtractionError(
          error?.message || 'Failed to validate extracted fields',
        )
        return
      }
      setExtractionError(null)
      setRetryCount(0)
      setCompletedFormData(finalObject as Partial<BillboardFormData>)
      setExtractionCount((count) => count + 1)
    },
  })

  useEffect(() => {
    if (completedFormData) updateFromAI(completedFormData)
  }, [completedFormData, extractionCount, updateFromAI])

  const extractFields = useCallback(
    (newTranscript: string) => {
      if (isExtracting) {
        console.log('⏳ Extraction already in progress, skipping...')
        return
      }

      if (!newTranscript || newTranscript.trim().length < 10) {
        console.log('⚠️ Transcript too short, skipping extraction')
        return
      }

      if (retryCount >= MAX_EXTRACTION_RETRIES) {
        console.error('🚫 Max retries reached, stopping extraction')
        setExtractionError(
          'Maximum retry attempts reached. Please refresh the page.',
        )
        return
      }

      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }

      stop()

      debounceTimerRef.current = setTimeout(() => {
        try {
          console.log(
            '🚀 Starting extraction, transcript length:',
            newTranscript.length,
          )
          setIsExtracting(true)
          submit({ transcript: newTranscript })

          setRetryCount((prev) => prev + 1)
        } catch (err) {
          setIsExtracting(false)
          console.error('❌ Error submitting extraction:', err)
          setExtractionError(
            err instanceof Error ? err.message : 'Unknown error',
          )
        }
      }, 500)
    },
    [submit, retryCount, isExtracting, stop],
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
    overallConfidence:
      (
        completedFormData as BillboardFormData & {
          confidence?: { overall?: number }
        }
      )?.confidence?.overall ?? 0,
    clearError,
    reset,
    cleanup,
    canRetry: retryCount < MAX_EXTRACTION_RETRIES,
  }
}
