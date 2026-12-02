// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { Call } from '@twilio/voice-sdk'
import { useOpenAITranscription } from './useOpenAITranscription'
import { TranscriptView } from '@/components/sales-call/TranscriptView'

const channels: Array<{
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  send: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}> = []

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  channels.length = 0
})

it('keeps overlapping speakers separate and orders late completions by speech start', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      addTrack() {}
      getSenders() {
        return []
      }
      createDataChannel() {
        const channel = { send: vi.fn(), close: vi.fn() }
        channels.push(channel)
        return channel
      }
      async createOffer() {
        return { sdp: 'offer' }
      }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    },
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url === '/api/token'
        ? Response.json({ value: 'test-token' })
        : new Response('answer'),
    ),
  )
  let hook!: ReturnType<typeof useOpenAITranscription>
  function Harness() {
    hook = useOpenAITranscription()
    return createElement(TranscriptView, { ...hook, twilioReady: true })
  }
  const container = document.createElement('div')
  const root = createRoot(container)
  const stream = { getAudioTracks: () => [{}] }
  const call = {
    parameters: { CallSid: `CA${'1'.repeat(32)}` },
    getRemoteStream: () => stream,
    getLocalStream: () => stream,
  } as unknown as Call
  const emit = async (
    channel: number,
    type: string,
    item_id: string,
    extra = {},
  ) => {
    await act(async () =>
      channels[channel].onmessage?.({
        data: JSON.stringify({ type, item_id, ...extra }),
      }),
    )
  }
  try {
    await act(async () => root.render(createElement(Harness)))
    await act(async () => hook.startTranscription(call))
    vi.spyOn(Date, 'now').mockReturnValue(1000)
    await emit(0, 'input_audio_buffer.speech_started', 'first')
    await emit(
      0,
      'conversation.item.input_audio_transcription.delta',
      'first',
      { delta: 'I need ' },
    )
    vi.mocked(Date.now).mockReturnValue(2000)
    await emit(1, 'input_audio_buffer.speech_started', 'second')
    await emit(
      1,
      'conversation.item.input_audio_transcription.delta',
      'second',
      { delta: 'Which city?' },
    )
    expect(hook.interimTranscript).toBe('Which city?')
    expect(hook.interimSpeaker).toBe('agent')
    expect(container.textContent).toContain('I need ')
    expect(container.textContent).toContain('Which city?')
    expect(container.textContent).toContain('Sales Rep')
    expect(container.textContent).toContain('Caller')
    await emit(
      1,
      'conversation.item.input_audio_transcription.completed',
      'second',
      { transcript: 'Which city?' },
    )
    expect(hook.interimTranscript).toBe('I need ')
    expect(hook.interimSpeaker).toBe('caller')
    expect(container.textContent?.match(/Which city\?/g)).toHaveLength(1)
    expect(container.textContent).toContain('I need ')
    await emit(
      0,
      'conversation.item.input_audio_transcription.completed',
      'first',
      { transcript: 'I need a billboard.' },
    )
    expect(
      hook.transcripts.map(({ text, speaker, timestamp }) => ({
        text,
        speaker,
        timestamp,
      })),
    ).toEqual([
      { text: 'I need a billboard.', speaker: 'caller', timestamp: 1000 },
      { text: 'Which city?', speaker: 'agent', timestamp: 2000 },
    ])
    await emit(
      0,
      'conversation.item.input_audio_transcription.completed',
      'first',
      { transcript: 'I need a billboard.' },
    )
    expect(hook.transcripts).toHaveLength(2)
    channels.forEach((channel) => {
      channel.onopen?.()
      expect(
        JSON.parse(channel.send.mock.calls[0][0]).session.audio.input
          .transcription.model,
      ).toBe('gpt-4o-transcribe')
    })
  } finally {
    await act(async () => {
      await hook.stopTranscription()
      root.unmount()
    })
  }
})
