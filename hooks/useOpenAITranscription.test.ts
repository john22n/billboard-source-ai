// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createLiveCallTranscription } from '@/packages/call-transcription/live'
import { useOpenAITranscription } from './useOpenAITranscription'

vi.mock('@/packages/call-transcription/live', { spy: true })

it('subscribes to the same controller across renders and stops it on unmount', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  let transcript = ''
  function Harness() {
    transcript = useOpenAITranscription().formatted
    return null
  }
  try {
    await act(async () => root.render(createElement(Harness)))
    const controller = vi.mocked(createLiveCallTranscription).mock.results[0]
      .value
    await act(async () =>
      controller.appendTurn({
        id: '1',
        rawText: 'Which city?',
        speaker: 'agent',
        timestamp: 1,
      }),
    )
    expect(transcript).toBe('Sales Rep: Which city?')
    expect(createLiveCallTranscription).toHaveBeenCalledTimes(1)
    await act(async () => controller.start({}))
    await act(async () => root.unmount())
    expect(controller.getSnapshot().status).toBe('')
  } finally {
    vi.unstubAllGlobals()
  }
})
