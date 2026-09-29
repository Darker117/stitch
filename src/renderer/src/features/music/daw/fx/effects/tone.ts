// Tone: EQ, filter, distortion, saturation / tape, bitcrusher.
import { bool, clamp, dbToGain, fn, num, shapeCurve, SHAPES, str, type Ctl, type FxEntry, type FxParams, type FxValue } from '../dsp'
import { DIVISIONS, divisionSeconds, onBpm } from '../tempo'
import { workletNode } from '../worklets'
import type { FxParamSpec } from '../../contract'

// ─── EQ ──────────────────────────────────────────────────────────────────────

export type EqBandType = 'lowcut' | 'lowshelf' | 'peak' | 'notch' | 'highshelf' | 'highcut'

export const EQ_TYPES: { value: EqBandType; label: string }[] = [
  { value: 'lowcut', label: 'Low cut' },
  { value: 'lowshelf', label: 'Low shelf' },
  { value: 'peak', label: 'Bell' },
  { value: 'notch', label: 'Notch' },
  { value: 'highshelf', label: 'High shelf' },
  { value: 'highcut', label: 'High cut' }
]

export const EQ_BANDS: { type: EqBandType; freq: number; q: number; on: boolean }[] = [
  { type: 'lowcut', freq: 30, q: 0.71, on: false },
  { type: 'lowshelf', freq: 120, q: 0.71, on: true },
  { type: 'peak', freq: 450, q: 1, on: true },
  { type: 'peak', freq: 1800, q: 1, on: true },
  { type: 'highshelf', freq: 7000, q: 0.71, on: true },
  { type: 'highcut', freq: 18000, q: 0.71, on: false }
]

/** Web Audio type + Q for a band (cuts take Q in dB; shelves ignore it). Off = a 0 dB bell, which is exactly flat. */
export function eqBiquad(type: string, q: number, gain: number, on: boolean): { type: BiquadFilterType; Q: number; gain: number } {
  if (!on) return { type: 'peaking', Q: 1, gain: 0 }
  switch (type) {
    case 'lowcut':
      return { type: 'highpass', Q: 20 * Math.log10(Math.max(0.1, q)), gain: 0 }
    case 'highcut':
      return { type: 'lowpass', Q: 20 * Math.log10(Math.max(0.1, q)), gain: 0 }
    case 'lowshelf':
      return { type: 'lowshelf', Q: q, gain }
    case 'highshelf':
      return { type: 'highshelf', Q: q, gain }
    case 'notch':
      return { type: 'notch', Q: q, gain: 0 }
    default:
      return { type: 'peaking', Q: q, gain }
  }
}

const eqParams: FxParamSpec[] = [
  ...EQ_BANDS.flatMap((b, i): FxParamSpec[] => {
    const n = i + 1
    return [
      { key: `b${n}on`, label: `Band ${n}`, type: 'bool', default: b.on },
      { key: `b${n}type`, label: 'Type', type: 'select', default: b.type, options: EQ_TYPES },
      { key: `b${n}freq`, label: 'Freq', type: 'number', default: b.freq, min: 20, max: 20000, step: 1, unit: 'Hz', log: true, automatable: true },
      { key: `b${n}gain`, label: 'Gain', type: 'number', default: 0, min: -24, max: 24, step: 0.1, unit: 'dB', automatable: true },
      { key: `b${n}q`, label: 'Q', type: 'number', default: b.q, min: 0.1, max: 18, step: 0.01, log: true }
    ]
  }),
  { key: 'output', label: 'Output', type: 'number', default: 0, min: -24, max: 12, step: 0.1, unit: 'dB', automatable: true }
]

