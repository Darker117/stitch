// Time and space: delay, algorithmic reverb, convolution.
import type { Asset } from '@shared/types'
import { invoke, fileUrl } from '@/lib/api'
import { db } from '@/stores/db'
import { bool, fn, makeIR, num, SPACES, spaceDecay, str, type FxEntry, type FxValue } from '../dsp'
import { DIVISIONS, divisionSeconds, onBpm } from '../tempo'

// ─── Delay ───────────────────────────────────────────────────────────────────

/** Loops need at least one render quantum of delay; keep a margin. */
const MIN_LOOP = 0.005

export const delay: FxEntry = {
  def: {
    id: 'delay',
    name: 'Delay',
    category: 'time',
    description: 'Echo with feedback and mix, free-running in milliseconds or synced to the beat, with ping-pong and tone.',
    learn:
      'A delay plays the sound back again a moment later. **Time** is the gap between echoes — in milliseconds, or switch to **Tempo** to lock it to the song (1/8, dotted 1/8…). **Feedback** is how many repeats you hear (high values ring out for a long time). **Ping-pong** bounces the echoes left and right. **Tone** darkens each repeat like a tape echo, and **mix** sets how loud the echoes are against the original.',
    params: [
      { key: 'mode', label: 'Mode', type: 'select', default: 'tempo', options: [
        { value: 'time', label: 'Time' },
        { value: 'tempo', label: 'Tempo' }
      ] },
      { key: 'time', label: 'Time', type: 'number', default: 350, min: 5, max: 2000, step: 1, unit: 'ms', log: true, automatable: true },
      { key: 'division', label: 'Division', type: 'select', default: '1/8d', options: DIVISIONS.map((d) => ({ value: d.value, label: d.label })) },
      { key: 'feedback', label: 'Feedback', type: 'number', default: 35, min: 0, max: 95, step: 1, unit: '%', automatable: true },
      { key: 'mix', label: 'Mix', type: 'number', default: 30, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'tone', label: 'Tone', type: 'number', default: 6000, min: 300, max: 20000, step: 1, unit: 'Hz', log: true, automatable: true },
      { key: 'pingpong', label: 'Ping-pong', type: 'bool', default: false }
    ]
  },
  build(kit, p) {
    const input = kit.gain()
    const output = kit.gain()
    const wet = kit.gain(0.3)
    const dry = kit.gain(0.7)
    kit.chain(input, dry, output)
    // Chrome delays a signal that re-enters a DelayNode from inside its own cycle by one render quantum more
    // than asked. So the first echo comes from a delay outside any loop, and each loop has exactly one delay
    // set one quantum short: every repeat lands on the beat.
    const q = 128 / kit.ctx.sampleRate
    // Straight: first echo d(T) → tone; repeats loop tone → fb → loop(T − q) → tone.
    const straightIn = kit.gain(1)
    const d = kit.delay(4, 0.35)
    const tone = kit.biquad('lowpass', 6000, -3.01)
    const fb = kit.gain(0)
    const loop = kit.delay(4, 0.35)
    kit.chain(input, straightIn, d, tone)
    tone.connect(fb).connect(loop).connect(tone)
    const straightOut = kit.gain(1)
    tone.connect(straightOut).connect(wet)
    // Ping-pong: left echoes every 2T (loop gain fb²), each copied to the right T later (× fb):
    // L 1, R fb, L fb², R fb³… like a classic cross-fed pair.
    const ppIn = kit.gain(0)
    const mono = kit.gain(0.5)
    mono.channelCount = 1
    mono.channelCountMode = 'explicit'
    mono.channelInterpretation = 'speakers'
    const dl = kit.delay(4, 0.35)
    const toneL = kit.biquad('lowpass', 6000, -3.01)
    const fbA = kit.gain(0)
    const fbB = kit.gain(0)
    const loopL = kit.delay(8.1, 0.7)
    const cross = kit.gain(0)
    const dr = kit.delay(4, 0.35)
    const merge = kit.merge(2)
    kit.chain(input, ppIn, mono, dl, toneL)
    toneL.connect(fbA).connect(fbB).connect(loopL).connect(toneL)
    toneL.connect(merge, 0, 0)
    toneL.connect(cross).connect(dr)
    dr.connect(merge, 0, 1)
    const ppOut = kit.gain(0)
    merge.connect(ppOut).connect(wet)
    wet.connect(output)

    // Delay time: the ms source (×0.001) in Time mode, a seconds source in Tempo mode — one of them gated in.
    for (const dn of [d, dl, dr, loop, loopL]) dn.delayTime.value = 0
    const time = kit.gain(1)
    time.connect(d.delayTime)
    time.connect(dl.delayTime)
    time.connect(dr.delayTime)
    time.connect(loop.delayTime)
    time.connect(kit.gain(2)).connect(loopL.delayTime)
    const short = kit.constant(-q)
    short.connect(loop.delayTime)
    short.connect(loopL.delayTime)
    let mode = str(p.mode, 'tempo')
    let division = str(p.division, '1/8d')
    const msConst = kit.constant(num(p.time, 350))
    const secConst = kit.constant(0.35)
    const msGate = kit.gain(1)
    const syncGate = kit.gain(0)
    msConst.connect(kit.gain(0.001)).connect(msGate)
    secConst.connect(syncGate)
    msGate.connect(time)
    syncGate.connect(time)
    const applyTempo = (when: number | undefined, init: boolean): void => {
      const tempo = mode === 'tempo'
      const secs = Math.max(MIN_LOOP, Math.min(3.9, divisionSeconds(division)))
      kit.direct(secConst.offset).set(secs, when, init)
      kit.direct(syncGate.gain).set(tempo ? 1 : 0, when, init)
      kit.direct(msGate.gain).set(tempo ? 0 : 1, when, init)
    }
    kit.cleanups.push(onBpm(() => mode === 'tempo' && applyTempo(undefined, false)))
    return {
      input,
      output,
      ctls: {
        mode: fn((v, w, init) => {
          mode = String(v)
          applyTempo(w, init)
        }),
        time: {
          set: (v: FxValue, w: number | undefined, init: boolean) => kit.direct(msConst.offset).set(Math.max(MIN_LOOP * 1000, num(v, 350)), w, init),
          param: msConst.offset
        },
        division: fn((v, w, init) => {
          division = String(v)
          applyTempo(w, init)
        }),
        feedback: kit.bridge(num(p.feedback, 35), [
          { param: fb.gain, scale: 0.01 },
          { param: fbA.gain, scale: 0.01 },
          { param: fbB.gain, scale: 0.01 },
          { param: cross.gain, scale: 0.01 }
        ]),
        mix: kit.mix(30, dry, wet),
        tone: kit.bridge(num(p.tone, 6000), [
          { param: tone.frequency, scale: 1 },
          { param: toneL.frequency, scale: 1 }
        ]),
        pingpong: fn((v, w, init) => {
          const on = bool(v)
          kit.direct(straightIn.gain).set(on ? 0 : 1, w, init)
          kit.direct(straightOut.gain).set(on ? 0 : 1, w, init)
          kit.direct(ppIn.gain).set(on ? 1 : 0, w, init)
          kit.direct(ppOut.gain).set(on ? 1 : 0, w, init)
        })
      },
      extras: {
        state: () => ({ seconds: mode === 'tempo' ? divisionSeconds(division) : msConst.offset.value / 1000 })
      }
    }
  }
}

