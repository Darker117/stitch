// Voice chat AudioWorklet processors (loaded by worklets.ts).
//
// stitch-vc-capture — the microphone, mixed to mono, low-passed and resampled to 16 kHz, posted as 20 ms Int16 frames
//                     with the frame's peak level (for the orb).
// stitch-vc-player  — the reply: a queue of float chunks at the context's rate, played as they arrive (no size limit —
//                     speech is made much faster than it's heard, so a long story can queue minutes ahead). Reports
//                     how many samples of each clause have been heard (so an interruption knows exactly what was said)
//                     and when it runs dry. `duck` eases the level down while the user starts talking over it; `stop`
//                     fades out and drops what was queued before it (audio pushed after it plays).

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

// Audio that arrives in pieces just in time (a voice streamed as it's made) stutters at every hiccup of the page:
// after running dry the player waits until this much is queued — or nothing new has come for SETTLE_S (a clause's
// end) — before it plays on.
const PREBUFFER_S = 0.25
const SETTLE_S = 0.1

/** PCM16 at `rate` → float samples at the context's rate (linear interpolation; as many as the page counts). */
function toFloat(pcm, rate) {
  const ratio = rate / sampleRate
  const n = ratio === 1 ? pcm.length : Math.floor(pcm.length / ratio)
  const out = new Float32Array(n)
  if (ratio === 1) {
    for (let i = 0; i < n; i++) out[i] = pcm[i] / 32768
    return out
  }
  const last = pcm.length - 1
  for (let i = 0; i < n; i++) {
    const p = i * ratio
    const j = Math.floor(p)
    const f = p - j
    out[i] = (pcm[j] * (1 - f) + pcm[Math.min(j + 1, last)] * f) / 32768
  }
  return out
}

class Player extends AudioWorkletProcessor {
  constructor() {
    super()
    // Waiting for enough audio before playing (at the start and after running dry), and when the last piece came.
    this.filling = true
    this.lastPush = 0
    // Chunks waiting to play ({ s: samples, end: absolute write count after it }); the first one plays from `pos`.
    this.chunks = []
    this.pos = 0
    // Clause marks: [endIndex (absolute write count), seq]
    this.marks = []
    this.written = 0
    this.played = 0
    this.gain = 1
    this.target = 1
    this.fadeOut = 0
    // A stop drops what was queued up to here (audio pushed after it — the next reply — stays).
    this.stopAt = 0
    this.idle = true
    this.peak = 0
    this.tick = 0
    this.port.onmessage = (e) => {
      const m = e.data
      if (m.type === 'push') {
        // PCM16 handed over as it came from the voice server (the page does no per-sample work), or float samples.
        const s = m.pcm ? toFloat(m.pcm, m.rate || sampleRate) : m.samples
        if (!s || !s.length) return
        this.lastPush = currentFrame
        this.written += s.length
        this.chunks.push({ s, end: this.written })
        this.marks.push([this.written, m.seq])
        if (this.idle) {
          this.idle = false
          this.port.postMessage({ type: 'start', played: this.played })
        }
      } else if (m.type === 'duck') {
        this.target = m.value
      } else if (m.type === 'stop') {
        // Fade out over ~40 ms, then drop everything queued so far (at once when nothing is playing).
        this.stopAt = this.written
        if (this.chunks.length) this.fadeOut = Math.max(1, Math.round(sampleRate * 0.04))
        else this.clear()
      }
    }
  }

  /** Drop what was queued before the stop; what came after it plays from its start, at full level. */
  clear() {
    const upTo = this.stopAt
    while (this.chunks.length && this.chunks[0].end <= upTo) this.chunks.shift()
    this.pos = 0
    this.fadeOut = 0
    this.played = Math.max(this.played, upTo)
    while (this.marks.length && this.marks[0][0] <= upTo) this.marks.shift()
    this.target = 1
    this.gain = 1
  }

  process(_inputs, outputs) {
    const out = outputs[0][0]
    const other = outputs[0][1]
    if (this.filling) {
      const queued = this.written - this.played
      if (this.fadeOut > 0 || queued >= PREBUFFER_S * sampleRate || (queued > 0 && currentFrame - this.lastPush >= SETTLE_S * sampleRate)) this.filling = false
    }
    for (let i = 0; i < out.length; i++) {
      if (this.filling) {
        out[i] = 0
        if (other) other[i] = 0
        continue
      }
      this.gain += (this.target - this.gain) * 0.004
      // A stop's fade covers only what was queued before it: once that's played out, what came after starts clean.
      if (this.fadeOut > 0 && (!this.chunks.length || this.chunks[0].end > this.stopAt)) this.clear()
      let v = 0
      const chunk = this.chunks[0]
      if (chunk) {
        v = chunk.s[this.pos] * this.gain
        const fading = this.fadeOut > 0
        if (fading) {
          v *= this.fadeOut / Math.round(sampleRate * 0.04)
          this.fadeOut -= 1
        }
        this.pos += 1
        if (this.pos >= chunk.s.length) {
          this.chunks.shift()
          this.pos = 0
        }
        this.played += 1
        if (fading && this.fadeOut === 0) this.clear()
      } else this.filling = true // ran dry: what comes next waits to fill a little first
      out[i] = v
      if (other) other[i] = v
      const a = Math.abs(v)
      if (a > this.peak) this.peak = a
    }
    // Clauses fully heard. Every report carries `played`, so the page never judges "heard" on an older count (the
    // last clause's end used to arrive before the level report that covered it, and the reply never closed).
    while (this.marks.length && this.played >= this.marks[0][0]) {
      this.port.postMessage({ type: 'heard', seq: this.marks[0][1], played: this.played })
      this.marks.shift()
    }
    if (++this.tick % 4 === 0) {
      this.port.postMessage({ type: 'level', peak: this.peak, played: this.played })
      this.peak = 0
    }
    if (!this.idle && !this.chunks.length) {
      this.idle = true
      this.port.postMessage({ type: 'idle', played: this.played })
    }
    return true
  }
}

registerProcessor('stitch-vc-capture', Capture)
registerProcessor('stitch-vc-player', Player)