export const eq: FxEntry = {
  def: {
    id: 'eq',
    name: 'EQ',
    category: 'eq',
    description: 'Multi-band parametric EQ: per-band type, frequency, gain and Q — drag the curve to shape the tone.',
    learn:
      'An EQ turns frequency ranges up or down. Each numbered point on the curve is a **band**: drag it sideways to pick the **frequency**, up or down for **gain**, and scroll on it for **Q** (how wide it reaches). **Low cut** removes rumble below its frequency, **shelves** tilt everything above or below, a **bell** boosts or dips around one spot, **high cut** darkens. Cut what you don\'t want before boosting what you do.',
    params: eqParams
  },
  build(kit, p) {
    const input = kit.gain()
    const out = kit.gain()
    const outA = kit.analyser(4096)
    const filters = EQ_BANDS.map((b) => kit.biquad('peaking', b.freq, 1, 0))
    kit.chain(input, ...filters, out)
    out.connect(outA)
    const state = EQ_BANDS.map((b, i) => ({ type: str(p[`b${i + 1}type`], b.type), on: bool(p[`b${i + 1}on`], b.on), q: num(p[`b${i + 1}q`], b.q), gain: num(p[`b${i + 1}gain`], 0) }))
    const apply = (i: number, when: number | undefined, init: boolean): void => {
      const s = state[i]
      const f = filters[i]
      const bq = eqBiquad(s.type, s.q, s.gain, s.on)
      f.type = bq.type
      kit.direct(f.Q).set(bq.Q, when, init)
      kit.direct(f.gain).set(bq.gain, when, init)
    }
    const ctls: Record<string, Ctl> = { output: kit.shaped(0, -24, 12, dbToGain, [out.gain]) }
    EQ_BANDS.forEach((_, i) => {
      const n = i + 1
      const f = filters[i]
      ctls[`b${n}on`] = fn((v, w, init) => {
        state[i].on = bool(v)
        apply(i, w, init)
      })
      ctls[`b${n}type`] = fn((v, w, init) => {
        state[i].type = String(v)
        apply(i, w, init)
      })
      ctls[`b${n}q`] = fn((v, w, init) => {
        state[i].q = num(v, 1)
        apply(i, w, init)
      })
      ctls[`b${n}freq`] = kit.direct(f.frequency)
      const gainCtl = kit.direct(f.gain)
      ctls[`b${n}gain`] = {
        set: (v, w, init) => {
          state[i].gain = num(v, 0)
          const s = state[i]
          if (s.on && (s.type === 'peak' || s.type === 'lowshelf' || s.type === 'highshelf')) gainCtl.set(s.gain, w, init)
        },
        param: f.gain
      }
    })
    return {
      input,
      output: out,
      ctls,
      extras: {
        outputAnalyser: outA,
        response(freqs) {
          const total = new Float32Array(freqs.length).fill(dbToGain(0))
          const mag = new Float32Array(freqs.length)
          const ph = new Float32Array(freqs.length)
          for (const f of filters) {
            f.getFrequencyResponse(freqs as Float32Array<ArrayBuffer>, mag, ph)
            for (let k = 0; k < freqs.length; k++) total[k] *= mag[k]
          }
          const g = out.gain.value
          if (g > 0) for (let k = 0; k < freqs.length; k++) total[k] *= g
          return total
        }
      }
    }
  }
}

// ─── Filter ──────────────────────────────────────────────────────────────────

const SYNC_OPTIONS = [{ value: 'off', label: 'Free' }, ...DIVISIONS.map((d) => ({ value: d.value, label: d.label }))]
const LFO_SHAPES = [
  { value: 'sine', label: 'Sine' },
  { value: 'triangle', label: 'Triangle' },
  { value: 'square', label: 'Square' },
  { value: 'sawtooth', label: 'Saw' }
]

/** Resonance 0–100 % → the biquad's Q (cuts read it in dB, band filters as a plain Q). */
export function resonanceQ(type: string, res: number): number {
  return type === 'lowpass' || type === 'highpass' ? -3.01 + res * 0.24 : 0.5 + res * 0.3
}

/** An LFO whose rate is free (Hz) or locked to a note division of the project tempo. */
function lfoRate(kit: Parameters<FxEntry['build']>[0], osc: OscillatorNode, p: FxParams, rateKey: string, syncKey: string): { rate: Ctl; sync: Ctl } {
  let sync = str(p[syncKey], 'off')
  let hz = num(p[rateKey], 1)
  const apply = (when: number | undefined, init: boolean): void => {
    const f = sync === 'off' ? hz : 1 / divisionSeconds(sync)
    kit.direct(osc.frequency).set(f, when, init)
  }
  kit.cleanups.push(onBpm(() => sync !== 'off' && apply(undefined, false)))
  return {
    rate: {
      set: (v, w, init) => {
        hz = num(v, hz)
        apply(w, init)
      },
      param: undefined
    },
    sync: fn((v, w, init) => {
      sync = String(v)
      apply(w, init)
    })
  }
}