// ─── Reverb (algorithmic) ────────────────────────────────────────────────────

// Freeverb's tunings (samples at 44.1 kHz), scaled to the context's rate.
const COMBS = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617]
const ALLPASSES = [556, 441, 341, 225]
const SPREAD = 23

export const reverb: FxEntry = {
  def: {
    id: 'reverb',
    name: 'Reverb',
    category: 'space',
    description: 'Algorithmic room: size, damping, pre-delay and width shape a lush, smooth tail.',
    learn:
      'Reverb puts the sound in a space. **Size** sets how long the tail rings (small room to huge hall). **Damping** makes the tail darker, like soft walls. **Pre-delay** waits a moment before the reverb starts so the dry sound stays clear. **Width** spreads the tail across the stereo field, **low cut** keeps it from getting muddy, and **mix** is how much reverb you hear. Tip: a little goes a long way — try 15–25 % mix.',
    params: [
      { key: 'size', label: 'Size', type: 'number', default: 60, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'damping', label: 'Damping', type: 'number', default: 45, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'predelay', label: 'Pre', type: 'number', default: 20, min: 0, max: 250, step: 1, unit: 'ms' },
      { key: 'width', label: 'Width', type: 'number', default: 100, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'lowcut', label: 'Low cut', type: 'number', default: 150, min: 20, max: 1000, step: 1, unit: 'Hz', log: true },
      { key: 'mix', label: 'Mix', type: 'number', default: 25, min: 0, max: 100, step: 1, unit: '%', automatable: true }
    ]
  },
  build(kit) {
    const { ctx } = kit
    const scale = ctx.sampleRate / 44100
    const input = kit.gain()
    const output = kit.gain()
    const wet = kit.gain(0.25)
    const dry = kit.gain(0.75)
    kit.chain(input, dry, output)
    const pre = kit.delay(0.5, 0.02)
    const lowcut = kit.biquad('highpass', 150, -3.01)
    const feed = kit.gain(0.03)
    feed.channelCount = 1
    feed.channelCountMode = 'explicit'
    kit.chain(input, pre, lowcut, feed)
    const fbGains: GainNode[] = []
    const damps: BiquadFilterNode[] = []
    const channel = (offset: number): AudioNode => {
      const combsOut = kit.gain(1)
      for (const len of COMBS) {
        const sum = kit.gain(1)
        const dl = kit.delay(0.2, ((len + offset) * scale) / ctx.sampleRate)
        const damp = kit.biquad('lowpass', 6000, -3.01)
        const g = kit.gain(0.84)
        feed.connect(sum)
        kit.chain(sum, dl, damp, g, sum)
        dl.connect(combsOut)
        fbGains.push(g)
        damps.push(damp)
      }
      let node: AudioNode = combsOut
      for (const len of ALLPASSES) {
        // Freeverb allpass: w = x + 0.5·w[n−D]; y = w[n−D] − x.
        const sum = kit.gain(1)
        const dl = kit.delay(0.1, ((len + offset) * scale) / ctx.sampleRate)
        const g = kit.gain(0.5)
        const inv = kit.gain(-1)
        const out = kit.gain(1)
        node.connect(sum)
        kit.chain(sum, dl, g, sum)
        dl.connect(out)
        node.connect(inv).connect(out)
        node = out
      }
      return node
    }
    const left = channel(0)
    const right = channel(SPREAD)
    // Width: out L = L·w1 + R·w2, out R = R·w1 + L·w2 (Freeverb's wet1 / wet2).
    const merge = kit.merge(2)
    const lw1 = kit.gain(1)
    const lw2 = kit.gain(0)
    const rw1 = kit.gain(1)
    const rw2 = kit.gain(0)
    left.connect(lw1).connect(merge, 0, 0)
    right.connect(rw2).connect(merge, 0, 0)
    right.connect(rw1).connect(merge, 0, 1)
    left.connect(lw2).connect(merge, 0, 1)
    const wetGain = kit.gain(3)
    merge.connect(wetGain).connect(wet).connect(output)
    return {
      input,
      output,
      ctls: {
        // Size 0–100 % → comb feedback 0.70–0.98 (Freeverb's room size).
        size: kit.bridge(60, fbGains.map((g) => ({ param: g.gain, scale: 0.0028, base: 0.7 }))),
        // Damping: the loop lowpass from 16 kHz (bright) down to 1.5 kHz (dark).
        damping: fn((v, w, init) => {
          const f = 16000 * Math.pow(1500 / 16000, num(v, 45) / 100)
          for (const dmp of damps) kit.direct(dmp.frequency).set(f, w, init)
        }),
        predelay: kit.direct(pre.delayTime, (ms) => ms / 1000),
        width: kit.bridge(100, [
          { param: lw1.gain, scale: 0.005, base: 0.5 },
          { param: rw1.gain, scale: 0.005, base: 0.5 },
          { param: lw2.gain, scale: -0.005, base: 0.5 },
          { param: rw2.gain, scale: -0.005, base: 0.5 }
        ]),
        lowcut: kit.direct(lowcut.frequency),
        mix: kit.mix(25, dry, wet)
      }
    }
  }
}

