// @vitest-environment jsdom
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useFormStore } from '@/stores/formStore'
import { useBillboardFormExtraction } from './useBillboardFormExtraction'

type StreamCallbacks = {
  onFinish: (result: {
    object?: { notes: string; confidence?: { overall: number } }
    error?: Error
  }) => void
  onError: (error: Error) => void
}

let pending: StreamCallbacks
let loading = false
const stop = vi.fn()
vi.mock('@ai-sdk/react', () => ({
  experimental_useObject: (callbacks: StreamCallbacks) => ({
    object: { notes: 'unvalidated' },
    isLoading: loading,
    stop,
    submit: () => {
      pending = callbacks
      loading = true
    },
  }),
}))

let extraction: ReturnType<typeof useBillboardFormExtraction>
let root: ReturnType<typeof createRoot>
function Harness() {
  const current = useBillboardFormExtraction()
  useLayoutEffect(() => {
    extraction = current
  })
  return null
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  loading = false
  root = createRoot(document.createElement('div'))
  act(() => root.render(createElement(Harness)))
  act(() => {
    extraction.extractFields('Please quote a billboard in Denver')
    vi.advanceTimersByTime(500)
  })
  expect(loading).toBe(true)
})

afterEach(() => {
  act(() => root.unmount())
  useFormStore.getState().reset()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('publishes only the validated result when loading ends before validation', () => {
  loading = false
  act(() => root.render(createElement(Harness)))
  expect(extraction.extractionCount).toBe(0)
  expect(useFormStore.getState().fields.notes).not.toBe('unvalidated')
  expect(extraction.overallConfidence).toBe(0)
  act(() =>
    pending.onFinish({
      object: { notes: 'approved', confidence: { overall: 83 } },
    }),
  )
  expect(extraction.extractionCount).toBe(1)
  expect(extraction.overallConfidence).toBe(83)
  expect(useFormStore.getState().fields).not.toHaveProperty('confidence')
  expect(useFormStore.getState().fields.notes).toBe('approved')
})

it.each(['stream', 'validation'])(
  'rejects partial data after %s failure',
  (stage) => {
    loading = false
    const error = new Error(
      'Type validation failed: Value: {"phone":"5550100"}',
    )
    act(() => {
      if (stage === 'stream') pending.onError(error)
      else pending.onFinish({ error })
    })
    expect(extraction.error).not.toContain('5550100')
    expect(extraction.error).toMatch(/try again/i)
    expect(extraction.extractionCount).toBe(0)
    expect(useFormStore.getState().fields.notes).not.toBe('unvalidated')
  },
)

it('keeps a failed final extraction retryable after dismissing its alert', () => {
  act(() => pending.onError(new Error('Live extraction failed')))
  act(() => {
    extraction.extractFields(
      'Our final budget is five thousand dollars.',
      'final',
    )
    vi.advanceTimersByTime(500)
  })
  act(() => pending.onError(new Error('Final extraction failed')))
  act(() => extraction.clearError())
  expect(extraction.error).toBeNull()
  expect(extraction.finalStatus).toBe('retry')
})

it('ignores a late completion from a call that was reset', () => {
  loading = false
  act(() => extraction.reset())
  act(() => pending.onFinish({ object: { notes: 'old call' } }))
  expect(extraction.formData).toBeNull()
  expect(extraction.extractionCount).toBe(0)
  expect(useFormStore.getState().fields.notes).not.toBe('old call')
})
