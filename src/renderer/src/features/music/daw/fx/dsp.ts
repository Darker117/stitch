// Building blocks for the DAW's effects and instruments: unit maths, the instance framework every built-in
// effect sits on (defaults merged, params applied, automation targets in each param's own units, bypass,
// dispose), waveshaper curves and synthetic impulse responses. Works in any BaseAudioContext, so the live
// engine and OfflineAudioContext exports build the same sound.
import type { DawEffect } from '@shared/music'
import type { FxDef, FxInstance, FxParamSpec } from '../contract'

export type FxValue = number | string | boolean
export type FxParams = Record<string, FxValue>

export const dbToGain = (db: number): number => Math.pow(10, db / 20)
export const gainToDb = (g: number): number => (g <= 1e-9 ? -180 : 20 * Math.log10(g))
export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
export const midiHz = (pitch: number): number => 440 * Math.pow(2, (pitch - 69) / 12)

export function num(v: FxValue | undefined, d: number): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : d
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return d
}
export function bool(v: FxValue | undefined, d = false): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (v === 'true' || v === 'on') return true
  if (v === 'false' || v === 'off') return false
  return d
}
export const str = (v: FxValue | undefined, d: string): string => (typeof v === 'string' ? v : d)

/** Smoothing for live changes: no zipper noise, still instant to the ear. */
const TAU = 0.012

export function glide(ctx: BaseAudioContext, p: AudioParam, v: number, when?: number): void {
  if (!Number.isFinite(v)) return
  p.setTargetAtTime(v, Math.max(when ?? 0, ctx.currentTime), TAU)
}

/** Set before the first render (or on a param nothing automates). */
export function setNow(p: AudioParam, v: number): void {
  if (!Number.isFinite(v)) return
  p.cancelScheduledValues(0)
  p.value = v
}

// ─── Param specs ─────────────────────────────────────────────────────────────

export function defaultsOf(params: FxParamSpec[]): FxParams {
  return Object.fromEntries(params.map((p) => [p.key, p.default]))
}

/** Keep a value inside its spec (numbers clamped, selects from their options — an `asset:<id>` is also accepted). */
export function sanitize(spec: FxParamSpec, v: FxValue): FxValue {
  if (spec.type === 'number') {
    const n = num(v, num(spec.default, 0))
    return clamp(n, spec.min ?? -Infinity, spec.max ?? Infinity)
  }
  if (spec.type === 'bool') return bool(v, bool(spec.default))
  const s = String(v)
  if (spec.options?.some((o) => o.value === s) || /^asset:[\w-]{4,64}$/.test(s)) return s
  return spec.default
}

// ─── Controls ────────────────────────────────────────────────────────────────

/** One param of an instance: how a value is applied and, for automatable numbers, the AudioParam behind it. */
export interface Ctl {
  /** `init` = before the first render: applied at once. */
  set(v: FxValue, when: number | undefined, init: boolean): void
  /** Automation target in the param's own units (dB, ms, %…). */
  param?: AudioParam
}

/** A control that runs code (selects, switches, anything that rebuilds). */
export const fn = (apply: (v: FxValue, when: number | undefined, init: boolean) => void): Ctl => ({ set: apply })

/** Nodes an effect builds, tracked so dispose() releases every one. */
export class Kit {
  readonly nodes: AudioNode[] = []
  readonly sources: AudioScheduledSourceNode[] = []
  readonly cleanups: (() => void)[] = []

  constructor(readonly ctx: BaseAudioContext) {}