/** RT60-ish decay of the algorithmic reverb at a size, for drawing. */
export function reverbDecay(size: number): number {
  const fb = 0.7 + 0.0028 * size
  const avgDelay = COMBS.reduce((a, b) => a + b, 0) / COMBS.length / 44100
  return (-3 * avgDelay) / Math.log10(fb)
}

// ─── Convolution ─────────────────────────────────────────────────────────────

const irCache = new Map<string, Promise<AudioBuffer>>()

/** An audio asset decoded at the context's rate (the convolver needs matching rates). */
async function assetIR(ctx: BaseAudioContext, assetId: string): Promise<AudioBuffer> {
  const key = `${assetId}@${ctx.sampleRate}`
  let p = irCache.get(key)
  if (!p) {
    p = (async () => {
      const asset = db.get('assets', assetId) ?? ((await invoke('db:get', 'assets', assetId)) as Asset | null)
      if (!asset?.path) throw new Error('Impulse response audio not found')
      const bytes = await (await fetch(fileUrl(asset.path))).arrayBuffer()
      return ctx.decodeAudioData(bytes)
    })()
    irCache.set(key, p)
    p.catch(() => irCache.delete(key))
  }
  return p
}

export const convolution: FxEntry = {
  def: {
    id: 'convolution',
    name: 'Convolution',
    category: 'space',
    description: 'Places the signal in a sampled real space: load an impulse response, then shape it with size, pre-delay, damping and mix.',
    learn:
      'Convolution reverb uses an **impulse response** — a recording of how a real space (or a spring, a plate, a speaker) answers a click — and plays your sound through it. Pick a built-in **space** or load any audio from your library as the IR. **Size** stretches the built-in spaces, **pre-delay** separates the dry sound from the reflections, **damping** darkens the tail, **low cut** keeps it clean and **mix** blends it in.',
    params: [
      { key: 'ir', label: 'Space', type: 'select', default: 'hall', options: SPACES.map((s) => ({ value: s.value, label: s.label })) },
      { key: 'size', label: 'Size', type: 'number', default: 50, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'predelay', label: 'Pre', type: 'number', default: 10, min: 0, max: 250, step: 1, unit: 'ms' },
      { key: 'damping', label: 'Damping', type: 'number', default: 35, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'lowcut', label: 'Low cut', type: 'number', default: 120, min: 20, max: 1000, step: 1, unit: 'Hz', log: true },
      { key: 'mix', label: 'Mix', type: 'number', default: 30, min: 0, max: 100, step: 1, unit: '%', automatable: true }
    ]
  },
  async build(kit, p) {
    const { ctx } = kit
    const input = kit.gain()
    const output = kit.gain()
    const wet = kit.gain(0.3)
    const dry = kit.gain(0.7)
    kit.chain(input, dry, output)
    const pre = kit.delay(0.5, 0.01)
    const lowcut = kit.biquad('highpass', 120, -3.01)
    // Two convolvers crossfade when the IR changes, so turning Size doesn't click.
    const convs = [kit.convolver(), kit.convolver()]
    const fades = [kit.gain(1), kit.gain(0)]
    kit.chain(input, pre, lowcut)
    convs.forEach((c, i) => {
      lowcut.connect(c)
      c.connect(fades[i]).connect(wet)
    })
    wet.connect(output)
    let active = 0
    let ir = str(p.ir, 'hall')
    let size = num(p.size, 50)
    let damping = num(p.damping, 35)
    let buffer: AudioBuffer | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let gen = 0
    const load = async (init: boolean): Promise<void> => {
      const mine = ++gen
      let next: AudioBuffer
      try {
        next = ir.startsWith('asset:') ? await assetIR(ctx, ir.slice(6)) : makeIR(ctx, ir, size, damping)
      } catch (err) {
        console.warn('[daw] convolution IR:', err)
        next = makeIR(ctx, 'hall', size, damping)
      }
      if (mine !== gen) return
      buffer = next
      if (init) {
        convs[active].buffer = next
        return
      }
      const to = 1 - active
      convs[to].buffer = next
      const t = ctx.currentTime
      fades[to].gain.setTargetAtTime(1, t, 0.02)
      fades[active].gain.setTargetAtTime(0, t, 0.02)
      active = to
    }
    await load(true)
    const reload = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => void load(false), 60)
    }
    kit.cleanups.push(() => clearTimeout(timer))
    return {
      input,
      output,
      ctls: {
        ir: fn((v, _w, init) => {
          if (String(v) === ir) return
          ir = String(v)
          if (!init) reload()
        }),
        size: fn((v, _w, init) => {
          if (num(v, size) === size) return
          size = num(v, size)
          if (!init && !ir.startsWith('asset:')) reload()
        }),
        damping: fn((v, _w, init) => {
          if (num(v, damping) === damping) return
          damping = num(v, damping)
          if (!init && !ir.startsWith('asset:')) reload()
        }),
        predelay: kit.direct(pre.delayTime, (ms) => ms / 1000),
        lowcut: kit.direct(lowcut.frequency),
        mix: kit.mix(30, dry, wet)
      },
      extras: { state: () => ({ buffer, decay: ir.startsWith('asset:') ? (buffer?.duration ?? 0) : spaceDecay(ir, size) }) }
    }
  }
}
