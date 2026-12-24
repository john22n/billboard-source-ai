import { aiModels } from '@/lib/ai-models'
import type { liveSession, Speaker } from './config'

type Channel = {
  speaker: Speaker
  signal: AbortSignal
  captureSignal: AbortSignal
  stream: MediaStream
  track: MediaStreamTrack
  receive: (event: unknown) => void
  disconnected: () => void
}

function logCost(logId: number, model: string, startedAt: number) {
  const durationSeconds = Math.max(0, (Date.now() - startedAt) / 1000)
  void fetch('/api/openai/update-cost', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify({ logId, model, durationSeconds }),
  })
    .then((response) => {
      if (!response.ok) console.error('Transcription cost update failed')
    })
    .catch(() => console.error('Transcription cost update failed'))
}

export async function connectRealtime({
  speaker,
  stream,
  track,
  signal,
  captureSignal,
  receive,
  disconnected,
}: Channel) {
  const token = await fetch(`/api/token?speaker=${speaker}`, { signal })
  if (!token.ok) throw new Error('Token request failed')
  const { value, logId, model } = await token.json()
  signal.throwIfAborted()
  if (!value) throw new Error('Missing transcription token')
  const peerConnection = new RTCPeerConnection()
  signal.addEventListener('abort', () => peerConnection.close(), { once: true })
  const sender = peerConnection.addTrack(track, stream)
  captureSignal.addEventListener(
    'abort',
    () => peerConnection.removeTrack(sender),
    { once: true },
  )
  const dataChannel = peerConnection.createDataChannel('oai-events')
  dataChannel.onmessage = ({ data }) => {
    let message: unknown
    try {
      message = JSON.parse(data)
    } catch {
      return
    }
    receive(message)
  }
  dataChannel.onclose = disconnected
  dataChannel.onerror = disconnected
  peerConnection.onconnectionstatechange = () => {
    if (peerConnection.connectionState === 'failed') disconnected()
  }
  const offer = await peerConnection.createOffer()
  await peerConnection.setLocalDescription(offer)
  const response = await fetch('https://api.openai.com/v1/realtime/calls', {
    signal,
    method: 'POST',
    body: offer.sdp,
    headers: {
      Authorization: `Bearer ${value}`,
      'Content-Type': 'application/sdp',
    },
  })
  if (!response.ok) throw new Error('Transcription negotiation failed')
  await peerConnection.setRemoteDescription({
    type: 'answer',
    sdp: await response.text(),
  })
  signal.throwIfAborted()
  if (typeof logId === 'number') {
    const startedAt = Date.now()
    const billedModel =
      typeof model === 'string' ? model : aiModels.transcription
    captureSignal.addEventListener(
      'abort',
      () => logCost(logId, billedModel, startedAt),
      { once: true },
    )
  }
  if (dataChannel.readyState !== 'open')
    await new Promise<void>((resolve, reject) => {
      dataChannel.onopen = () => resolve()
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      })
    })
  return (
    event:
      | { type: 'session.update'; session: ReturnType<typeof liveSession> }
      | { type: 'input_audio_buffer.commit'; event_id: string },
  ) => dataChannel.send(JSON.stringify(event))
}

export function monitorEnergy(
  stream: MediaStream,
  signal: AbortSignal,
): () => number | undefined {
  const context = new AudioContext()
  signal.addEventListener(
    'abort',
    () => {
      void context.close().catch(() => undefined)
    },
    { once: true },
  )
  const analyser = context.createAnalyser()
  context.createMediaStreamSource(stream).connect(analyser)
  const buffer = new Float32Array(analyser.fftSize)
  if (context.state === 'suspended')
    void context.resume().catch(() => undefined)
  return () => {
    if (context.state !== 'running') return
    analyser.getFloatTimeDomainData(buffer)
    let energy = 0
    for (const value of buffer) energy += value * value
    return Math.sqrt(energy / buffer.length)
  }
}