  track<T extends AudioNode>(n: T): T {
    this.nodes.push(n)
    return n
  }
  gain(v = 1): GainNode {
    const g = this.track(this.ctx.createGain())
    g.gain.value = v
    return g
  }
  biquad(type: BiquadFilterType, frequency: number, Q = 0.7071, gain = 0): BiquadFilterNode {
    const b = this.track(this.ctx.createBiquadFilter())
    b.type = type
    b.frequency.value = frequency
    b.Q.value = Q
    b.gain.value = gain
    return b
  }
  delay(max: number, time = 0): DelayNode {
    const d = this.track(this.ctx.createDelay(max))
    d.delayTime.value = time
    return d
  }
  shaper(curve?: Float32Array, oversample: OverSampleType = 'none'): WaveShaperNode {
    const s = this.track(this.ctx.createWaveShaper())
    if (curve) s.curve = curve as Float32Array<ArrayBuffer>
    s.oversample = oversample
    return s
  }
  comp(): DynamicsCompressorNode {
    return this.track(this.ctx.createDynamicsCompressor())
  }
  panner(v = 0): StereoPannerNode {
    const p = this.track(this.ctx.createStereoPanner())
    p.pan.value = v
    return p
  }
  /** A gain that up-mixes to stereo (a mono source reaches both channels of a splitter after it). */
  stereo(): GainNode {
    const g = this.gain(1)
    g.channelCount = 2
    g.channelCountMode = 'explicit'
    g.channelInterpretation = 'speakers'
    return g
  }
  split(n = 2): ChannelSplitterNode {
    return this.track(this.ctx.createChannelSplitter(n))
  }
  merge(n = 2): ChannelMergerNode {
    return this.track(this.ctx.createChannelMerger(n))
  }
  convolver(): ConvolverNode {
    return this.track(this.ctx.createConvolver())
  }
  analyser(fftSize = 2048): AnalyserNode {
    const a = this.track(this.ctx.createAnalyser())
    a.fftSize = fftSize
    a.smoothingTimeConstant = 0.6
    return a
  }
  /** A started constant source (a param in display units, or a DC offset). */
  constant(v: number): ConstantSourceNode {
    const c = this.track(this.ctx.createConstantSource())
    c.offset.value = v
    c.start()
    this.sources.push(c)
    return c
  }
  osc(type: OscillatorType, frequency: number): OscillatorNode {
    const o = this.track(this.ctx.createOscillator())
    o.type = type
    o.frequency.value = frequency
    o.start()
    this.sources.push(o)
    return o
  }
  /** Connect in series; returns the last node. */
  chain(...nodes: AudioNode[]): AudioNode {
    for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1])
    return nodes[nodes.length - 1]
  }

  /**
   * A value in its display units driving AudioParams through affine maps (target = base + scale × value).
   * Automation schedules on the returned `param`, in the same units the knob shows.
   */
  bridge(value: number, targets: { param: AudioParam; scale: number; base?: number }[]): Ctl {
    const src = this.constant(value)
    for (const t of targets) {
      setNow(t.param, t.base ?? 0)
      if (t.scale === 1) src.connect(t.param)
      else {
        const g = this.gain(t.scale)
        src.connect(g)
        g.connect(t.param)
      }
    }
    return { set: (v, when, init) => (init ? setNow(src.offset, num(v, value)) : glide(this.ctx, src.offset, num(v, value), when)), param: src.offset }
  }

  /** A value in [lo, hi] mapped through `map` (dB → gain…) into params whose own value becomes 0. Automatable. */
  shaped(value: number, lo: number, hi: number, map: (v: number) => number, targets: AudioParam[]): Ctl {
    return this.shapedFan(value, lo, hi, [{ map, targets }])
  }

  /** One automatable value feeding several mappings (a drive that also trims the output to match). */
  shapedFan(value: number, lo: number, hi: number, outs: { map: (v: number) => number; targets: AudioParam[] }[]): Ctl {
    const n = 4096
    const half = (hi - lo) / 2
    const mid = (hi + lo) / 2
    const src = this.constant(value)
    const bias = this.constant(-mid / half)
    const scale = this.gain(1 / half)
    src.connect(scale)
    for (const o of outs) {
      const curve = new Float32Array(n)
      for (let i = 0; i < n; i++) curve[i] = o.map(lo + ((hi - lo) * i) / (n - 1))
      const sh = this.shaper(curve)
      scale.connect(sh)
      bias.connect(sh)
      for (const p of o.targets) {
        setNow(p, 0)
        sh.connect(p)
      }
    }
    return { set: (v, when, init) => (init ? setNow(src.offset, clamp(num(v, value), lo, hi)) : glide(this.ctx, src.offset, clamp(num(v, value), lo, hi), when)), param: src.offset }
  }

  /**
   * A native AudioParam set straight from the value. Without `conv` the units already match (Hz, dB, Q), so it
   * is also the automation target; with `conv` (ms → s…) it isn't automatable.
   */
  direct(param: AudioParam, conv?: (v: number) => number): Ctl {
    return {
      set: (v, when, init) => {
        const n = conv ? conv(num(v, 0)) : num(v, 0)
        if (init) setNow(param, n)
        else glide(this.ctx, param, n, when)
      },
      param: conv ? undefined : param
    }
  }

  /** Dry/wet crossfade driven by a 0–100 % mix value (linear, automatable). */
  mix(value: number, dry: GainNode, wet: GainNode): Ctl {
    return this.bridge(value, [
      { param: wet.gain, scale: 0.01, base: 0 },
      { param: dry.gain, scale: -0.01, base: 1 }
    ])
  }

  dispose(): void {
    for (const c of this.cleanups.splice(0)) {
      try {
        c()
      } catch {
        /* already gone */
      }
    }
    for (const s of this.sources) {
      try {
        s.stop()
      } catch {
        /* never started / already stopped */
      }
    }
    for (const n of this.nodes) {
      try {
        n.disconnect()
      } catch {
        /* not connected */
      }
    }
  }
}

