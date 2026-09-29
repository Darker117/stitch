// AudioWorklet processors for the DAW's effects that native Web Audio nodes can't do: a noise gate with
// hold and hysteresis, a lookahead brickwall limiter, and a bit/sample-rate crusher. Plain JS on purpose:
// it's loaded as-is into the AudioWorkletGlobalScope (fx/worklets.ts), in the live context and in
// OfflineAudioContext exports. Parameters are in the units the rack's knobs show (dB, ms).
/* global registerProcessor, sampleRate, AudioWorkletProcessor */

const dbToGain = (db) => Math.pow(10, db / 20)
const coef = (ms) => (ms <= 0 ? 0 : Math.exp(-1 / ((ms / 1000) * sampleRate)))

/** Posts gain reduction (dB) about 30 times a second for the rack's meters. */
class Metered extends AudioWorkletProcessor {
  constructor() {
    super()
    this.alive = true
    this.sinceReport = 0
    this.minGain = 1
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.alive = false
    }
  }
  report(frames, gain, extra) {
    if (gain < this.minGain) this.minGain = gain
    this.sinceReport += frames
    if (this.sinceReport >= sampleRate / 30) {
      this.port.postMessage({ gr: 20 * Math.log10(Math.max(1e-6, this.minGain)), ...extra })
      this.sinceReport = 0
      this.minGain = 1
    }
  }
}

class GateProcessor extends Metered {
  static get parameterDescriptors() {
    return [
      { name: 'threshold', defaultValue: -40, minValue: -100, maxValue: 0, automationRate: 'k-rate' },
      { name: 'floor', defaultValue: -80, minValue: -100, maxValue: 0, automationRate: 'k-rate' },
      { name: 'attack', defaultValue: 1, minValue: 0.01, maxValue: 500, automationRate: 'k-rate' },
      { name: 'hold', defaultValue: 50, minValue: 0, maxValue: 2000, automationRate: 'k-rate' },
      { name: 'release', defaultValue: 120, minValue: 1, maxValue: 5000, automationRate: 'k-rate' }
    ]
  }
  constructor() {
    super()
    this.env = 0
    this.gain = 0
    this.holdLeft = 0
    this.open = false
  }
  process(inputs, outputs, p) {
    const input = inputs[0]
    const output = outputs[0]
    const frames = output[0] ? output[0].length : 128
    if (!input || !input.length) {
      for (const ch of output) ch.fill(0)
      return this.alive
    }
    const openAt = dbToGain(p.threshold[0])
    // 3 dB hysteresis: once open, it closes a little below the threshold (no chatter on decays).
    const closeAt = openAt * 0.708
    const floor = dbToGain(p.floor[0])
    const att = coef(p.attack[0])
    const rel = coef(p.release[0])
    const holdFrames = (p.hold[0] / 1000) * sampleRate
    // Detector: instant peak attack, 10 ms fall.
    const detFall = coef(10)
    let lowest = 1
    for (let i = 0; i < frames; i++) {
      let level = 0
      for (let c = 0; c < input.length; c++) {
        const v = Math.abs(input[c][i])
        if (v > level) level = v
      }
      this.env = level > this.env ? level : this.env * detFall
      if (this.env >= openAt || (this.open && this.env >= closeAt)) {
        this.open = true
        this.holdLeft = holdFrames
      } else if (this.holdLeft > 0) {
        this.holdLeft--
      } else {
        this.open = false
      }
      const target = this.open ? 1 : floor
      const k = target > this.gain ? att : rel
      this.gain = target + (this.gain - target) * k
      if (this.gain < lowest) lowest = this.gain
      for (let c = 0; c < output.length; c++) output[c][i] = (input[c] || input[0])[i] * this.gain
    }
    this.report(frames, lowest, { open: this.open })
    return this.alive
  }
}

/**
 * Lookahead peak limiter: the gain needed to keep every sample under the ceiling is known `lookahead` ms
 * before the sample plays (a sliding-window minimum), the gain glides down over that window, recovers with
 * the release, and a final clip at the ceiling makes it a true brickwall.
 */
