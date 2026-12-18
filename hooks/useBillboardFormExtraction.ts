'use client'

import { experimental_useObject as useObject } from '@ai-sdk/react'
import { billboardLeadSchema } from '@/lib/schemas'
import { useCallback, useRef, useState, useEffect } from 'react'
import type { CallIntakeLead } from '@/types/lead-intake'
import { useFormStore } from '@/stores/formStore'

export type BillboardFormData = CallIntakeLead

export function useBillboardFormExtraction() {
  const lastProcessedTranscriptRef = useRef<string>('')
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null)

  const [extractionError, setExtractionError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [isCleared, setIsCleared] = useState(false)

  const [completedFormData, setCompletedFormData] =
    useState<Partial<BillboardFormData> | null>(null)

  const [streamState, setStreamState] = useState<
    'idle' | 'streaming' | 'finished'
  >('idle')

  const [extractionCount, setExtractionCount] = useState(0)

  const MAX_EXTRACTION_RETRIES = 3

  const updateFromAI = useFormStore((s) => s.updateFromAI)
  const resetStore = useFormStore((s) => s.reset)

  const { object, submit, isLoading, error, stop } = useObject({
    api: '/api/extract-billboard-fields',
    schema: billboardLeadSchema,
    onError: (err) => {
      console.error('❌ Extraction error:', err)
      setExtractionError(err.message || 'Failed to extract fields')
    },
    onFinish: ({ object: finalObject }) => {
      console.log('✅ Extraction completed via onFinish:', finalObject)
      setExtractionError(null)
      setRetryCount(0)
      setIsCleared(false)

      if (finalObject) {
        setStreamState('finished')
        setCompletedFormData(finalObject as Partial<BillboardFormData>)
        setExtractionCount((count) => count + 1)
      }
    },
  })

  if (isLoading && streamState === 'idle') {
    setStreamState('streaming')
  } else if (!isLoading && streamState !== 'idle') {
    setStreamState('idle')
    if (streamState === 'streaming' && object) {
      setIsCleared(false)
      setCompletedFormData(object as Partial<BillboardFormData>)
      setExtractionCount((count) => count + 1)
    }
  }

  useEffect(() => {
    if (completedFormData) updateFromAI(completedFormData)
  }, [completedFormData, extractionCount, updateFromAI])

  const extractFields = useCallback(
    (newTranscript: string) => {
      if (isLoading) {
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
          lastProcessedTranscriptRef.current = newTranscript

          submit({ transcript: newTranscript })

          setRetryCount((prev) => prev + 1)
        } catch (err) {
          console.error('❌ Error submitting extraction:', err)
          setExtractionError(
            err instanceof Error ? err.message : 'Unknown error',
          )
        }
      }, 500)
    },
    [submit, retryCount, isLoading, stop],
  )

  const clearError = useCallback(() => {
    setExtractionError(null)
    setRetryCount(0)
  }, [])

  const reset = useCallback(() => {
    stop()

    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
    }

    lastProcessedTranscriptRef.current = ''
    setExtractionError(null)
    setRetryCount(0)
    setIsCleared(true)
    setStreamState('finished')
    setCompletedFormData(null)
    setExtractionCount(0)

    resetStore()
  }, [stop, resetStore])

  const cleanup = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
    }
    stop()
  }, [stop])

  return {
    formData: isCleared ? null : completedFormData,
    streamingFormData: isCleared ? null : object,
    extractionCount,
    isExtracting: isLoading,
    extractFields,
    error: extractionError || error?.message,
    overallConfidence: isCleared
      ? 0
      : ((
          completedFormData as BillboardFormData & {
            confidence?: { overall?: number }
          }
        )?.confidence?.overall ?? 0),
    clearError,
    reset,
    cleanup,
    canRetry: retryCount < MAX_EXTRACTION_RETRIES,
  }
}
