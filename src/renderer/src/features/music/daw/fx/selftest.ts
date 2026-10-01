// Numeric self-test for the DAW's effects and instruments: renders test signals through each one with an
// OfflineAudioContext and checks the result (a compressor narrows the level difference, a gate silences
// below its threshold, a delay repeats at its time, an EQ lifts its band…), plus AI plugins' code nodes in the
// stitch-dsp worklet and built-in effects used as blocks. Dev only — run it in the app:
//   STITCH_DEBUG_JS="import('/src/features/music/daw/fx/selftest.ts').then(m => m.runFxSelfTest()).then(r => JSON.stringify(r))"
// or, in a dev-mode build once the DAW has loaded, `await __dawFx.selfTest()`.
import type { DawEffect, DawInstrument, DawPlugin } from '@shared/music'
import { COMPRESSOR_LATENCY } from './effects/dynamics'
import { checkDesign, createPlugin, renderDesign, startDesign, testDesign, type PluginDesign, type PluginState } from './plugins'
import { dbToGain, gainToDb, type FxInstanceX } from './dsp'
import { fxRegistry, instruments } from './registry'
import { projectBpm } from './tempo'
import { ensureDspWorklet, ensureWorklets } from './worklets'

const SR = 48000

export interface TestResult {
  name: string
  ok: boolean
  detail: string
}

type Signal = (t: number, ch: number) => number

function rms(buf: AudioBuffer, ch: number, t0: number, t1: number): number {
  const d = buf.getChannelData(Math.min(ch, buf.numberOfChannels - 1))
  const a = Math.floor(t0 * buf.sampleRate)
  const b = Math.min(d.length, Math.floor(t1 * buf.sampleRate))
  let s = 0
  for (let i = a; i < b; i++) s += d[i] * d[i]
  return Math.sqrt(s / Math.max(1, b - a))
}

function peak(buf: AudioBuffer, t0 = 0, t1 = buf.duration): { value: number; at: number } {
  let value = 0
  let at = 0
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const d = buf.getChannelData(ch)
    for (let i = Math.floor(t0 * buf.sampleRate); i < Math.min(d.length, t1 * buf.sampleRate); i++) {
      const v = Math.abs(d[i])
      if (v > value) {
        value = v
        at = i / buf.sampleRate
      }
    }
  }
  return { value, at }
}

/** Frequency from upward zero crossings (clean periodic signals). */
function pitchOf(buf: AudioBuffer, t0: number, t1: number): number {
  const d = buf.getChannelData(0)
  let n = 0
  let first = -1
  let last = -1
  for (let i = Math.floor(t0 * buf.sampleRate) + 1; i < Math.floor(t1 * buf.sampleRate); i++) {
    if (d[i - 1] < 0 && d[i] >= 0) {
      if (first < 0) first = i
      last = i
      n++
    }
  }
  return n > 1 ? ((n - 1) * buf.sampleRate) / (last - first) : 0
}

const db = (x: number): string => `${gainToDb(x).toFixed(1)} dB`

async function renderFx(type: string, params: DawEffect['params'], signal: Signal, seconds: number, channels = 2): Promise<{ out: AudioBuffer; inst: FxInstanceX }> {
  const ctx = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR)
  const src = ctx.createBuffer(channels, Math.ceil(seconds * SR), SR)
  for (let ch = 0; ch < channels; ch++) {
    const d = src.getChannelData(ch)
    for (let i = 0; i < d.length; i++) d[i] = signal(i / SR, ch)
  }
  const inst = (await fxRegistry.create(ctx, { id: 'test', type, on: true, params })) as FxInstanceX
  const s = ctx.createBufferSource()
  s.buffer = src
  s.connect(inst.input)
  inst.output.connect(ctx.destination)
  s.start(0)
  const out = await ctx.startRendering()
  return { out, inst }
}

const sine = (f: number, amp: number): Signal => (t) => amp * Math.sin(2 * Math.PI * f * t)
const impulseAt = (at: number): Signal => (t) => (Math.abs(t - at) < 0.5 / SR ? 1 : 0)
let seed = 12345
const white = (amp: number): Signal => () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  return amp * ((seed / 0x7fffffff) * 2 - 1)
}

async function test(name: string, fn: () => Promise<{ ok: boolean; detail: string }>): Promise<TestResult> {
  try {
    const r = await fn()
    return { name, ...r }
  } catch (err) {
    return { name, ok: false, detail: `threw: ${err instanceof Error ? err.message : String(err)}` }
  }
}

