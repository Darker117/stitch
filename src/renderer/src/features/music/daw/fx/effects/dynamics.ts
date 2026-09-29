// Dynamics: compressor, gate, limiter.
import { dbToGain, fn, num, type Built, type Ctl, type FxBuilder, type FxEntry } from '../dsp'
import { workletNode } from '../worklets'

/** Chromium's DynamicsCompressorNode looks ahead 6 ms: the dry path of a parallel mix waits as long. */
export const COMPRESSOR_LATENCY = 0.006

export const compressor: FxEntry = {
  def: {
    id: 'compressor',
    name: 'Compressor',
    category: 'dynamics',
    description: 'Classic dynamics compressor: threshold, ratio and knee set how hard peaks are squeezed; attack and release shape the punch.',
    learn:
      'A compressor turns loud moments down so the track sits steadier in the mix. Anything above the **threshold** is reduced by the **ratio** (4:1 = 4 dB over becomes 1 dB over). The **knee** softens the change around the threshold. **Attack** is how fast it grabs a peak (slower lets the hit through for punch), **release** how fast it lets go. **Makeup** turns the result back up; **mix** blends in the untouched signal (parallel compression). The meter shows how much it is turning down right now.',
    params: [
      { key: 'threshold', label: 'Thresh', type: 'number', default: -18, min: -60, max: 0, step: 0.5, unit: 'dB', automatable: true },
      { key: 'ratio', label: 'Ratio', type: 'number', default: 4, min: 1, max: 20, step: 0.1, unit: ':1', log: true, automatable: true },
      { key: 'knee', label: 'Knee', type: 'number', default: 6, min: 0, max: 40, step: 0.5, unit: 'dB' },
      { key: 'attack', label: 'Attack', type: 'number', default: 10, min: 0.1, max: 200, step: 0.1, unit: 'ms', log: true },
      { key: 'release', label: 'Release', type: 'number', default: 150, min: 10, max: 1000, step: 1, unit: 'ms', log: true },
      { key: 'makeup', label: 'Makeup', type: 'number', default: 0, min: -12, max: 24, step: 0.5, unit: 'dB', automatable: true },
      { key: 'mix', label: 'Mix', type: 'number', default: 100, min: 0, max: 100, step: 1, unit: '%', automatable: true }
    ]
  },
  build(kit) {
    const input = kit.gain()
    const output = kit.gain()
    const inA = kit.analyser(1024)
    const outA = kit.analyser(1024)
    const comp = kit.comp()
    const makeup = kit.gain()
    const wet = kit.gain(1)
    const dry = kit.gain(0)
    const dryDelay = kit.delay(0.05, COMPRESSOR_LATENCY)
    input.connect(inA)
    kit.chain(input, comp, makeup, wet, output)
    kit.chain(input, dryDelay, dry, output)
    output.connect(outA)
    return {
      input,
      output,
      ctls: {
        threshold: kit.direct(comp.threshold),
        ratio: kit.direct(comp.ratio),
        knee: kit.direct(comp.knee),
        attack: kit.direct(comp.attack, (ms) => ms / 1000),
        release: kit.direct(comp.release, (ms) => ms / 1000),
        makeup: kit.shaped(0, -12, 24, dbToGain, [makeup.gain]),
        mix: kit.mix(100, dry, wet)
      },
      meter: () => comp.reduction,
      extras: { inputAnalyser: inA, outputAnalyser: outA, state: () => ({ reduction: comp.reduction }) }
    }
  }
}

/** Soft-knee static curve (dB in → dB out) for drawing, matching the compressor's knee above the threshold. */
export function compressorCurve(x: number, threshold: number, ratio: number, knee: number): number {
  const lo = threshold
  const hi = threshold + knee
  if (x <= lo) return x
  if (knee > 0 && x < hi) {
    // Quadratic blend between slope 1 and 1/ratio across [threshold, threshold + knee].
    const d = x - lo
    return x + ((1 / ratio - 1) * d * d) / (2 * knee)
  }
  const atHi = knee > 0 ? hi + ((1 / ratio - 1) * knee) / 2 : lo
  return atHi + (x - hi) / ratio
}

