type Capture = {
  track: MediaStreamTrack
  signal: AbortSignal
  level: (block: {
    rms: number
    playedThrough: number
    capturedFrom: number
  }) => void
  drained: () => void
  overflow: () => void
  failed: () => void
}

export function bufferAudio({
  track,
  signal,
  level,
  drained,
  overflow,
  failed,
}: Capture) {
  if (typeof AudioWorkletNode === 'undefined') return
  const origin = Date.now()
  const context = new AudioContext({ sampleRate: 24000 })
  const output = context.createMediaStreamDestination()
  const source = context.createMediaStreamSource(new MediaStream([track]))
  const seconds = 5
  const capacity = context.sampleRate * seconds
  const history = context.createDelay(seconds)
  history.delayTime.value = seconds
  const mute = context.createGain()
  mute.gain.value = 0
  source.connect(history).connect(mute).connect(output)
  let node: AudioWorkletNode | undefined
  const startup = setTimeout(failed, seconds * 1000)
  let end: number | undefined
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(startup)
      node?.port.close()
      output.stream.getTracks().forEach((track) => track.stop())
      void context.close()
    },
    { once: true },
  )
  async function initialize() {
    await Promise.all([
      context.audioWorklet.addModule(
        new URL('./call-audio.js', import.meta.url),
      ),
      context.resume(),
    ])
    if (signal.aborted) return
    clearTimeout(startup)
    const delay = Math.ceil((context.currentTime + 0.08) * context.sampleRate)
    if (delay >= capacity) return failed()
    node = new AudioWorkletNode(context, 'call-audio', {
      channelCount: 1,
      channelCountMode: 'explicit',
      outputChannelCount: [1],
      processorOptions: { delay, capacity },
    })
    node.onprocessorerror = failed
    node.port.onmessage = ({ data }) => {
      if (signal.aborted) return
      if (data === 'overflow') return overflow()
      if (data === 'drained') return drained()
      level({
        rms: data.rms,
        playedThrough:
          origin + Math.round((data.playedThrough * 1000) / context.sampleRate),
        capturedFrom:
          origin + Math.round((data.capturedFrom * 1000) / context.sampleRate),
      })
    }
    history.disconnect()
    history.delayTime.value = delay / context.sampleRate
    history.connect(node).connect(output)
    if (end !== undefined) node.port.postMessage(end)
  }
  const initialized = initialize().catch(failed)
  return {
    stream: output.stream,
    track: output.stream.getAudioTracks()[0],
    async play() {
      await initialized
      if (!signal.aborted) node?.port.postMessage('play')
    },
    stop() {
      end = Math.round(context.currentTime * context.sampleRate)
      source.disconnect()
      node?.port.postMessage(end)
    },
  }
}