// ─── Instances ───────────────────────────────────────────────────────────────

/** Live data an effect offers the rack's visuals (read through `dawEngine().effect(...)`). */
export interface FxExtras {
  /** Signal entering / leaving the effect. */
  inputAnalyser?: AnalyserNode
  outputAnalyser?: AnalyserNode
  /** Magnitude response (linear) at these frequencies — EQ and filter curves. */
  response?(freqs: Float32Array): Float32Array
  /** The effect's own state for its visual (gate open, IR buffer…). */
  state?(): Record<string, unknown>
}

/** What `fxRegistry.create` returns: an FxInstance plus the visual extras. */
export interface FxInstanceX extends FxInstance {
  def: FxDef
  extras?: FxExtras
}

export interface Built {
  input: AudioNode
  output: AudioNode
  ctls: Record<string, Ctl>
  meter?: () => number | undefined
  extras?: FxExtras
  dispose?: () => void
}

export type FxBuilder = (kit: Kit, params: FxParams, effect: DawEffect) => Built | Promise<Built>

/** A built-in effect: its definition (browser card, knobs, Learn) and how to build it. */
export interface FxEntry {
  def: FxDef
  build: FxBuilder
}

/**
 * Wrap a builder into an instance: defaults + saved params applied at once, an outer shell with bypass
 * (`set('bypass', true)` or `set('on', false)`; the engine itself leaves effects that are off out of the chain,
 * so a saved `on: false` doesn't bypass here), `param(key)` for automatable numbers only, and one dispose for
 * every node.
 */
export async function instantiate(ctx: BaseAudioContext, def: FxDef, effect: DawEffect, build: FxBuilder): Promise<FxInstanceX> {
  const kit = new Kit(ctx)
  const params: FxParams = { ...defaultsOf(def.params), ...(effect.params ?? {}) }
  for (const spec of def.params) params[spec.key] = sanitize(spec, params[spec.key])
  const b = await build(kit, params, effect)
  const input = kit.gain(1)
  const output = kit.gain(1)
  const wet = kit.gain(1)
  const dry = kit.gain(0)
  input.connect(b.input)
  b.output.connect(wet).connect(output)
  input.connect(dry).connect(output)
  for (const spec of def.params) b.ctls[spec.key]?.set(params[spec.key], undefined, true)
  const bypass = (on: boolean, when: number | undefined, init: boolean): void => {
    if (init) {
      setNow(wet.gain, on ? 0 : 1)
      setNow(dry.gain, on ? 1 : 0)
    } else {
      glide(ctx, wet.gain, on ? 0 : 1, when)
      glide(ctx, dry.gain, on ? 1 : 0, when)
    }
  }
  const specOf = (key: string): FxParamSpec | undefined => def.params.find((p) => p.key === key)
  return {
    def,
    input,
    output,
    extras: b.extras,
    set(key, value, when) {
      if (key === 'bypass') return bypass(bool(value), when, false)
      if (key === 'on') return bypass(!bool(value), when, false)
      const spec = specOf(key)
      b.ctls[key]?.set(spec ? sanitize(spec, value) : value, when, false)
    },
    param(key) {
      return specOf(key)?.automatable ? b.ctls[key]?.param : undefined
    },
    meter: b.meter,
    dispose() {
      b.dispose?.()
      kit.dispose()
    }
  }
}

// ─── Filter responses (curves drawn without a live instance) ─────────────────

let responseCtx: OfflineAudioContext | null = null

