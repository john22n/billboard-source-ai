// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Call } from '@twilio/voice-sdk'
import { afterEach, expect, it, vi } from 'vitest'
import { useOpenAITranscription } from './useOpenAITranscription'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each([true, false, undefined])(
  'isolates final turns and only saves opted-in calls (enabled: %s)',
  async (assessmentsEnabled) => {
    vi.useFakeTimers()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const channels: Array<{
      onmessage?: (event: { data: string }) => void
      readyState: string
      close: () => void
      send: () => void
    }> = []
    class Peer {
      addTrack() {}
      getSenders() {
        return []
      }
      createDataChannel() {
        const channel = { readyState: 'open', close() {}, send() {} }
        channels.push(channel)
        return channel
      }
      async createOffer() {
        return { sdp: 'test' }
      }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    }
    vi.stubGlobal('RTCPeerConnection', Peer)
    const saved: Array<{
      callSid: string
      transcript: { turns: Array<{ text: string }>; incomplete: boolean }
    }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options?: RequestInit) => {
        if (url === '/api/token') return Response.json({ value: 'test' })
        if (url === '/api/call-assessments') {
          saved.push(JSON.parse(String(options?.body)))
          return Response.json({ status: 'pending' }, { status: 202 })
        }
        return new Response('test-sdp')
      }),
    )
    let hook!: ReturnType<typeof useOpenAITranscription>
    function Harness() {
      hook = useOpenAITranscription({ assessmentsEnabled })
      return null
    }
    const root = createRoot(document.createElement('div'))
    const call = (digit: string) =>
      ({
        parameters: { CallSid: `CA${digit.repeat(32)}` },
        getRemoteStream: () => ({ getAudioTracks: () => [{}] }),
        getLocalStream: () => ({ getAudioTracks: () => [{}] }),
      }) as unknown as Call
    const emit = (
      channel: number,
      type: string,
      id: string,
      transcript?: string,
    ) =>
      channels[channel].onmessage?.({
        data: JSON.stringify({ type, item_id: id, transcript }),
      })
    try {
      await act(async () => root.render(<Harness />))
      await act(async () => {
        await hook.startTranscription(call('1'))
      })
      expect(hook.isSavingAssessment).toBe(assessmentsEnabled === true)
      await act(async () => {
        emit(
          0,
          'conversation.item.input_audio_transcription.completed',
          '1',
          'First customer',
        )
        emit(1, 'input_audio_buffer.speech_started', '2')
      })
      let stopping!: Promise<void>
      await act(async () => {
        hook.clearTranscripts()
        stopping = hook.stopTranscription()
      })
      await act(async () => {
        emit(
          1,
          'conversation.item.input_audio_transcription.completed',
          '2',
          'Final rep answer',
        )
        await vi.advanceTimersByTimeAsync(5500)
        await stopping
      })
      if (assessmentsEnabled) {
        expect(saved[0].transcript.turns.map((turn) => turn.text)).toEqual([
          'First customer',
          'Final rep answer',
        ])
        expect(saved[0].transcript.incomplete).toBe(false)
      } else {
        expect(saved).toEqual([])
      }
      expect(hook.transcripts.map((turn) => turn.text)).toEqual([
        'Final rep answer',
      ])
      await act(async () => {
        await hook.startTranscription(call('2'))
      })
      expect(hook.transcripts).toEqual([])
      await act(async () => {
        emit(
          0,
          'conversation.item.input_audio_transcription.completed',
          'late',
          'Old customer',
        )
        emit(
          2,
          'conversation.item.input_audio_transcription.completed',
          '3',
          'Second customer',
        )
        emit(3, 'input_audio_buffer.speech_started', '4')
      })
      expect(hook.transcripts.map((turn) => turn.text)).toEqual([
        'Second customer',
      ])
      await act(async () => {
        stopping = hook.stopTranscription()
        await vi.advanceTimersByTimeAsync(5500)
        await stopping
        await hook.stopTranscription()
      })
      if (assessmentsEnabled) {
        expect(saved).toHaveLength(2)
        expect(saved[1].transcript.turns.map((turn) => turn.text)).toEqual([
          'Second customer',
        ])
        expect(saved[1].transcript.incomplete).toBe(true)
      } else {
        expect(saved).toEqual([])
      }
      expect(hook.isSavingAssessment).toBe(false)
    } finally {
      await act(async () => root.unmount())
    }
  },
)