class LimiterProcessor extends Metered {
  static get parameterDescriptors() {
    return [
      { name: 'gain', defaultValue: 0, minValue: -24, maxValue: 36, automationRate: 'k-rate' },
      { name: 'ceiling', defaultValue: -1, minValue: -30, maxValue: 0, automationRate: 'k-rate' },
      { name: 'release', defaultValue: 80, minValue: 1, maxValue: 2000, automationRate: 'k-rate' }
    ]
  }
  constructor() {
    super()
    this.look = Math.max(16, Math.round(0.005 * sampleRate))
    this.size = this.look + 1
    this.delay = [new Float32Array(this.size), new Float32Array(this.size)]
    this.w = 0
    this.n = 0
    this.gainNow = 1
    // Monotonic deque (sample index, required gain) for the sliding-window minimum, as a ring.
    this.cap = this.size + 2
    this.dqi = new Float64Array(this.cap)
    this.dqv = new Float32Array(this.cap)
    this.h = 0
    this.len = 0
  }
  /** Add this sample's required gain; returns the minimum over the lookahead window. */
  windowMin(n, v) {
    const cap = this.cap
    while (this.len > 0 && this.dqv[(this.h + this.len - 1) % cap] >= v) this.len--
    const at = (this.h + this.len) % cap
    this.dqi[at] = n
    this.dqv[at] = v
    this.len++
    while (this.len > 0 && this.dqi[this.h] <= n - this.size) {
      this.h = (this.h + 1) % cap
      this.len--
    }
    return this.dqv[this.h]
  }
  process(inputs, outputs, p) {
    const input = inputs[0]
    const output = outputs[0]
    const frames = output[0] ? output[0].length : 128
    const inGain = dbToGain(p.gain[0])
    const ceil = dbToGain(p.ceiling[0])
    const rel = coef(p.release[0])
    const att = coef((this.look / sampleRate) * 1000 * 0.3)
    const chans = Math.min(2, output.length)
    let lowest = 1
    for (let i = 0; i < frames; i++) {
      let peak = 0
      for (let c = 0; c < chans; c++) {
        const src = input && input.length ? input[c] || input[0] : null
        const v = src ? src[i] * inGain : 0
        this.delay[c][this.w] = v
        const a = Math.abs(v)
        if (a > peak) peak = a
      }
      const need = peak > ceil ? ceil / peak : 1
      const target = this.windowMin(this.n, need)
      this.gainNow = target < this.gainNow ? target + (this.gainNow - target) * att : target + (this.gainNow - target) * rel
      if (this.gainNow < lowest) lowest = this.gainNow
      const r = (this.w + 1) % this.size
      for (let c = 0; c < output.length; c++) {
        const s = this.delay[Math.min(c, chans - 1)][r] * this.gainNow
        output[c][i] = s > ceil ? ceil : s < -ceil ? -ceil : s
      }
      this.w = r
      this.n++
    }
    this.report(frames, lowest)
    return this.alive
  }
}

/** Bit depth and sample-rate reduction (sample and hold). */
class CrusherProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'bits', defaultValue: 8, minValue: 1, maxValue: 16, automationRate: 'k-rate' },
      { name: 'downsample', defaultValue: 4, minValue: 1, maxValue: 64, automationRate: 'k-rate' }
    ]
  }
  constructor() {
    super()
    this.alive = true
    this.phase = 0
    this.held = [0, 0]
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.alive = false
    }
  }
  process(inputs, outputs, p) {
    const input = inputs[0]
    const output = outputs[0]
    const frames = output[0] ? output[0].length : 128
    const levels = Math.pow(2, p.bits[0]) / 2
    const step = Math.max(1, p.downsample[0])
    for (let i = 0; i < frames; i++) {
      this.phase += 1
      const take = this.phase >= step
      if (take) this.phase -= step
      for (let c = 0; c < output.length; c++) {
        const src = input && input.length ? input[c] || input[0] : null
        if (take || !src) this.held[c & 1] = src ? Math.round(src[i] * levels) / levels : 0
        output[c][i] = this.held[c & 1]
      }
    }
    return this.alive
  }
}

registerProcessor('stitch-gate', GateProcessor)
registerProcessor('stitch-limiter', LimiterProcessor)
registerProcessor('stitch-crusher', CrusherProcessor)