/** Magnitude (linear) of one biquad at `freqs`, as Web Audio computes it. */
export function biquadResponse(type: BiquadFilterType, frequency: number, Q: number, gain: number, freqs: Float32Array): Float32Array {
  responseCtx ??= new OfflineAudioContext(1, 128, 48000)
  const b = responseCtx.createBiquadFilter()
  b.type = type
  b.frequency.value = frequency
  b.Q.value = Q
  b.gain.value = gain
  const mag = new Float32Array(freqs.length)
  b.getFrequencyResponse(freqs as Float32Array<ArrayBuffer>, mag, new Float32Array(freqs.length))
  return mag
}

/** Log-spaced frequencies for drawing responses (20 Hz – 20 kHz). */
export function logFreqs(n: number, lo = 20, hi = 20000): Float32Array {
  const f = new Float32Array(n)
  for (let i = 0; i < n; i++) f[i] = lo * Math.pow(hi / lo, i / (n - 1))
  return f
}

// ─── Waveshaper curves ───────────────────────────────────────────────────────

export type Shape = 'soft' | 'hard' | 'fold' | 'asym' | 'sine' | 'crush'

export const SHAPES: { value: Shape; label: string }[] = [
  { value: 'soft', label: 'Soft' },
  { value: 'hard', label: 'Hard' },
  { value: 'fold', label: 'Fold' },
  { value: 'asym', label: 'Asym' },
  { value: 'sine', label: 'Sine' },
  { value: 'crush', label: 'Crush' }
]

/** One shaping function (input already driven). Output stays within about ±1. */
export function shapeAt(shape: string, x: number): number {
  switch (shape) {
    case 'hard':
      return clamp(x, -1, 1)
    case 'fold': {
      // Triangle wavefolder: linear inside ±1, folds back beyond.
      const t = (x + 1) / 4
      return 4 * Math.abs(t - Math.floor(t + 0.5)) - 1
    }
    case 'asym':
      // Tube-like: the positive half clips softly, the negative half later → even harmonics.
      return x >= 0 ? Math.tanh(x) : Math.tanh(0.55 * x) / Math.tanh(0.55) * 0.8
    case 'sine':
      return Math.sin((Math.PI / 2) * x)
    case 'crush': {
      const steps = 6
      return Math.round(Math.tanh(x) * steps) / steps
    }
    case 'tape':
      // Gentle, rounded saturation with a soft knee.
      return Math.tanh(x * 0.9) * 1.05 - 0.05 * Math.tanh(x * 0.9) ** 3
    case 'tube':
      return x >= 0 ? 1 - Math.exp(-x) : -(1 - Math.exp(1.4 * x)) / 1.4 * 1.15
    default:
      return Math.tanh(x)
  }
}

/** Curve over input [-range, range] (the drive is a gain before the shaper, so it can be automated). */
export function shapeCurve(shape: string, range: number, n = 8192): Float32Array {
  const c = new Float32Array(n)
  for (let i = 0; i < n; i++) c[i] = shapeAt(shape, ((i / (n - 1)) * 2 - 1) * range)
  return c
}

/** Soft ceiling for plugin outputs: untouched below 0.9, rounds off into ±1 above. */
export function safetyCurve(n = 4096): Float32Array {
  const c = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const x = ((i / (n - 1)) * 2 - 1) * 4
    const a = Math.abs(x)
    const y = a <= 0.9 ? a : 0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1)
    c[i] = Math.sign(x) * y
  }
  return c
}

// ─── Impulse responses ───────────────────────────────────────────────────────

export type Space = 'room' | 'hall' | 'plate' | 'spring' | 'cathedral'

export const SPACES: { value: Space; label: string; decay: number }[] = [
  { value: 'room', label: 'Room', decay: 0.7 },
  { value: 'hall', label: 'Hall', decay: 2.4 },
  { value: 'plate', label: 'Plate', decay: 1.8 },
  { value: 'spring', label: 'Spring', decay: 2 },
  { value: 'cathedral', label: 'Cathedral', decay: 6 }
]

/** Deterministic noise so a live mix and its export share the same IR. */
function prng(seed: number): () => number {
  let s = seed >>> 0 || 1
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return ((s >>> 0) / 4294967296) * 2 - 1
  }
}

