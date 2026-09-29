// Voice chat AudioWorklet processors (loaded by worklets.ts).
//
// stitch-vc-capture — the microphone, mixed to mono, low-passed and resampled to 16 kHz, posted as 20 ms Int16 frames
//                     with the frame's peak level (for the orb).
// stitch-vc-player  — the reply: a queue of float chunks at the context's rate, played as they arrive (no size limit —
//                     speech is made much faster than it's heard, so a long story can queue minutes ahead). Reports
//                     how many samples of each clause have been heard (so an interruption knows exactly what was said)
//                     and when it runs dry. `duck` eases the level down while the user starts talking over it.

class Capture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.ratio = sampleRate / 16000
    this.pos = 0
    this.acc = new Int16Array(320)
    this.n = 0
    this.peak = 0
    // One-pole low-pass state (anti-aliasing before decimation).
    this.lp = 0
    this.alpha = Math.min(1, (2 * Math.PI * 7200) / sampleRate)
    this.prev = 0
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || !input.length) return true
    const ch0 = input[0]
    const ch1 = input[1]
    for (let i = 0; i < ch0.length; i++) {
      const x = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i]
      this.lp += this.alpha * (x - this.lp)
      this.pos += 1
      while (this.pos >= this.ratio) {
        this.pos -= this.ratio
        // Linear interpolation between the previous and current filtered sample.
        const f = 1 - this.pos
        const v = this.prev + (this.lp - this.prev) * f
        const s = Math.max(-1, Math.min(1, v))
        const a = Math.abs(s)
        if (a > this.peak) this.peak = a
        this.acc[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff
        if (this.n === this.acc.length) {
          this.port.postMessage({ pcm: this.acc.buffer, peak: this.peak }, [this.acc.buffer])
          this.acc = new Int16Array(320)
          this.n = 0
          this.peak = 0
        }
      }
      this.prev = this.lp
    }
    return true
  }
}

class Player extends AudioWorkletProcessor {
  constructor() {
    super()
    // Chunks waiting to play; the first one plays from `pos`.
    this.chunks = []
    this.pos = 0
    // Clause marks: [endIndex (absolute write count), seq]
    this.marks = []
    this.written = 0
    this.played = 0
    this.gain = 1
    this.target = 1
    this.fadeOut = 0
    this.idle = true
    this.peak = 0
    this.tick = 0
    this.port.onmessage = (e) => {
      const m = e.data
      if (m.type === 'push') {
        const s = m.samples
        if (!s.length) return
        this.chunks.push(s)
        this.written += s.length
        this.marks.push([this.written, m.seq])
        if (this.idle) {
          this.idle = false
          this.port.postMessage({ type: 'start' })
        }
      } else if (m.type === 'duck') {
        this.target = m.value
      } else if (m.type === 'stop') {
        // Fade out over ~40 ms, then drop everything queued (at once when nothing is playing).
        if (this.chunks.length) this.fadeOut = Math.max(1, Math.round(sampleRate * 0.04))
        else this.clear()
      }
    }
  }

  clear() {
    this.chunks = []
    this.pos = 0
    this.fadeOut = 0
    this.played = this.written
    this.marks = []
    this.target = 1
    this.gain = 1
  }

  process(_inputs, outputs) {
    const out = outputs[0][0]
    const other = outputs[0][1]
    for (let i = 0; i < out.length; i++) {
      this.gain += (this.target - this.gain) * 0.004
      let v = 0
      const chunk = this.chunks[0]
      if (chunk) {
        v = chunk[this.pos] * this.gain
        this.pos += 1
        if (this.pos >= chunk.length) {
          this.chunks.shift()
          this.pos = 0
        }
        this.played += 1
        if (this.fadeOut > 0) {
          v *= this.fadeOut / Math.round(sampleRate * 0.04)
          this.fadeOut -= 1
          if (this.fadeOut === 0) this.clear()
        }
      } else if (this.fadeOut > 0) this.clear()
      out[i] = v
      if (other) other[i] = v
      const a = Math.abs(v)
      if (a > this.peak) this.peak = a
    }
    // Clauses fully heard.
    while (this.marks.length && this.played >= this.marks[0][0]) {
      this.port.postMessage({ type: 'heard', seq: this.marks[0][1] })
      this.marks.shift()
    }
    if (++this.tick % 4 === 0) {
      this.port.postMessage({ type: 'level', peak: this.peak, played: this.played })
      this.peak = 0
    }
    if (!this.idle && !this.chunks.length) {
      this.idle = true
      this.port.postMessage({ type: 'idle' })
    }
    return true
  }
}

registerProcessor('stitch-vc-capture', Capture)
registerProcessor('stitch-vc-player', Player)
