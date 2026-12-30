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
  const statusChanged = vi.fn()
  function Harness() {
    transcript = useOpenAITranscription({
      onStatusChange: (status) => statusChanged(status),
    }).formatted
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
    expect(statusChanged).toHaveBeenCalledWith('Could not start transcription')
    statusChanged.mockClear()
    await act(async () => root.render(createElement(Harness)))
    expect(statusChanged).not.toHaveBeenCalled()
    await act(async () => root.unmount())
    expect(controller.getSnapshot().status).toBe('')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('never obtains audio or requests an OpenAI token for a pinned Twilio session even if unavailable', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const request = vi.fn().mockResolvedValue(new Response(null, { status: 503 }))
  vi.stubGlobal('fetch', request)
  const root = createRoot(document.createElement('div'))
  let start!: ReturnType<typeof useOpenAITranscription>['startTranscription']
  function Harness() {
    start = useOpenAITranscription().startTranscription
    return null
  }
  const stream = vi.fn(() => ({
    getAudioTracks: () => [{ readyState: 'live' }],
  }))
  try {
    await act(async () => root.render(createElement(Harness)))
    await act(async () =>
      start({
        parameters: { CallSid: 'CAbrowser' },
        customParameters: new Map([['transcriptionSession', 'WRaccepted']]),
        getRemoteStream: stream,
        getLocalStream: stream,
      } as unknown as Parameters<typeof start>[0]),
    )
    expect(request).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/token'),
      expect.anything(),
    )
    expect(stream).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