export const filter: FxEntry = {
  def: {
    id: 'filter',
    name: 'Filter',
    category: 'eq',
    description: 'Resonant low-pass, high-pass or band-pass filter with an LFO for sweeps and wobbles.',
    learn:
      'A filter lets part of the sound through: **low-pass** keeps the lows (darker, muffled), **high-pass** keeps the highs (thinner), **band-pass** keeps a slice in the middle. **Cutoff** is where it starts; **resonance** adds a peak right there. The **LFO** moves the cutoff up and down on its own — free in Hz or locked to the beat — for sweeps, wah and wobble bass. Automate the cutoff for build-ups.',
    params: [
      { key: 'type', label: 'Type', type: 'select', default: 'lowpass', options: [
        { value: 'lowpass', label: 'Low-pass' },
        { value: 'highpass', label: 'High-pass' },
        { value: 'bandpass', label: 'Band-pass' },
        { value: 'notch', label: 'Notch' }
      ] },
      { key: 'cutoff', label: 'Cutoff', type: 'number', default: 1200, min: 20, max: 20000, step: 1, unit: 'Hz', log: true, automatable: true },
      { key: 'resonance', label: 'Res', type: 'number', default: 20, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'slope', label: 'Slope', type: 'select', default: '12', options: [
        { value: '12', label: '12 dB' },
        { value: '24', label: '24 dB' }
      ] },
      { key: 'lfoDepth', label: 'LFO', type: 'number', default: 0, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'lfoRate', label: 'Rate', type: 'number', default: 1, min: 0.02, max: 20, step: 0.01, unit: 'Hz', log: true },
      { key: 'lfoSync', label: 'Sync', type: 'select', default: 'off', options: SYNC_OPTIONS },
      { key: 'lfoShape', label: 'Shape', type: 'select', default: 'sine', options: LFO_SHAPES },
      { key: 'mix', label: 'Mix', type: 'number', default: 100, min: 0, max: 100, step: 1, unit: '%', automatable: true }
    ]
  },
  build(kit, p) {
    const input = kit.gain()
    const output = kit.gain()
    const f1 = kit.biquad('lowpass', 0, 1)
    const f2 = kit.biquad('lowpass', 0, 1)
    const second = kit.gain(0)
    const through = kit.gain(1)
    const wet = kit.gain(1)
    const dry = kit.gain(0)
    // 24 dB: f1 → f2; 12 dB: f1 only (the second stage is skipped, not bypassed in series).
    kit.chain(input, f1)
    f1.connect(through).connect(wet)
    f1.connect(f2).connect(second).connect(wet)
    wet.connect(output)
    kit.chain(input, dry, output)
    const lfo = kit.osc('sine', 1)
    const depth = kit.gain(0)
    lfo.connect(depth)
    depth.connect(f1.detune)
    depth.connect(f2.detune)
    let type = str(p.type, 'lowpass')
    let res = num(p.resonance, 20)
    const applyType = (when: number | undefined, init: boolean): void => {
      f1.type = f2.type = type as BiquadFilterType
      kit.direct(f1.Q).set(resonanceQ(type, res), when, init)
      // In a 24 dB cascade the resonance goes on one stage only.
      kit.direct(f2.Q).set(type === 'lowpass' || type === 'highpass' ? -3.01 : 0.7071, when, init)
    }
    const r = lfoRate(kit, lfo, p, 'lfoRate', 'lfoSync')
    return {
      input,
      output,
      ctls: {
        type: fn((v, w, init) => {
          type = String(v)
          applyType(w, init)
        }),
        cutoff: kit.bridge(num(p.cutoff, 1200), [
          { param: f1.frequency, scale: 1 },
          { param: f2.frequency, scale: 1 }
        ]),
        resonance: fn((v, w, init) => {
          res = num(v, 20)
          applyType(w, init)
        }),
        slope: fn((v, w, init) => {
          const four = String(v) === '24'
          kit.direct(second.gain).set(four ? 1 : 0, w, init)
          kit.direct(through.gain).set(four ? 0 : 1, w, init)
        }),
        // Depth: 0–100 % = 0–4 octaves of sweep either way.
        lfoDepth: kit.bridge(0, [{ param: depth.gain, scale: 48 }]),
        lfoRate: r.rate,
        lfoSync: r.sync,
        lfoShape: fn((v) => {
          lfo.type = (LFO_SHAPES.some((s) => s.value === v) ? v : 'sine') as OscillatorType
        }),
        mix: kit.mix(100, dry, wet)
      },
      extras: {
        response(freqs) {
          const a = new Float32Array(freqs.length)
          const b = new Float32Array(freqs.length)
          const ph = new Float32Array(freqs.length)
          f1.getFrequencyResponse(freqs as Float32Array<ArrayBuffer>, a, ph)
          if (second.gain.value > 0.5) {
            f2.getFrequencyResponse(freqs as Float32Array<ArrayBuffer>, b, ph)
            for (let i = 0; i < a.length; i++) a[i] *= b[i]
          }
          return a
        }
      }
    }
  }
}

