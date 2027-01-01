class CallAudio extends AudioWorkletProcessor {
  constructor({ processorOptions: { delay, capacity } }) {
    super()
    this.delay = delay
    this.queue = new Float32Array(capacity)
    this.head = 0
    this.size = 0
    this.end = Infinity
    this.energy = 0
    this.count = 0
    this.playAt = Infinity
    this.offset = 0
    this.played = 0
    this.tail = sampleRate / 5
    this.port.onmessage = ({ data }) => {
      if (data === 'play') this.playAt = currentFrame
      else this.end = data
    }
  }

  enqueue(frame, value = 0) {
    if (frame >= this.queue.length && frame < this.playAt) {
      if (frame === this.queue.length) this.port.postMessage('overflow')
      return
    }
    this.queue[(this.head + this.size) % this.queue.length] = value
    this.size++
  }

  reportLevel() {
    if (!this.count) return
    this.port.postMessage({
      rms: Math.sqrt(this.energy / this.count),
      playedThrough: this.played,
      capturedFrom: this.played - this.count + this.offset,
    })
    this.energy = this.count = 0
  }

  dequeue() {
    const value = this.queue[this.head]
    this.head = (this.head + 1) % this.queue.length
    this.size--
    this.energy += value * value
    this.count++
    this.played++
    if (this.count >= sampleRate / 25) this.reportLevel()
    if (this.played === this.queue.length) {
      this.reportLevel()
      this.offset = Math.max(0, this.playAt - this.queue.length)
    }
    return value
  }

  render(value, output, i) {
    if (currentFrame >= this.playAt && this.size) output[i] = this.dequeue()
    const frame = currentFrame + i - this.delay
    if (frame < this.end) this.enqueue(frame, value)
  }

  process(inputs, outputs) {
    const output = outputs[0][0]
    const input = inputs[0][0]
    const start = Math.max(0, this.delay - currentFrame)
    for (let i = start; i < output.length; i++)
      this.render(input?.[i], output, i)
    if (currentFrame < this.playAt) return true
    return this.drain(output.length)
  }

  drain(frames) {
    if (this.size || currentFrame < this.end + this.delay) return true
    this.reportLevel()
    this.tail -= frames
    if (this.tail > 0) return true
    this.port.postMessage('drained')
    return false
  }
}

registerProcessor('call-audio', CallAudio)