export async function runFxSelfTest(): Promise<{ worklets: boolean; passed: number; failed: number; results: TestResult[] }> {
  const worklets = await ensureWorklets(new OfflineAudioContext(1, 128, SR))
  const results: TestResult[] = []
  const add = async (name: string, fn: () => Promise<{ ok: boolean; detail: string }>): Promise<void> => {
    results.push(await test(name, fn))
  }

  await add('compressor narrows a 27 dB jump', async () => {
    const sig: Signal = (t) => (t < 0.5 ? dbToGain(-30) : dbToGain(-3)) * Math.sin(2 * Math.PI * 440 * t)
    const { out, inst } = await renderFx('compressor', { threshold: -24, ratio: 8, knee: 0, attack: 1, release: 50 }, sig, 1)
    const quiet = rms(out, 0, 0.2, 0.45)
    const loud = rms(out, 0, 0.7, 0.95)
    const diff = gainToDb(loud) - gainToDb(quiet)
    const gr = inst.meter?.() ?? 0
    return { ok: diff < 12 && gr < -6, detail: `in Δ 27.0 dB → out Δ ${diff.toFixed(1)} dB, gain reduction ${gr.toFixed(1)} dB` }
  })

  await add('compressor latency matches the dry path', async () => {
    const { out } = await renderFx('compressor', { threshold: 0, ratio: 1, mix: 100 }, impulseAt(0.1), 0.3)
    const p = peak(out)
    const lag = p.at - 0.1
    return { ok: Math.abs(lag - COMPRESSOR_LATENCY) < 0.0006, detail: `wet peak ${(lag * 1000).toFixed(2)} ms after the input (dry delay ${COMPRESSOR_LATENCY * 1000} ms)` }
  })

  await add('gate silences below the threshold', async () => {
    const noise = white(dbToGain(-60))
    const sig: Signal = (t, ch) => (t >= 0.5 && t < 1 ? dbToGain(-10) * Math.sin(2 * Math.PI * 220 * t) : noise(t, ch))
    const { out } = await renderFx('gate', { threshold: -40, floor: -100, attack: 0.5, hold: 10, release: 20 }, sig, 1.5)
    const before = rms(out, 0, 0.1, 0.45)
    const open = rms(out, 0, 0.6, 0.95)
    const after = rms(out, 0, 1.2, 1.45)
    const ref = dbToGain(-10) / Math.SQRT2
    return {
      ok: gainToDb(before) < -90 && Math.abs(gainToDb(open) - gainToDb(ref)) < 1 && gainToDb(after) < -90,
      detail: `noise −60 dB → ${db(before)} (closed), tone ${db(ref)} → ${db(open)} (open), tail → ${db(after)}${worklets ? '' : ' [native fallback]'}`
    }
  })

  await add('delay repeats at 250 ms with 50 % feedback', async () => {
    const { out } = await renderFx('delay', { mode: 'time', time: 250, feedback: 50, mix: 100, tone: 20000 }, impulseAt(0.1), 1)
    const e1 = peak(out, 0.3, 0.4)
    const e2 = peak(out, 0.55, 0.65)
    const ratio = e2.value / e1.value
    return { ok: Math.abs(e1.at - 0.35) < 0.002 && Math.abs(e2.at - 0.6) < 0.002 && Math.abs(ratio - 0.5) < 0.08, detail: `echoes at ${(e1.at * 1000).toFixed(1)} ms and ${(e2.at * 1000).toFixed(1)} ms (input at 100 ms), second/first = ${ratio.toFixed(2)}` }
  })

  await add('delay synced to the tempo', async () => {
    const { out, inst } = await renderFx('delay', { mode: 'tempo', division: '1/4', feedback: 0, mix: 100, tone: 20000 }, impulseAt(0.05), 1)
    const secs = (inst.extras?.state?.() as { seconds: number }).seconds
    const e = peak(out, 0.06, 1)
    return { ok: Math.abs(e.at - 0.05 - secs) < 0.002, detail: `1/4 at the project tempo = ${(secs * 1000).toFixed(0)} ms; echo after ${((e.at - 0.05) * 1000).toFixed(1)} ms` }
  })

  await add('delay ping-pong alternates sides on the beat', async () => {
    const { out } = await renderFx('delay', { mode: 'time', time: 200, feedback: 60, mix: 100, tone: 20000, pingpong: true }, impulseAt(0.05), 1.2)
    const side = (ch: number, t0: number, t1: number): { value: number; at: number } => {
      const d = out.getChannelData(ch)
      let value = 0
      let at = 0
      for (let i = Math.floor(t0 * SR); i < t1 * SR; i++) if (Math.abs(d[i]) > value) [value, at] = [Math.abs(d[i]), i / SR]
      return { value, at }
    }
    const l1 = side(0, 0.2, 0.3)
    const r1 = side(1, 0.4, 0.5)
    const l2 = side(0, 0.6, 0.7)
    const r2 = side(1, 0.8, 0.9)
    const lWrong = side(0, 0.4, 0.5).value
    const rWrong = side(1, 0.2, 0.3).value
    const times = [l1, r1, l2, r2].map((e) => Math.round((e.at - 0.05) * 1000))
    const ok = times.join() === '200,400,600,800' && lWrong < l1.value * 0.01 && rWrong < r1.value * 0.01 && Math.abs(r1.value / l1.value - 0.6) < 0.05
    return { ok, detail: `L ${times[0]} ms, R ${times[1]} ms, L ${times[2]} ms, R ${times[3]} ms; levels ${[l1, r1, l2, r2].map((e) => e.value.toFixed(3)).join(' / ')}` }
  })

  await add('EQ bell lifts its band', async () => {
    const p = { b3on: true, b3type: 'peak', b3freq: 1000, b3gain: 12, b3q: 2 }
    const at1k = await renderFx('eq', p, sine(1000, 0.1), 0.5)
    const at100 = await renderFx('eq', p, sine(100, 0.1), 0.5)
    const g1k = gainToDb(rms(at1k.out, 0, 0.2, 0.45) / (0.1 / Math.SQRT2))
    const g100 = gainToDb(rms(at100.out, 0, 0.2, 0.45) / (0.1 / Math.SQRT2))
    const resp = at1k.inst.extras?.response?.(new Float32Array([100, 1000])) ?? new Float32Array(2)
    return { ok: Math.abs(g1k - 12) < 0.5 && Math.abs(g100) < 0.5 && Math.abs(gainToDb(resp[1]) - 12) < 0.3, detail: `1 kHz ${g1k.toFixed(2)} dB, 100 Hz ${g100.toFixed(2)} dB; drawn curve 1 kHz ${gainToDb(resp[1]).toFixed(2)} dB, 100 Hz ${gainToDb(resp[0]).toFixed(2)} dB` }
  })

  await add('EQ low cut removes rumble', async () => {
    const r = await renderFx('eq', { b1on: true, b1type: 'lowcut', b1freq: 200, b1q: 0.71 }, sine(40, 0.1), 0.5)
    const g = gainToDb(rms(r.out, 0, 0.2, 0.45) / (0.1 / Math.SQRT2))
    return { ok: g < -20, detail: `40 Hz through a 200 Hz low cut: ${g.toFixed(1)} dB` }
  })

  await add('filter low-pass (24 dB)', async () => {
    const lo = await renderFx('filter', { type: 'lowpass', cutoff: 500, resonance: 0, slope: '24' }, sine(100, 0.2), 0.5)
    const hi = await renderFx('filter', { type: 'lowpass', cutoff: 500, resonance: 0, slope: '24' }, sine(5000, 0.2), 0.5)
    const gLo = gainToDb(rms(lo.out, 0, 0.2, 0.45) / (0.2 / Math.SQRT2))
    const gHi = gainToDb(rms(hi.out, 0, 0.2, 0.45) / (0.2 / Math.SQRT2))
    return { ok: Math.abs(gLo) < 1 && gHi < -60, detail: `100 Hz ${gLo.toFixed(2)} dB, 5 kHz ${gHi.toFixed(1)} dB` }
  })

  await add('filter LFO sweeps', async () => {
    const r = await renderFx('filter', { type: 'lowpass', cutoff: 800, resonance: 0, lfoDepth: 100, lfoRate: 2 }, white(0.3), 2)
    const w: number[] = []
    for (let t = 0.2; t < 1.9; t += 0.05) w.push(gainToDb(rms(r.out, 0, t, t + 0.05)))
    const spread = Math.max(...w) - Math.min(...w)
    return { ok: spread > 6, detail: `output level swings ${spread.toFixed(1)} dB with the LFO on noise` }
  })

  await add('distortion clips (hard, drive 80)', async () => {
    const r = await renderFx('distortion', { drive: 80, shape: 'hard', output: 0, tone: 20000 }, sine(220, 0.5), 0.5)
    const pk = peak(r.out, 0.2, 0.45).value
    const crest = pk / rms(r.out, 0, 0.2, 0.45)
    return { ok: crest < 1.2, detail: `crest factor ${crest.toFixed(3)} (a sine is 1.414, a square 1.0)` }
  })

  await add('distortion shapes differ', async () => {
    const out: string[] = []
    const crest: number[] = []
    for (const shape of ['soft', 'fold', 'asym', 'sine', 'crush']) {
      const r = await renderFx('distortion', { drive: 60, shape, output: 0, tone: 20000 }, sine(220, 0.5), 0.3)
      const c = peak(r.out, 0.1, 0.28).value / rms(r.out, 0, 0.1, 0.28)
      crest.push(c)
      out.push(`${shape} ${c.toFixed(2)}`)
    }
    return { ok: new Set(crest.map((c) => c.toFixed(2))).size >= 4 && crest.every((c) => Number.isFinite(c) && c > 0), detail: `crest factors: ${out.join(', ')}` }
  })

  await add('distortion mix 0 = dry', async () => {
    const r = await renderFx('distortion', { drive: 90, shape: 'hard', mix: 0 }, sine(220, 0.5), 0.3)
    const g = gainToDb(rms(r.out, 0, 0.1, 0.28) / (0.5 / Math.SQRT2))
    return { ok: Math.abs(g) < 0.1, detail: `level vs input ${g.toFixed(3)} dB` }
  })

  await add('saturation warms without blowing up', async () => {
    const r = await renderFx('saturation', { drive: 60, mode: 'tape', flutter: 0 }, sine(220, 0.5), 0.4)
    const g = gainToDb(rms(r.out, 0, 0.1, 0.38) / (0.5 / Math.SQRT2))
    const crest = peak(r.out, 0.1, 0.38).value / rms(r.out, 0, 0.1, 0.38)
    return { ok: Math.abs(g) < 6 && crest < 1.41, detail: `level ${g.toFixed(1)} dB, crest ${crest.toFixed(3)}` }
  })

  await add('bitcrusher quantizes and holds', async () => {
    const r = await renderFx('bitcrusher', { bits: 3, downsample: 8, mix: 100, tone: 24000 }, sine(110, 0.9), 0.3)
    const d = r.out.getChannelData(0).subarray(Math.floor(0.1 * SR), Math.floor(0.25 * SR))
    const distinct = new Set(Array.from(d, (x) => x.toFixed(4))).size
    let runs = 0
    let changes = 0
    for (let i = 1; i < d.length; i++) if (d[i] !== d[i - 1]) changes++
    runs = d.length / Math.max(1, changes)
    return { ok: distinct <= 9 && (!worklets || runs >= 7.5), detail: `${distinct} distinct levels (3 bits), average run ${runs.toFixed(1)} samples${worklets ? '' : ' [native fallback: no hold]'}` }
  })

  await add('limiter holds the ceiling', async () => {
    const r = await renderFx('limiter', { gain: 6, ceiling: -1, release: 50 }, sine(100, 1), 0.6)
    const pk = peak(r.out, 0.02, 0.6).value
    const lvl = rms(r.out, 0, 0.3, 0.55)
    return { ok: pk <= dbToGain(-1) + 1e-4 && gainToDb(lvl) > -8, detail: `0 dBFS sine +6 dB → peak ${db(pk)} (ceiling −1 dB), level ${db(lvl)}${worklets ? '' : ' [native fallback]'}` }
  })

  await add('reverb tail decays', async () => {
    const r = await renderFx('reverb', { size: 70, mix: 100, predelay: 0 }, impulseAt(0.01), 3)
    const early = rms(r.out, 0, 0.1, 0.3)
    const late = rms(r.out, 0, 2.0, 2.2)
    const lr = rms(r.out, 1, 0.1, 0.3)
    return { ok: early > 1e-3 && late < early * 0.3 && lr > 1e-3, detail: `tail ${db(early)} at 0.1–0.3 s → ${db(late)} at 2.0–2.2 s; right channel ${db(lr)}` }
  })

  await add('reverb mix 0 = dry', async () => {
    const r = await renderFx('reverb', { mix: 0 }, sine(300, 0.3), 0.3)
    const g = gainToDb(rms(r.out, 0, 0.1, 0.28) / (0.3 / Math.SQRT2))
    return { ok: Math.abs(g) < 0.1, detail: `level vs input ${g.toFixed(3)} dB` }
  })

  await add('convolution spaces', async () => {
    const out: string[] = []
    const tails: number[] = []
    for (const ir of ['room', 'hall', 'cathedral', 'plate', 'spring']) {
      const r = await renderFx('convolution', { ir, size: 50, mix: 100, predelay: 0, lowcut: 20 }, impulseAt(0.01), 4)
      const e0 = rms(r.out, 0, 0.02, 0.2)
      const e1 = rms(r.out, 0, 1.0, 1.2)
      tails.push(e1 / e0)
      out.push(`${ir} ${db(e1 / e0)}`)
    }
    // A room dies long before a cathedral.
    return { ok: tails[0] < tails[1] && tails[1] < tails[2], detail: `level at 1 s vs the start: ${out.join(', ')}` }
  })

  await add('convolution pre-delay', async () => {
    const r = await renderFx('convolution', { ir: 'plate', size: 30, mix: 100, predelay: 100, lowcut: 20 }, impulseAt(0.01), 1)
    const before = rms(r.out, 0, 0.012, 0.1)
    const after = rms(r.out, 0, 0.11, 0.2)
    return { ok: before < after * 0.01, detail: `before 110 ms ${db(before)}, after ${db(after)}` }
  })

  for (const [type, params] of [
    ['chorus', { rate: 1, depth: 80, mix: 50 }],
    ['flanger', { rate: 1, depth: 80, feedback: 60, mix: 50 }],
    ['phaser', { rate: 1, depth: 80, mix: 50 }]
  ] as const) {
    await add(`${type} moves and stays sane`, async () => {
      const r = await renderFx(type, params, white(0.2), 2)
      const w: number[] = []
      for (let t = 0.1; t < 1.9; t += 0.1) w.push(rms(r.out, 0, t, t + 0.1))
      const g = gainToDb(rms(r.out, 0, 0.1, 1.9) / (0.2 / Math.sqrt(3)))
      const pk = peak(r.out).value
      return { ok: g > -12 && g < 6 && pk < 2, detail: `level ${g.toFixed(1)} dB vs input, peak ${pk.toFixed(2)}, 100 ms windows vary ${(gainToDb(Math.max(...w)) - gainToDb(Math.min(...w))).toFixed(2)} dB` }
    })
  }

  await add('tremolo pulses at depth 100', async () => {
    const r = await renderFx('tremolo', { rate: 5, depth: 100, shape: 'sine' }, sine(1000, 0.5), 1)
    const w: number[] = []
    for (let t = 0.1; t < 0.9; t += 0.01) w.push(rms(r.out, 0, t, t + 0.01))
    return { ok: Math.min(...w) / Math.max(...w) < 0.15, detail: `10 ms windows: min/max ${(Math.min(...w) / Math.max(...w)).toFixed(3)}` }
  })

  await add('auto-pan swings left and right', async () => {
    const r = await renderFx('tremolo', { mode: 'autopan', rate: 2, depth: 100 }, sine(1000, 0.5), 1)
    const lr = (t: number): number => rms(r.out, 0, t, t + 0.02) / Math.max(1e-6, rms(r.out, 1, t, t + 0.02))
    const ratios = [0.12, 0.37, 0.62, 0.87].map(lr)
    return { ok: Math.max(...ratios) > 3 && Math.min(...ratios) < 0.33, detail: `L/R ratios over a cycle: ${ratios.map((x) => x.toFixed(2)).join(', ')}` }
  })

  await add('stereo width 0 = mono, 200 widens', async () => {
    const side: Signal = (t, ch) => (ch === 0 ? 1 : -1) * 0.3 * Math.sin(2 * Math.PI * 500 * t)
    const mono = await renderFx('width', { width: 0, bassMono: 20 }, side, 0.3)
    const wide = await renderFx('width', { width: 200, bassMono: 20 }, (t, ch) => (ch === 0 ? 0.3 : 0.1) * Math.sin(2 * Math.PI * 500 * t), 0.3)
    const m = rms(mono.out, 0, 0.1, 0.28)
    const l = rms(wide.out, 0, 0.1, 0.28)
    const rr = rms(wide.out, 1, 0.1, 0.28)
    return { ok: m < 1e-3 && rr / l < 0.15, detail: `pure side at width 0 → ${db(m)}; L 0.3 / R 0.1 at 200 % → R/L ${(rr / l).toFixed(3)}` }
  })

  await add('width keeps mono sources in both channels', async () => {
    const r = await renderFx('width', { width: 150 }, sine(400, 0.3), 0.3, 1)
    const l = rms(r.out, 0, 0.1, 0.28)
    const rr = rms(r.out, 1, 0.1, 0.28)
    return { ok: Math.abs(gainToDb(l / rr)) < 0.1 && l > 0.1, detail: `mono in: L ${db(l)}, R ${db(rr)}` }
  })

  await add('utility gain, invert, mono', async () => {
    const g = await renderFx('utility', { gain: -6 }, sine(300, 0.4), 0.3)
    const ratio = rms(g.out, 0, 0.1, 0.28) / (0.4 / Math.SQRT2)
    const inv = await renderFx('utility', { invertL: true }, sine(300, 0.4), 0.3)
    const dl = inv.out.getChannelData(0)[Math.floor(0.1 * SR)]
    const dr = inv.out.getChannelData(1)[Math.floor(0.1 * SR)]
    const mono = await renderFx('utility', { mono: true }, (t, ch) => (ch === 0 ? 0.4 : 0) * Math.sin(2 * Math.PI * 300 * t), 0.3)
    const ml = rms(mono.out, 0, 0.1, 0.28)
    const mr = rms(mono.out, 1, 0.1, 0.28)
    return { ok: Math.abs(gainToDb(ratio) + 6) < 0.1 && Math.abs(dl + dr) < 1e-5 && Math.abs(ml - mr) < 1e-4, detail: `−6 dB → ${gainToDb(ratio).toFixed(2)} dB; invert L: L ${dl.toFixed(3)} R ${dr.toFixed(3)}; mono L ${db(ml)} R ${db(mr)}` }
  })

  await add('bypass passes the dry signal', async () => {
    const ctx = new OfflineAudioContext(2, SR / 2, SR)
    const inst = await fxRegistry.create(ctx, { id: 'b', type: 'distortion', on: true, params: { drive: 100, shape: 'fold' } })
    inst.set('bypass', true)
    const o = ctx.createOscillator()
    o.frequency.value = 300
    const g = ctx.createGain()
    g.gain.value = 0.4
    o.connect(g).connect(inst.input)
    inst.output.connect(ctx.destination)
    o.start()
    const out = await ctx.startRendering()
    const lvl = rms(out, 0, 0.1, 0.45)
    return { ok: Math.abs(gainToDb(lvl / (0.4 / Math.SQRT2))) < 0.1, detail: `set('bypass', true) → level vs input ${gainToDb(lvl / (0.4 / Math.SQRT2)).toFixed(3)} dB` }
  })

  await add('automation reaches the AudioParam in display units', async () => {
    const ctx = new OfflineAudioContext(2, SR, SR)
    const inst = await fxRegistry.create(ctx, { id: 'a', type: 'utility', on: true, params: { gain: 0 } })
    const p = inst.param?.('gain')
    if (!p) return { ok: false, detail: 'no param' }
    p.setValueAtTime(0, 0)
    p.setValueAtTime(-20, 0.5)
    const o = ctx.createOscillator()
    o.frequency.value = 300
    o.connect(inst.input)
    inst.output.connect(ctx.destination)
    o.start()
    const out = await ctx.startRendering()
    const a = rms(out, 0, 0.1, 0.45)
    const b = rms(out, 0, 0.6, 0.95)
    return { ok: Math.abs(gainToDb(b / a) + 20) < 0.3, detail: `gain automated 0 → −20 dB: measured ${gainToDb(b / a).toFixed(2)} dB` }
  })

  await add('AI plugin checks: loop without delay rejected, oscillator kept off the output', async () => {
    const bad = checkDesign({
      name: 'Bad',
      nodes: [
        { id: 'a', type: 'gain', settings: { gain: 2 } },
        { id: 'b', type: 'biquad', settings: { type: 'lowpass', frequency: 99999 } },
        { id: 'o', type: 'oscillator', settings: { frequency: 5 } },
        { id: 'x', type: 'script', settings: {} }
      ],
      edges: [
        { from: 'in', to: 'a' },
        { from: 'a', to: 'b' },
        { from: 'b', to: 'a' },
        { from: 'b', to: 'out' },
        { from: 'o', to: 'out' }
      ],
      params: [{ key: 'k', label: 'K', min: 0, max: 1, targets: [{ node: 'b', setting: 'frequency', min: 1, max: 1e9 }] }]
    })
    const freq = bad.design.graph.nodes.find((n) => n.id === 'b')?.settings.frequency
    const tmax = bad.design.params[0]?.targets[0]?.max
    const flagged = ['no delay', 'Oscillator', 'unknown type'].every((w) => bad.errors.some((e) => e.includes(w)))
    return { ok: flagged && freq === 22000 && tmax === 22000, detail: `${bad.errors.length} errors (${bad.errors.map((e) => e.slice(0, 40)).join(' | ')}); frequency clamped to ${freq}, knob target to ${tmax}` }
  })

  await add('AI plugin (dub echo) builds and echoes', async () => {
    const checked = checkDesign({
      name: 'Dub',
      nodes: [
        { id: 'echo', type: 'delay', settings: { delayTime: 0.3 } },
        { id: 'fb', type: 'gain', settings: { gain: 1.5 } },
        { id: 'wet', type: 'gain', settings: { gain: 1 } }
      ],
      edges: [
        { from: 'in', to: 'echo' },
        { from: 'echo', to: 'fb' },
        { from: 'fb', to: 'echo' },
        { from: 'echo', to: 'wet' },
        { from: 'wet', to: 'out' }
      ],
      params: [{ key: 'repeats', label: 'Repeats', min: 0, max: 100, default: 50, targets: [{ node: 'fb', setting: 'gain', min: 0, max: 1 }] }]
    })
    const ctx = new OfflineAudioContext(2, SR * 2, SR)
    const plugin = { id: 'test', ...checked.design, createdAt: 0, updatedAt: 0 }
    const inst = await createPlugin(ctx, { id: 'p', type: 'plugin:test', on: true, params: { repeats: 50 } }, plugin)
    const b = ctx.createBuffer(1, SR * 2, SR)
    b.getChannelData(0)[Math.floor(0.05 * SR)] = 1
    const s = ctx.createBufferSource()
    s.buffer = b
    s.connect(inst.input)
    inst.output.connect(ctx.destination)
    s.start()
    const out = await ctx.startRendering()
    const e1 = peak(out, 0.3, 0.4)
    const e2 = peak(out, 0.6, 0.7)
    const fb = checked.design.graph.nodes.find((n) => n.id === 'fb')?.settings.gain
    return { ok: checked.errors.length === 0 && Math.abs(e1.at - 0.35) < 0.002 && Math.abs(e2.value / e1.value - 0.5) < 0.05, detail: `loop gain clamped 1.5 → ${fb}; echoes at ${(e1.at * 1000).toFixed(1)} / ${(e2.at * 1000).toFixed(1)} ms, ratio ${(e2.value / e1.value).toFixed(2)} (knob 50 % → 0.5)` }
  })

  // AI plugins with code nodes (the stitch-dsp worklet) and built-in effects as blocks.
  const codeWorklet = await ensureDspWorklet(new OfflineAudioContext(1, 128, SR))
  /** Render a checked design as a plugin instance (through createPlugin, like a track would). */
  const renderPlugin = async (design: PluginDesign, signal: Signal, seconds: number, values: Record<string, number> = {}, automate?: (inst: FxInstanceX) => void): Promise<{ out: AudioBuffer; inst: FxInstanceX }> => {
    const ctx = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR)
    const plugin: DawPlugin = { id: `selftest-${Math.random().toString(36).slice(2, 8)}`, ...design, createdAt: 0, updatedAt: 0 }
    const inst = await createPlugin(ctx, { id: 'p', type: `plugin:${plugin.id}`, on: true, params: values }, plugin)
    const src = ctx.createBuffer(2, Math.ceil(seconds * SR), SR)
    for (let ch = 0; ch < 2; ch++) {
      const d = src.getChannelData(ch)
      for (let i = 0; i < d.length; i++) d[i] = signal(i / SR, ch)
    }
    const s = ctx.createBufferSource()
    s.buffer = src
    s.connect(inst.input)
    inst.output.connect(ctx.destination)
    automate?.(inst)
    s.start()
    return { out: await ctx.startRendering(), inst }
  }
  const wire = (id: string): PluginDesign['graph']['edges'] => [
    { from: 'in', to: id },
    { from: id, to: 'out' }
  ]

  await add('code node: a wavefolder written by the model runs in the worklet', async () => {
    const c = checkDesign({
      name: 'Folder',
      nodes: [{ id: 'fold', type: 'dsp', settings: { drive: 4, init: 'function fold(x) {\n  let y = x\n  for (let i = 0; i < 8; i++) {\n    if (y > 1) y = 2 - y\n    else if (y < -1) y = -2 - y\n    else break\n  }\n  return y\n}', process: 'outL = fold(inL * drive) * 0.8\noutR = fold(inR * drive) * 0.8' } }],
      edges: wire('fold'),
      params: [{ key: 'drive', label: 'Drive', min: 1, max: 8, default: 4, targets: [{ node: 'fold', setting: 'drive', min: 1, max: 8 }] }]
    })
    const { out } = await renderPlugin(c.design, sine(220, 0.8), 0.5)
    const pk = peak(out, 0.1, 0.45).value
    const d = out.getChannelData(0)
    // Folding a 0.8 sine with drive 4 adds strong odd harmonics: many more zero crossings than 220 Hz has.
    let zc = 0
    for (let i = Math.floor(0.1 * SR); i < Math.floor(0.45 * SR); i++) if ((d[i - 1] < 0) !== (d[i] < 0)) zc++
    const rate = zc / 0.35 / 2
    return { ok: codeWorklet && c.errors.length === 0 && pk > 0.5 && pk <= 0.8001 && rate > 500, detail: `worklet ${codeWorklet ? 'loaded' : 'MISSING'}; peak ${pk.toFixed(3)} (≤ 0.8), ~${rate.toFixed(0)} crossings/s (the input has 220)` }
  })

  await add('code node: knob variables are AudioParams (values and automation reach the code)', async () => {
    const c = checkDesign({
      name: 'Level',
      nodes: [{ id: 'lvl', type: 'dsp', settings: { level: 1, process: 'outL = inL * level\noutR = inR * level' } }],
      edges: wire('lvl'),
      params: [{ key: 'level', label: 'Level', min: 0, max: 100, default: 100, unit: '%', targets: [{ node: 'lvl', setting: 'level', min: 0, max: 1 }] }]
    })
    const half = await renderPlugin(c.design, sine(300, 0.4), 0.4, { level: 50 })
    const g = gainToDb(rms(half.out, 0, 0.1, 0.35) / (0.4 / Math.SQRT2))
    const auto = await renderPlugin(c.design, sine(300, 0.4), 1, { level: 100 }, (inst) => {
      const p = inst.param?.('level')
      p?.setValueAtTime(100, 0)
      p?.setValueAtTime(10, 0.5)
    })
    const a = rms(auto.out, 0, 0.1, 0.45)
    const b = rms(auto.out, 0, 0.6, 0.95)
    return { ok: Math.abs(g + 6.02) < 0.2 && Math.abs(gainToDb(b / a) + 20) < 0.3 && !!auto.inst.param?.('level'), detail: `knob 50 % → ${g.toFixed(2)} dB (−6.02); automated 100 → 10 % → ${gainToDb(b / a).toFixed(2)} dB (−20)` }
  })

  await add('code node: sidechain input ducks the main input', async () => {
    const c = checkDesign({
      name: 'Duck',
      nodes: [{ id: 'duck', type: 'dsp', settings: { process: 'const e = follow((sideL + sideR) * 0.5, 2, 80)\nconst g = 1 - min(0.9, e * 3)\noutL = inL * g\noutR = inR * g' } }],
      edges: [
        { from: 'in', to: 'duck' },
        { from: 'in', to: 'duck:1' },
        { from: 'duck', to: 'out' }
      ]
    })
    const sig: Signal = (t) => (t < 0.5 ? 0.02 : 0.5) * Math.sin(2 * Math.PI * 440 * t)
    const { out } = await renderPlugin(c.design, sig, 1)
    const quiet = rms(out, 0, 0.2, 0.45) / (0.02 / Math.SQRT2)
    const loud = rms(out, 0, 0.7, 0.95) / (0.5 / Math.SQRT2)
    return { ok: c.errors.length === 0 && quiet > 0.85 && loud < 0.2, detail: `quiet part passes at ${db(quiet)}, loud part ducked to ${db(loud)}` }
  })

  await add('code node: beat follows the tempo (offline renders start at beat 0)', async () => {
    const c = checkDesign({ name: 'Gate', nodes: [{ id: 'g', type: 'dsp', settings: { process: 'const open = fract(beat) < 0.5 ? 1 : 0\noutL = inL * open\noutR = inR * open' } }], edges: wire('g') })
    // Open for the first half of every beat at the project tempo.
    const b = 60 / projectBpm()
    const { out } = await renderPlugin(c.design, sine(1000, 0.5), 2.2 * b)
    const on1 = rms(out, 0, 0.1 * b, 0.4 * b)
    const off1 = rms(out, 0, 0.6 * b, 0.9 * b)
    const on2 = rms(out, 0, 1.1 * b, 1.4 * b)
    const ok = on1 > 0.3 && off1 < 1e-4 && on2 > 0.3
    return { ok, detail: `${projectBpm()} BPM: first half-beat ${db(on1)}, second ${db(off1)}, next beat ${db(on2)}` }
  })

  await add('code node: code that does not compile passes the sound through and says why', async () => {
    const design: PluginDesign = { name: 'Broken', description: '', graph: { nodes: [{ id: 'b', type: 'dsp', settings: { process: 'out = inL * nope' } }], edges: wire('b') }, params: [] }
    const { out, inst } = await renderPlugin(design, sine(300, 0.4), 0.3)
    const g = gainToDb(rms(out, 0, 0.1, 0.28) / (0.4 / Math.SQRT2))
    await new Promise((r) => setTimeout(r, 50))
    const why = (inst.extras?.state?.() as PluginState | undefined)?.codeErrors.b ?? ''
    return { ok: Math.abs(g) < 0.1 && why.includes('nope'), detail: `level vs input ${g.toFixed(3)} dB; error: ${why.slice(0, 90)}` }
  })

  await add('effect node: the built-in reverb as a block, its mix on a knob', async () => {
    const start = startDesign({ kind: 'effect', type: 'reverb' })
    const c = checkDesign(start)
    const wet = await renderPlugin(c.design, impulseAt(0.01), 2, { mix: 100, size: 70 })
    const dry = await renderPlugin(c.design, impulseAt(0.01), 2, { mix: 0, size: 70 })
    const tail = rms(wet.out, 0, 0.2, 0.6)
    const none = rms(dry.out, 0, 0.2, 0.6)
    return { ok: c.errors.length === 0 && tail > 1e-3 && none < 1e-5, detail: `${c.design.params.map((p) => p.label).join(', ')}; tail at mix 100 % ${db(tail)}, at 0 % ${db(none)}` }
  })

  await add('effect node + code envelope into an effect param (talking phaser)', async () => {
    const c = checkDesign({
      name: 'Talking Phaser',
      nodes: [
        { id: 'phase', type: 'effect', settings: { effect: 'phaser', rate: 0.1, depth: 20, centre: 400, mix: 60 } },
        { id: 'env', type: 'dsp', settings: { amount: 2400, process: 'let e = follow((inL + inR) * 0.5, 4, 150)\nout = min(e * 3, 1) * amount' } }
      ],
      edges: [
        { from: 'in', to: 'phase' },
        { from: 'phase', to: 'out' },
        { from: 'in', to: 'env' },
        { from: 'env', to: 'phase', param: 'centre' }
      ],
      params: [{ key: 'mix', label: 'Mix', min: 0, max: 100, default: 60, unit: '%', targets: [{ node: 'phase', setting: 'mix', min: 0, max: 100 }] }]
    })
    const { out } = await renderPlugin(c.design, white(0.3), 1)
    const pk = peak(out).value
    const lvl = rms(out, 0, 0.2, 0.9)
    return { ok: c.errors.length === 0 && pk < 1.2 && lvl > 0.02, detail: `${c.errors.join(' | ') || 'checks clean'}; level ${db(lvl)}, peak ${pk.toFixed(2)}` }
  })

  await add('sound check: catches a blow-up, passes a healthy design', async () => {
    const loud: PluginDesign = { name: 'Loud', description: '', graph: { nodes: [{ id: 'x', type: 'dsp', settings: { process: 'out = inL * 40' } }], edges: wire('x') }, params: [] }
    const good = checkDesign({ name: 'Trem', nodes: [{ id: 't', type: 'dsp', settings: { rate: 5, process: 'const g = 1 - 0.8 * (0.5 + 0.5 * sine(rate))\noutL = inL * g\noutR = inR * g' } }], edges: wire('t'), params: [{ key: 'rate', label: 'Rate', min: 1, max: 12, default: 5, unit: 'Hz', targets: [{ node: 't', setting: 'rate', min: 1, max: 12 }] }] }).design
    const t0 = performance.now()
    const a = await testDesign(loud)
    const b = await testDesign(good)
    const ms = performance.now() - t0
    return { ok: !!a && !a.ok && a.problems.some((p) => p.includes('peaks at')) && !!b?.ok, detail: `loud: ${a?.problems[0]?.slice(0, 80)} (peak ${a?.peakDb} dBFS); tremolo: ${b?.ok ? `ok, peak ${b.peakDb} dBFS, level ${b.rmsDb} dBFS` : b?.problems.join(' | ')}; ${ms.toFixed(0)} ms for both` }
  })

  await add('renderDesign: offline preview with the output ceiling', async () => {
    const d = checkDesign({ name: 'Hot', nodes: [{ id: 'h', type: 'dsp', settings: { process: 'out = inL * 8' } }], edges: wire('h') }).design
    const n = SR / 4
    const L = new Float32Array(n).map((_, i) => 0.5 * Math.sin((2 * Math.PI * 200 * i) / SR))
    const capped = await renderDesign(d, { L, R: L }, SR)
    const raw = await renderDesign(d, { L, R: L }, SR, {}, { raw: true })
    let pc = 0
    let pr = 0
    for (let i = 0; i < n; i++) {
      pc = Math.max(pc, Math.abs(capped.L[i]))
      pr = Math.max(pr, Math.abs(raw.L[i]))
    }
    return { ok: pc <= 1.0001 && pr > 3.9, detail: `raw peak ${pr.toFixed(2)}, through the ceiling ${pc.toFixed(3)}` }
  })

  // Instruments.
  const play = async (inst: DawInstrument, notes: { pitch: number; at: number; off: number; vel?: number }[], seconds: number, sample?: AudioBuffer): Promise<AudioBuffer> => {
    const ctx = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR)
    const i = await instruments.create(ctx, inst, sample)
    i.output.connect(ctx.destination)
    for (const n of notes) {
      i.noteOn(n.pitch, n.vel ?? 0.8, n.at)
      i.noteOff(n.pitch, n.off)
    }
    return ctx.startRendering()
  }

  await add('synth plays in tune and releases', async () => {
    const out = await play({ type: 'synth', params: { wave1: 'sine', wave2: 'sine', mix2: 0, sub: 0, envAmount: 0, cutoff: 18000, resonance: -3, release: 50 } }, [{ pitch: 69, at: 0.05, off: 0.6 }], 1.2)
    const f = pitchOf(out, 0.2, 0.55)
    const on = rms(out, 0, 0.2, 0.55)
    const off = rms(out, 0, 0.9, 1.1)
    return { ok: Math.abs(f - 440) < 2 && on > 0.02 && off < on * 0.01, detail: `A4 → ${f.toFixed(1)} Hz, held ${db(on)}, after release ${db(off)}` }
  })

  await add('synth is polyphonic', async () => {
    const one = await play({ type: 'synth', params: {} }, [{ pitch: 60, at: 0.05, off: 0.5 }], 0.6)
    const three = await play({ type: 'synth', params: {} }, [60, 64, 67].map((pitch) => ({ pitch, at: 0.05, off: 0.5 })), 0.6)
    const g = gainToDb(rms(three, 0, 0.2, 0.45) / rms(one, 0, 0.2, 0.45))
    return { ok: g > 2.5, detail: `a triad is ${g.toFixed(1)} dB louder than one note` }
  })

  for (const model of ['grand', 'electric', 'organ', 'bell']) {
    await add(`keys (${model})`, async () => {
      const out = await play({ type: 'piano', params: { model, release: 80 } }, [{ pitch: 60, at: 0.05, off: 0.8 }], 1.6)
      const on = rms(out, 0, 0.1, 0.4)
      const off = rms(out, 0, 1.3, 1.55)
      const pk = peak(out).value
      const f = model === 'organ' ? 0 : pitchOf(out, 0.1, 0.3)
      return { ok: on > 0.005 && off < on * 0.05 && pk < 1, detail: `C4 on ${db(on)}, released ${db(off)}, peak ${pk.toFixed(2)}${f ? `, ~${f.toFixed(0)} Hz` : ''}` }
    })
  }

  await add('bass glides (mono)', async () => {
    const out = await play({ type: 'bass', params: { wave: 'sine', sub: 0, envAmount: 0, cutoff: 8000, glide: 200, drive: 0 } }, [
      { pitch: 45, at: 0.05, off: 0.5 },
      { pitch: 57, at: 0.5, off: 1.2 }
    ], 1.4)
    const f1 = pitchOf(out, 0.2, 0.48)
    const f2 = pitchOf(out, 0.9, 1.15)
    const mid = pitchOf(out, 0.5, 0.56)
    return { ok: Math.abs(f1 - 110) < 3 && Math.abs(f2 - 220) < 4 && mid > f1 + 5 && mid < f2 - 5, detail: `A2 ${f1.toFixed(1)} Hz → glide ${mid.toFixed(1)} Hz → A3 ${f2.toFixed(1)} Hz` }
  })

  await add('drum kit (GM map)', async () => {
    const parts: string[] = []
    let ok = true
    for (const kit of ['808', '909', 'acoustic']) {
      for (const [pitch, name] of [
        [36, 'kick'],
        [38, 'snare'],
        [42, 'hat'],
        [49, 'crash']
      ] as const) {
        const out = await play({ type: 'drums', params: { kit } }, [{ pitch, at: 0.02, off: 0.1 }], 0.6)
        const e = rms(out, 0, 0.02, 0.12)
        // Brightness: zero-crossing rate over the hit.
        const d = out.getChannelData(0)
        let zc = 0
        for (let i = Math.floor(0.021 * SR); i < Math.floor(0.08 * SR); i++) if ((d[i - 1] < 0) !== (d[i] < 0)) zc++
        const rate = zc / 0.059 / 2
        if (e < 0.005) ok = false
        if (name === 'kick' && rate > 400) ok = false
        if (name === 'hat' && rate < 2500) ok = false
        parts.push(`${kit} ${name} ${db(e)} ~${rate.toFixed(0)} Hz`)
      }
    }
    return { ok, detail: parts.join('; ') }
  })

  await add('open hat is choked by a closed hat', async () => {
    const open = await play({ type: 'drums', params: { kit: '909' } }, [{ pitch: 46, at: 0.02, off: 0.1 }], 0.6)
    const choked = await play({ type: 'drums', params: { kit: '909' } }, [
      { pitch: 46, at: 0.02, off: 0.1 },
      { pitch: 42, at: 0.15, off: 0.2 }
    ], 0.6)
    const a = rms(open, 0, 0.3, 0.4)
    const b = rms(choked, 0, 0.3, 0.4)
    return { ok: b < a * 0.1, detail: `open hat at 0.3 s ${db(a)}, after a closed hat ${db(b)}` }
  })

  await add('sampler repitches from its root', async () => {
    const ctx = new OfflineAudioContext(1, SR, SR)
    const smp = ctx.createBuffer(1, SR, SR)
    const d = smp.getChannelData(0)
    for (let i = 0; i < d.length; i++) d[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR)
    const out = await play({ type: 'sampler', params: { root: 69, release: 30 } }, [{ pitch: 81, at: 0.05, off: 0.4 }], 0.8, smp)
    const f = pitchOf(out, 0.1, 0.35)
    const after = rms(out, 0, 0.6, 0.75)
    return { ok: Math.abs(f - 880) < 3 && after < 1e-3, detail: `root A4 (440 Hz) played at A5 → ${f.toFixed(1)} Hz; after release ${db(after)}` }
  })

  const passed = results.filter((r) => r.ok).length
  return { worklets, passed, failed: results.length - passed, results }
}