// ─── Distortion ──────────────────────────────────────────────────────────────

/**
 * Output trim that follows the drive, so turning it changes the character more than the loudness: a −12 dBFS
 * peak comes out about as loud as it went in.
 */
function autoGain(driveDb: number): number {
  const ref = 0.25
  return ref / Math.tanh(ref * dbToGain(driveDb))
}

/** The shaper sees ±RANGE as ±1, so up to +36 dB of drive stays on the curve. */
const RANGE = 64

export const distortion: FxEntry = {
  def: {
    id: 'distortion',
    name: 'Distortion',
    category: 'distortion',
    description: 'A comprehensive distortion / waveshaper: drive, tilt and bias into Soft, Hard, Fold, Asym, Sine or Crush curves.',
    learn:
      '**Drive** pushes the signal into a curve that bends its peaks, adding harmonics. The **shape** picks the flavour: **Soft** is warm overdrive, **Hard** is clipped fuzz, **Fold** folds peaks back for metallic tones, **Asym** bends one side more (tube-like, even harmonics), **Sine** is smooth and hollow, **Crush** steps it into lo-fi. **Tilt** chooses whether lows or highs distort more, **bias** shifts the curve for sputtery, uneven grit. Use **mix** to blend with the clean sound and **output** to match the level.',
    params: [
      { key: 'drive', label: 'Drive', type: 'number', default: 35, min: 0, max: 100, step: 0.5, unit: '%', automatable: true },
      { key: 'shape', label: 'Shape', type: 'select', default: 'soft', options: SHAPES },
      { key: 'tilt', label: 'Tilt', type: 'number', default: 0, min: -100, max: 100, step: 1, unit: '%' },
      { key: 'bias', label: 'Bias', type: 'number', default: 0, min: -100, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'tone', label: 'Tone', type: 'number', default: 16000, min: 800, max: 20000, step: 1, unit: 'Hz', log: true, automatable: true },
      { key: 'mix', label: 'Mix', type: 'number', default: 100, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'output', label: 'Output', type: 'number', default: -3, min: -24, max: 12, step: 0.1, unit: 'dB', automatable: true }
    ]
  },
  build(kit, p) {
    const input = kit.gain()
    const output = kit.gain()
    const preLow = kit.biquad('lowshelf', 800, 0.7, 0)
    const preHigh = kit.biquad('highshelf', 800, 0.7, 0)
    const pre = kit.gain(0)
    const sh = kit.shaper(shapeCurve(str(p.shape, 'soft'), RANGE, 16384), '4x')
    const dc = kit.biquad('highpass', 12, -3.01)
    const postLow = kit.biquad('lowshelf', 800, 0.7, 0)
    const postHigh = kit.biquad('highshelf', 800, 0.7, 0)
    const tone = kit.biquad('lowpass', 16000, -3.01)
    const auto = kit.gain(0)
    const out = kit.gain(0)
    const wet = kit.gain(1)
    const dry = kit.gain(0)
    kit.chain(input, preLow, preHigh, pre, sh, dc, postLow, postHigh, tone, auto, out, wet, output)
    kit.chain(input, dry, output)
    const biasSrc = kit.constant(0)
    biasSrc.connect(sh)
    const tiltCtl = (v: FxValue, w: number | undefined, init: boolean): void => {
      // Pre-emphasis before the curve, the inverse after: tilt picks which band distorts, not the tone.
      const db = (num(v, 0) / 100) * 12
      kit.direct(preLow.gain).set(-db, w, init)
      kit.direct(preHigh.gain).set(db, w, init)
      kit.direct(postLow.gain).set(db, w, init)
      kit.direct(postHigh.gain).set(-db, w, init)
    }
    return {
      input,
      output,
      ctls: {
        drive: kit.shapedFan(35, 0, 100, [
          { map: (d) => dbToGain(d * 0.36) / RANGE, targets: [pre.gain] },
          { map: (d) => autoGain(d * 0.36), targets: [auto.gain] }
        ]),
        shape: fn((v) => {
          sh.curve = shapeCurve(String(v), RANGE, 16384) as Float32Array<ArrayBuffer>
        }),
        tilt: fn(tiltCtl),
        // Bias: up to ±0.5 of full scale added before the curve.
        bias: kit.bridge(0, [{ param: biasSrc.offset, scale: 0.005 / RANGE }]),
        tone: kit.direct(tone.frequency),
        mix: kit.mix(100, dry, wet),
        output: kit.shaped(-3, -24, 12, dbToGain, [out.gain])
      }
    }
  }
}

