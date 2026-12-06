// hooks/useBillboardFormExtraction.ts
'use client'

import { experimental_useObject as useObject } from '@ai-sdk/react'
import { billboardLeadSchema } from '@/lib/schemas'
import { useCallback, useRef, useState, useEffect } from 'react'
import type { CallIntakeLead } from '@/types/lead-intake'
import { useFormStore } from '@/stores/formStore'

// Compatibility name for existing UI consumers; the domain owns the shape.
export type BillboardFormData = CallIntakeLead

export function useBillboardFormExtraction() {
  const lastProcessedTranscriptRef = useRef<string>('')
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null)

  const [extractionError, setExtractionError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [isCleared, setIsCleared] = useState(false)

  // Store the final completed result separately from streaming partial
  const [completedFormData, setCompletedFormData] =
    useState<Partial<BillboardFormData> | null>(null)

  // Track previous loading state to detect completion
  const prevIsLoadingRef = useRef<boolean>(false)

  // Track extraction count to force re-renders
  const [extractionCount, setExtractionCount] = useState(0)

  const MAX_RETRIES = 3

  // ✅ Get the smart merge function from the form store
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
        const data = finalObject as Partial<BillboardFormData>

        // ✅ Use the store's smart merge - respects locked fields, always updates notes
        updateFromAI(data)

        setCompletedFormData(data)
        setExtractionCount((prev) => prev + 1)
      }
    },
  })

  // Backup: Detect when loading completes and capture final object
  // This fires if onFinish doesn't work properly
  useEffect(() => {
    if (prevIsLoadingRef.current && !isLoading) {
      // Transition from loading → not loading
      if (object) {
        console.log('🏁 Stream completed (backup detection):', object)

        // ✅ Use the store's smart merge
        updateFromAI(object as Partial<BillboardFormData>)

        // Backup completion detection intentionally mirrors useObject's external state.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setCompletedFormData(object as Partial<BillboardFormData>)
        setExtractionCount((prev) => prev + 1)
      }
    }
    prevIsLoadingRef.current = isLoading
  }, [isLoading, object, updateFromAI])

  const extractFields = useCallback(
    (newTranscript: string) => {
      if (isLoading) {
        console.log('⏳ Extraction already in progress, skipping...')
        return
      }

      // Validate transcript
      if (!newTranscript || newTranscript.trim().length < 10) {
        console.log('⚠️ Transcript too short, skipping extraction')
        return
      }

      // Check retry limit
      if (retryCount >= MAX_RETRIES) {
        console.error('🚫 Max retries reached, stopping extraction')
        setExtractionError(
          'Maximum retry attempts reached. Please refresh the page.',
        )
        return
      }

      // Clear any existing debounce timer
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }

      // Stop any in-flight streaming request
      stop()

      // Debounce the actual API call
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
    setCompletedFormData(null)
    setExtractionCount(0)

    // ✅ Also reset the store (clears locked fields, user edits, etc.)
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
    canRetry: retryCount < MAX_RETRIES,
  }
}