/** A worklet-backed meter: the processor posts gain reduction ~30× a second. */
function portMeter(node: AudioWorkletNode): { meter: () => number; state: () => Record<string, unknown>; stop: () => void } {
  let gr = 0
  let open: boolean | undefined
  node.port.onmessage = (e: MessageEvent<{ gr: number; open?: boolean }>) => {
    gr = e.data.gr
    open = e.data.open
  }
  return {
    meter: () => gr,
    state: () => ({ reduction: gr, open }),
    stop: () => {
      node.port.postMessage('stop')
      node.port.onmessage = null
    }
  }
}

/** Worklet param straight from the value (the processor's params are in the knob's units). */
function wparam(node: AudioWorkletNode, name: string, ctx: BaseAudioContext): Ctl {
  const p = node.parameters.get(name)
  return {
    set: (v, when, init) => {
      if (!p) return
      const n = num(v, p.defaultValue)
      if (init) {
        p.cancelScheduledValues(0)
        p.value = n
      } else p.setTargetAtTime(n, Math.max(when ?? 0, ctx.currentTime), 0.01)
    },
    param: p
  }
}

export const gate: FxEntry = {
  def: {
    id: 'gate',
    name: 'Gate',
    category: 'dynamics',
    description: 'Noise gate: silences the signal below the threshold — clean up hiss, bleed and room noise between hits.',
    learn:
      'A gate opens when the signal gets louder than the **threshold** and closes when it falls back, cutting the noise, hum or bleed between notes. **Floor** is how quiet it gets when closed (all the way down = silence). **Attack** is how fast it opens, **hold** keeps it open a moment after the signal drops, **release** is how gently it closes. Great on drums, noisy guitars and vocals.',
    params: [
      { key: 'threshold', label: 'Thresh', type: 'number', default: -45, min: -100, max: 0, step: 0.5, unit: 'dB', automatable: true },
      { key: 'floor', label: 'Floor', type: 'number', default: -80, min: -100, max: 0, step: 0.5, unit: 'dB', automatable: true },
      { key: 'attack', label: 'Attack', type: 'number', default: 0.5, min: 0.05, max: 100, step: 0.05, unit: 'ms', log: true },
      { key: 'hold', label: 'Hold', type: 'number', default: 40, min: 0, max: 1000, step: 1, unit: 'ms' },
      { key: 'release', label: 'Release', type: 'number', default: 150, min: 5, max: 3000, step: 1, unit: 'ms', log: true }
    ]
  },
  async build(kit, p) {
    const { ctx } = kit
    const input = kit.gain()
    const output = kit.gain()
    const inA = kit.analyser(1024)
    input.connect(inA)
    const node = await workletNode(ctx, 'stitch-gate', {
      threshold: num(p.threshold, -45),
      floor: num(p.floor, -80),
      attack: num(p.attack, 0.5),
      hold: num(p.hold, 40),
      release: num(p.release, 150)
    })
    if (node) {
      kit.track(node)
      const m = portMeter(node)
      kit.cleanups.push(m.stop)
      kit.chain(input, node, output)
      return {
        input,
        output,
        ctls: Object.fromEntries(['threshold', 'floor', 'attack', 'hold', 'release'].map((k) => [k, wparam(node, k, ctx)])),
        meter: m.meter,
        extras: { inputAnalyser: inA, state: m.state }
      }
    }
    return nativeGate(kit, input, output, inA, p)
  }
}

/**
 * Without worklets: an envelope follower (rectifier → lowpass) through a threshold curve drives the VCA.
 * No hold and one shared attack/release time, but it gates.
 */