// ─── Saturation / tape ───────────────────────────────────────────────────────

export const saturation: FxEntry = {
  def: {
    id: 'saturation',
    name: 'Saturation',
    category: 'distortion',
    description: 'Tape and tube warmth: gentle saturation, low-end bloom, softened highs and a touch of wow and flutter.',
    learn:
      'Saturation is distortion you mostly feel rather than hear: it thickens, glues and warms. **Mode** picks the character — **Tape** rounds off transients and highs, **Tube** adds sweet even harmonics, **Warm** is the gentlest. **Drive** sets how hard it works, **warmth** adds low-end bloom, **tone** softens the top, and **flutter** adds the slow pitch wobble of an old tape machine.',
    params: [
      { key: 'mode', label: 'Mode', type: 'select', default: 'tape', options: [
        { value: 'tape', label: 'Tape' },
        { value: 'tube', label: 'Tube' },
        { value: 'soft', label: 'Warm' }
      ] },
      { key: 'drive', label: 'Drive', type: 'number', default: 30, min: 0, max: 100, step: 0.5, unit: '%', automatable: true },
      { key: 'warmth', label: 'Warmth', type: 'number', default: 30, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'tone', label: 'Tone', type: 'number', default: 12000, min: 2000, max: 20000, step: 1, unit: 'Hz', log: true, automatable: true },
      { key: 'flutter', label: 'Flutter', type: 'number', default: 10, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'mix', label: 'Mix', type: 'number', default: 100, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'output', label: 'Output', type: 'number', default: 0, min: -24, max: 12, step: 0.1, unit: 'dB', automatable: true }
    ]
  },
  build(kit, p) {
    const input = kit.gain()
    const output = kit.gain()
    const warm = kit.biquad('lowshelf', 110, 0.7, 0)
    const emph = kit.biquad('highshelf', 3500, 0.7, 4)
    const pre = kit.gain(0)
    const sh = kit.shaper(shapeCurve(str(p.mode, 'tape'), 16, 8192), '2x')
    const deemph = kit.biquad('highshelf', 3500, 0.7, -4)
    const tone = kit.biquad('lowpass', 12000, -3.01)
    const wow = kit.delay(0.05, 0.006)
    const lfoSlow = kit.osc('sine', 0.7)
    const lfoFast = kit.osc('triangle', 9.5)
    const slowDepth = kit.gain(0)
    const fastDepth = kit.gain(0)
    lfoSlow.connect(slowDepth).connect(wow.delayTime)
    lfoFast.connect(fastDepth).connect(wow.delayTime)
    const auto = kit.gain(0)
    const out = kit.gain(0)
    const wet = kit.gain(1)
    const dry = kit.gain(0)
    const dryDelay = kit.delay(0.05, 0.006)
    kit.chain(input, warm, emph, pre, sh, deemph, tone, wow, auto, out, wet, output)
    kit.chain(input, dryDelay, dry, output)
    return {
      input,
      output,
      ctls: {
        mode: fn((v) => {
          sh.curve = shapeCurve(String(v), 16, 8192) as Float32Array<ArrayBuffer>
        }),
        // 0–100 % → +0…+24 dB into a curve that spans ±16; the output is trimmed so the level stays close.
        drive: kit.shapedFan(30, 0, 100, [
          { map: (d) => dbToGain(d * 0.24) / 16, targets: [pre.gain] },
          { map: (d) => autoGain(d * 0.24), targets: [auto.gain] }
        ]),
        warmth: fn((v, w, init) => kit.direct(warm.gain).set((num(v, 30) / 100) * 6, w, init)),
        tone: kit.direct(tone.frequency),
        flutter: fn((v, w, init) => {
          const f = num(v, 10) / 100
          kit.direct(slowDepth.gain).set(f * 0.0009, w, init)
          kit.direct(fastDepth.gain).set(f * 0.00008, w, init)
        }),
        mix: kit.mix(100, dry, wet),
        output: kit.shaped(0, -24, 12, (db) => dbToGain(db) * 0.9, [out.gain])
      }
    }
  }
}