/** Decay time of a synthetic space at a size (0–100 %; 50 = the space's own). */
export function spaceDecay(space: string, size: number): number {
  const base = SPACES.find((s) => s.value === space)?.decay ?? 1.5
  return base * Math.pow(2, (size - 50) / 35)
}

/**
 * A synthetic stereo impulse response: decorrelated noise with the space's build-up and exponential decay,
 * early reflections, and a lowpass that closes over time (air and walls eat the highs first). `damping`
 * 0–100 darkens the tail. Spring is dispersive chirps repeating along the spring.
 */
export function makeIR(ctx: BaseAudioContext, space: string, size: number, damping: number): AudioBuffer {
  const sr = ctx.sampleRate
  const decay = clamp(spaceDecay(space, size), 0.12, 12)
  const len = Math.max(1, Math.floor(Math.min(decay * 1.15 + 0.05, 13) * sr))
  const buf = ctx.createBuffer(2, len, sr)
  const cfg = {
    room: { build: 0.002, er: 14, erSpan: [0.004, 0.045], bright: 0.75, erAmp: 0.7 },
    hall: { build: 0.03, er: 18, erSpan: [0.012, 0.09], bright: 0.55, erAmp: 0.45 },
    plate: { build: 0.0015, er: 0, erSpan: [0, 0], bright: 0.95, erAmp: 0 },
    spring: { build: 0.001, er: 0, erSpan: [0, 0], bright: 0.8, erAmp: 0 },
    cathedral: { build: 0.07, er: 10, erSpan: [0.03, 0.18], bright: 0.4, erAmp: 0.35 }
  }[space as Space] ?? { build: 0.01, er: 10, erSpan: [0.01, 0.06], bright: 0.6, erAmp: 0.5 }
  const k = 6.91 / decay
  // How fast the highs die: more damping = the lowpass closes sooner.
  const close = (1 + (damping / 100) * 5) / decay
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch)
    const rnd = prng(0x51f7 + ch * 7919 + space.length * 131)
    if (space === 'spring') {
      const period = 0.028 * Math.pow(2, (size - 50) / 100)
      const chirp = 0.018
      for (let e = 0; e * period < decay * 1.1; e++) {
        const t0 = e * period + (ch ? 0.0007 : 0)
        const amp = Math.exp(-k * t0) * (e === 0 ? 0.6 : 1)
        const i0 = Math.floor(t0 * sr)
        const n = Math.floor(chirp * sr)
        for (let i = 0; i < n && i0 + i < len; i++) {
          const t = i / sr
          // Dispersion: highs arrive first, sweeping down.
          const f0 = 3200
          const f1 = 350
          const phase = 2 * Math.PI * (f0 * t - ((f0 - f1) / (2 * chirp)) * t * t)
          const w = Math.sin((Math.PI * i) / n)
          d[i0 + i] += amp * w * Math.sin(phase) * 0.6
        }
      }
      for (let i = 0; i < len; i++) d[i] += rnd() * 0.12 * Math.exp(-k * (i / sr))
    } else {
      for (let i = 0; i < len; i++) {
        const t = i / sr
        const env = (1 - Math.exp(-t / cfg.build)) * Math.exp(-k * t)
        d[i] = rnd() * env
      }
      for (let r = 0; r < cfg.er; r++) {
        const t = cfg.erSpan[0] + ((rnd() + 1) / 2) * (cfg.erSpan[1] - cfg.erSpan[0])
        const i = Math.floor(t * sr)
        if (i < len) d[i] += rnd() * cfg.erAmp * Math.exp(-k * t) * 1.6
      }
    }
    // Time-varying one-pole lowpass: bright at first, darker along the tail.
    let y = 0
    const a0 = 0.2 + cfg.bright * 0.78
    for (let i = 0; i < len; i++) {
      const t = i / sr
      const a = 0.04 + (a0 - 0.04) * Math.exp(-close * t)
      y += a * (d[i] - y)
      d[i] = y
    }
    // Fade the last few ms so the tail never clicks.
    const fade = Math.min(len, Math.floor(0.02 * sr))
    for (let i = 0; i < fade; i++) d[len - 1 - i] *= i / fade
  }
  return buf
}

/** Rough RT60-style decay envelope for drawing (0–1 at t seconds). */
export function decayEnvelope(decay: number, t: number): number {
  return Math.exp((-6.91 / Math.max(0.05, decay)) * t)
}