function nativeGate(kit: Parameters<FxBuilder>[0], input: GainNode, output: GainNode, inA: AnalyserNode, p: Record<string, unknown>): Built {
  const rect = kit.shaper(new Float32Array([1, 0, 1]))
  const env = kit.biquad('lowpass', 30, -3.01)
  const curveShaper = kit.shaper()
  const smooth = kit.biquad('lowpass', 25, -3.01)
  const vca = kit.gain(0)
  let threshold = num(p.threshold as number, -45)
  let floor = num(p.floor as number, -80)
  const draw = (): void => {
    const n = 2048
    const c = new Float32Array(n)
    const t = dbToGain(threshold) * 0.6
    const f = dbToGain(floor)
    for (let i = 0; i < n; i++) {
      const x = Math.abs((i / (n - 1)) * 2 - 1)
      c[i] = x >= t ? 1 : f
    }
    curveShaper.curve = c
  }
  draw()
  kit.chain(input, rect, env, curveShaper, smooth)
  smooth.connect(vca.gain)
  kit.chain(input, vca, output)
  const smoothing = kit.direct(smooth.frequency)
  return {
    input,
    output,
    ctls: {
      threshold: fn((v) => {
        threshold = num(v, threshold)
        draw()
      }),
      floor: fn((v) => {
        floor = num(v, floor)
        draw()
      }),
      release: fn((v, when, init) => smoothing.set(Math.min(200, (1000 / Math.max(5, num(v, 150))) * 4), when, init))
    },
    extras: { inputAnalyser: inA }
  }
}

export const limiter: FxEntry = {
  def: {
    id: 'limiter',
    name: 'Limiter',
    category: 'dynamics',
    description: 'Brickwall limiter: pushes loudness up while no peak ever passes the ceiling.',
    learn:
      'A limiter is a very fast, very strong compressor with a hard **ceiling**: nothing gets louder than it. Turn up **gain** to make the track louder — the limiter catches the peaks (it looks a few milliseconds ahead so it never clips). **Release** is how quickly it recovers; short is louder but can pump or distort. Put it last on the master.',
    params: [
      { key: 'gain', label: 'Gain', type: 'number', default: 0, min: 0, max: 24, step: 0.1, unit: 'dB', automatable: true },
      { key: 'ceiling', label: 'Ceiling', type: 'number', default: -1, min: -12, max: 0, step: 0.1, unit: 'dB', automatable: true },
      { key: 'release', label: 'Release', type: 'number', default: 60, min: 1, max: 1000, step: 1, unit: 'ms', log: true }
    ]
  },
  async build(kit, p) {
    const { ctx } = kit
    const input = kit.gain()
    const output = kit.gain()
    const inA = kit.analyser(1024)
    const outA = kit.analyser(1024)
    input.connect(inA)
    output.connect(outA)
    const node = await workletNode(ctx, 'stitch-limiter', { gain: num(p.gain, 0), ceiling: num(p.ceiling, -1), release: num(p.release, 60) })
    if (node) {
      kit.track(node)
      const m = portMeter(node)
      kit.cleanups.push(m.stop)
      kit.chain(input, node, output)
      return {
        input,
        output,
        ctls: { gain: wparam(node, 'gain', ctx), ceiling: wparam(node, 'ceiling', ctx), release: wparam(node, 'release', ctx) },
        meter: m.meter,
        extras: { inputAnalyser: inA, outputAnalyser: outA, state: m.state }
      }
    }
    // Fallback: a hard-knee compressor plus a clip at the ceiling.
    const pre = kit.gain()
    const comp = kit.comp()
    comp.knee.value = 0
    comp.ratio.value = 20
    comp.attack.value = 0.001
    // The shaper sees ±2 as ±1, so peaks up to +6 dB over full scale still reach the clip.
    const half = kit.gain(0.5)
    const clip = kit.shaper()
    let ceiling = num(p.ceiling, -1)
    const drawClip = (): void => {
      const c = dbToGain(ceiling)
      const n = 2049
      const curve = new Float32Array(n)
      for (let i = 0; i < n; i++) curve[i] = Math.max(-c, Math.min(c, ((i / (n - 1)) * 2 - 1) * 2))
      clip.curve = curve
    }
    kit.chain(input, pre, comp, half, clip, output)
    drawClip()
    return {
      input,
      output,
      ctls: {
        gain: kit.shaped(0, 0, 24, dbToGain, [pre.gain]),
        ceiling: fn((v, when, init) => {
          ceiling = num(v, -1)
          kit.direct(comp.threshold).set(ceiling - 0.5, when, init)
          drawClip()
        }),
        release: kit.direct(comp.release, (ms) => ms / 1000)
      },
      meter: () => comp.reduction,
      extras: { inputAnalyser: inA, outputAnalyser: outA }
    }
  }
}