// ─── Bitcrusher ──────────────────────────────────────────────────────────────

export const bitcrusher: FxEntry = {
  def: {
    id: 'bitcrusher',
    name: 'Bitcrusher',
    category: 'distortion',
    description: 'Lo-fi digital grit: fewer bits and a lower sample rate for crunchy, aliased textures.',
    learn:
      'A bitcrusher makes audio sound like old digital gear. **Bits** sets how many loudness steps there are — fewer bits add hiss and grit. **Downsample** holds each sample longer, like a lower sample rate: highs turn into metallic, aliased tones. **Tone** tames the fizz, **mix** blends it with the clean sound.',
    params: [
      { key: 'bits', label: 'Bits', type: 'number', default: 8, min: 1, max: 16, step: 0.1, automatable: true },
      { key: 'downsample', label: 'Rate', type: 'number', default: 4, min: 1, max: 50, step: 0.1, unit: '×', log: true, automatable: true },
      { key: 'tone', label: 'Tone', type: 'number', default: 24000, min: 500, max: 24000, step: 1, unit: 'Hz', log: true, automatable: true },
      { key: 'mix', label: 'Mix', type: 'number', default: 100, min: 0, max: 100, step: 1, unit: '%', automatable: true }
    ]
  },
  async build(kit, p) {
    const input = kit.gain()
    const output = kit.gain()
    // Tone at its top (24 kHz) is at or past Nyquist: the lowpass opens fully and the steps stay sharp.
    const tone = kit.biquad('lowpass', 24000, -3.01)
    const wet = kit.gain(1)
    const dry = kit.gain(0)
    kit.chain(input, dry, output)
    const node = await workletNode(kit.ctx, 'stitch-crusher', { bits: num(p.bits, 8), downsample: num(p.downsample, 4) })
    const ctls: Record<string, Ctl> = { tone: kit.direct(tone.frequency), mix: kit.mix(100, dry, wet) }
    if (node) {
      kit.track(node)
      kit.cleanups.push(() => node.port.postMessage('stop'))
      kit.chain(input, node, tone, wet, output)
      for (const k of ['bits', 'downsample']) {
        const prm = node.parameters.get(k)!
        ctls[k] = { ...kit.direct(prm), param: prm }
      }
    } else {
      // Without worklets: quantize only (a staircase curve).
      const sh = kit.shaper()
      const draw = (bits: number): void => {
        const n = 16384
        const levels = Math.pow(2, clamp(bits, 1, 16)) / 2
        const c = new Float32Array(n)
        for (let i = 0; i < n; i++) c[i] = Math.round(((i / (n - 1)) * 2 - 1) * levels) / levels
        sh.curve = c
      }
      draw(num(p.bits, 8))
      kit.chain(input, sh, tone, wet, output)
      ctls.bits = fn((v) => draw(num(v, 8)))
    }
    return { input, output, ctls }
  }
}
