// Instruments for MIDI tracks: a poly subtractive synth, keys (grand / electric piano / organ / bell), bass,
// a synthesised drum kit on the General MIDI drum map, and a sampler. Notes are scheduled ahead (`when` in
// context time), so envelopes are written as automation and every voice cleans itself up when it ends.
import type { DawInstrument } from '@shared/music'
import type { FxParamSpec, InstrumentDef, InstrumentInstance } from '../contract'
import { bool, clamp, dbToGain, defaultsOf, midiHz, num, sanitize, str, type FxParams, type FxValue } from './dsp'

const WAVES = [
  { value: 'sawtooth', label: 'Saw' },
  { value: 'square', label: 'Square' },
  { value: 'triangle', label: 'Triangle' },
  { value: 'sine', label: 'Sine' }
]

const adsr = (a = 5, d = 300, s = 70, r = 250): FxParamSpec[] => [
  { key: 'attack', label: 'Attack', type: 'number', default: a, min: 1, max: 4000, step: 1, unit: 'ms', log: true },
  { key: 'decay', label: 'Decay', type: 'number', default: d, min: 1, max: 4000, step: 1, unit: 'ms', log: true },
  { key: 'sustain', label: 'Sustain', type: 'number', default: s, min: 0, max: 100, step: 1, unit: '%' },
  { key: 'release', label: 'Release', type: 'number', default: r, min: 1, max: 8000, step: 1, unit: 'ms', log: true }
]
const volume = (d = -6): FxParamSpec => ({ key: 'volume', label: 'Volume', type: 'number', default: d, min: -36, max: 6, step: 0.1, unit: 'dB' })
const velocity = (d = 60): FxParamSpec => ({ key: 'velocity', label: 'Velocity', type: 'number', default: d, min: 0, max: 100, step: 1, unit: '%' })

// ─── Voices ──────────────────────────────────────────────────────────────────

interface Voice {
  pitch: number
  start: number
  /** Scheduled release time (undefined = held). */
  releasedAt?: number
  release(when: number): void
  /** Hard stop (voice stealing, all-off). */
  kill(when: number): void
  done: boolean
}

/** Bookkeeping every instrument shares: voices per pitch, stealing, all-off, cleanup. */
class VoicePool {
  voices: Voice[] = []
  constructor(private max: number) {}
  add(v: Voice, when: number): void {
    this.voices = this.voices.filter((x) => !x.done)
    if (this.voices.length >= this.max) {
      // Steal a released voice first, else the oldest held one.
      const oldest = [...this.voices].sort((a, b) => Number(a.releasedAt === undefined) - Number(b.releasedAt === undefined) || a.start - b.start)[0]
      oldest.kill(when)
      this.voices = this.voices.filter((x) => x !== oldest)
    }
    this.voices.push(v)
  }
  /** Release the oldest held voice of this pitch that started before `when`. */
  release(pitch: number, when: number): void {
    const v = this.voices.filter((x) => x.pitch === pitch && x.releasedAt === undefined && x.start <= when + 1e-4).sort((a, b) => a.start - b.start)[0]
    if (v) {
      v.releasedAt = when
      v.release(when)
    }
  }
  allOff(when: number): void {
    for (const v of this.voices) if (!v.done) v.kill(when)
    this.voices = []
  }
}

/** Amp envelope on a gain: attack → decay to sustain; release from wherever it is. */
function envelope(g: AudioParam, when: number, peak: number, a: number, d: number, s: number): void {
  g.cancelScheduledValues(when)
  g.setValueAtTime(0, when)
  g.linearRampToValueAtTime(peak, when + a)
  g.setTargetAtTime(peak * s, when + a, Math.max(0.001, d / 3))
}

function releaseEnv(g: AudioParam, when: number, r: number): number {
  g.cancelAndHoldAtTime(when)
  g.setTargetAtTime(0, when, Math.max(0.002, r / 4))
  return when + r * 1.6 + 0.02
}

function stopAll(nodes: (AudioScheduledSourceNode | undefined)[], at: number): void {
  for (const n of nodes) {
    try {
      n?.stop(at)
    } catch {
      /* already stopped */
    }
  }
}

/** Shared white noise, one per context. */
const noiseBuffers = new WeakMap<BaseAudioContext, AudioBuffer>()
function noise(ctx: BaseAudioContext): AudioBuffer {
  let b = noiseBuffers.get(ctx)
  if (!b) {
    b = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate)
    const d = b.getChannelData(0)
    let s = 0x2545f491
    for (let i = 0; i < d.length; i++) {
      s ^= s << 13
      s ^= s >>> 17
      s ^= s << 5
      d[i] = ((s >>> 0) / 4294967296) * 2 - 1
    }
    noiseBuffers.set(ctx, b)
  }
  return b
}

function velGain(vel: number, sens: number): number {
  const v = clamp(vel, 0, 1)
  return 1 - (sens / 100) * (1 - v * v)
}

interface InstrumentEntry {
  def: InstrumentDef
  create(ctx: BaseAudioContext, params: FxParams, out: GainNode, sample?: AudioBuffer): Omit<InstrumentInstance, 'output' | 'dispose' | 'set'> & { set?: (key: string, v: FxValue) => void; dispose?: () => void }
}

// ─── Synth ───────────────────────────────────────────────────────────────────

const synth: InstrumentEntry = {
  def: {
    id: 'synth',
    name: 'Synth',
    description: 'Polyphonic subtractive synth: two oscillators and a sub into a resonant filter with its own envelope.',
    params: [
      { key: 'wave1', label: 'Osc 1', type: 'select', default: 'sawtooth', options: WAVES },
      { key: 'wave2', label: 'Osc 2', type: 'select', default: 'square', options: WAVES },
      { key: 'semi2', label: 'Semi', type: 'number', default: 0, min: -24, max: 24, step: 1, unit: 'st' },
      { key: 'detune', label: 'Detune', type: 'number', default: 7, min: 0, max: 50, step: 0.5, unit: 'ct' },
      { key: 'mix2', label: 'Osc 2', type: 'number', default: 35, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'sub', label: 'Sub', type: 'number', default: 0, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'cutoff', label: 'Cutoff', type: 'number', default: 2400, min: 40, max: 18000, step: 1, unit: 'Hz', log: true },
      { key: 'resonance', label: 'Res', type: 'number', default: 3, min: -3, max: 24, step: 0.1, unit: 'dB' },
      { key: 'envAmount', label: 'Env amt', type: 'number', default: 40, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'filterDecay', label: 'F decay', type: 'number', default: 400, min: 5, max: 4000, step: 1, unit: 'ms', log: true },
      ...adsr(),
      velocity(),
      volume(-9)
    ]
  },
  create(ctx, p, out) {
    const pool = new VoicePool(24)
    return {
      noteOn(pitch, vel, when) {
        const f = midiHz(pitch)
        const a = num(p.attack, 5) / 1000
        const d = num(p.decay, 300) / 1000
        const s = num(p.sustain, 70) / 100
        const peak = 0.3 * velGain(vel, num(p.velocity, 60))
        const o1 = ctx.createOscillator()
        const o2 = ctx.createOscillator()
        const sub = ctx.createOscillator()
        o1.type = str(p.wave1, 'sawtooth') as OscillatorType
        o2.type = str(p.wave2, 'square') as OscillatorType
        sub.type = 'sine'
        o1.frequency.value = f
        o2.frequency.value = f * Math.pow(2, num(p.semi2, 0) / 12)
        const det = num(p.detune, 7)
        o1.detune.value = -det / 2
        o2.detune.value = det / 2
        sub.frequency.value = f / 2
        const g1 = ctx.createGain()
        const g2 = ctx.createGain()
        const gs = ctx.createGain()
        const mix = num(p.mix2, 35) / 100
        g1.gain.value = 1 - mix * 0.5
        g2.gain.value = mix
        gs.gain.value = num(p.sub, 0) / 100
        const filt = ctx.createBiquadFilter()
        filt.type = 'lowpass'
        filt.frequency.value = num(p.cutoff, 2400)
        filt.Q.value = num(p.resonance, 3)
        // Filter envelope on detune: up to +4 octaves at the peak, falling to a quarter of it.
        const env = (num(p.envAmount, 40) / 100) * 4800 * (0.5 + 0.5 * vel)
        const fd = num(p.filterDecay, 400) / 1000
        filt.detune.setValueAtTime(env, when)
        filt.detune.setTargetAtTime(env * 0.25, when, fd / 3)
        const amp = ctx.createGain()
        envelope(amp.gain, when, peak, a, d, s)
        o1.connect(g1).connect(filt)
        o2.connect(g2).connect(filt)
        sub.connect(gs).connect(filt)
        filt.connect(amp).connect(out)
        for (const o of [o1, o2, sub]) o.start(when)
        const v: Voice = {
          pitch,
          start: when,
          done: false,
          release(t) {
            const end = releaseEnv(amp.gain, t, num(p.release, 250) / 1000)
            filt.detune.cancelAndHoldAtTime(t)
            filt.detune.setTargetAtTime(0, t, fd / 2)
            stopAll([o1, o2, sub], end)
          },
          kill(t) {
            amp.gain.cancelAndHoldAtTime(t)
            amp.gain.setTargetAtTime(0, t, 0.004)
            stopAll([o1, o2, sub], t + 0.03)
          }
        }
        o1.onended = () => {
          v.done = true
          amp.disconnect()
        }
        pool.add(v, when)
      },
      noteOff: (pitch, when) => pool.release(pitch, when),
      allOff: (when) => pool.allOff(when ?? ctx.currentTime)
    }
  }
}

// ─── Keys ────────────────────────────────────────────────────────────────────

/** Harmonic amplitudes for the grand's body and its bright attack. */
function wave(ctx: BaseAudioContext, amps: number[]): PeriodicWave {
  const real = new Float32Array(amps.length + 1)
  const imag = new Float32Array(amps.length + 1)
  amps.forEach((a, i) => (imag[i + 1] = a))
  return ctx.createPeriodicWave(real, imag)
}

const waveCache = new WeakMap<BaseAudioContext, Record<string, PeriodicWave>>()
function waves(ctx: BaseAudioContext): Record<string, PeriodicWave> {
  let w = waveCache.get(ctx)
  if (!w) {
    w = {
      body: wave(ctx, [1, 0.55, 0.32, 0.22, 0.12, 0.08, 0.05, 0.03]),
      bright: wave(ctx, [0, 0, 0.5, 0.45, 0.4, 0.34, 0.3, 0.26, 0.22, 0.18, 0.14, 0.12, 0.1, 0.08, 0.06, 0.05]),
      // Drawbars 16' 8' 5⅓' 4' 2⅔' 2' 1⅗' 1⅓' 1' as harmonics of the sub-octave.
      jazz: wave(ctx, [1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      full: wave(ctx, [0.9, 1, 0.8, 0.8, 0, 0.7, 0, 0.6, 0, 0.5, 0, 0.4, 0, 0, 0, 0.35])
    }
    waveCache.set(ctx, w)
  }
  return w
}

const keys: InstrumentEntry = {
  def: {
    id: 'piano',
    name: 'Keys',
    description: 'Grand piano, electric piano (FM), drawbar organ or bell — velocity-sensitive and bright.',
    params: [
      { key: 'model', label: 'Model', type: 'select', default: 'grand', options: [
        { value: 'grand', label: 'Grand' },
        { value: 'electric', label: 'Electric' },
        { value: 'organ', label: 'Organ' },
        { value: 'bell', label: 'Bell' }
      ] },
      { key: 'tone', label: 'Tone', type: 'number', default: 55, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'decay', label: 'Decay', type: 'number', default: 3.5, min: 0.2, max: 12, step: 0.1, unit: 's', log: true },
      { key: 'release', label: 'Release', type: 'number', default: 300, min: 10, max: 4000, step: 1, unit: 'ms', log: true },
      velocity(70),
      volume(-6)
    ]
  },
  create(ctx, p, out) {
    const pool = new VoicePool(32)
    const nz = noise(ctx)
    return {
      noteOn(pitch, vel, when) {
        const f = midiHz(pitch)
        const model = str(p.model, 'grand')
        const tone = num(p.tone, 55) / 100
        // Low notes ring longer.
        const decay = num(p.decay, 3.5) * Math.pow(2, (60 - pitch) / 30)
        const peak = 0.28 * velGain(vel, num(p.velocity, 70))
        const amp = ctx.createGain()
        amp.connect(out)
        const srcs: AudioScheduledSourceNode[] = []
        const lp = ctx.createBiquadFilter()
        lp.type = 'lowpass'
        lp.Q.value = -3
        lp.connect(amp)
        const w = waves(ctx)
        if (model === 'grand') {
          const body = ctx.createOscillator()
          const body2 = ctx.createOscillator()
          const bright = ctx.createOscillator()
          body.setPeriodicWave(w.body)
          body2.setPeriodicWave(w.body)
          bright.setPeriodicWave(w.bright)
          body.frequency.value = body2.frequency.value = bright.frequency.value = f
          body2.detune.value = 1.2
          const gb = ctx.createGain()
          gb.gain.value = 0.5
          const gbr = ctx.createGain()
          gbr.gain.setValueAtTime(0.6 * (0.4 + vel * 0.8), when)
          gbr.gain.setTargetAtTime(0, when, 0.08 + decay * 0.03)
          body.connect(lp)
          body2.connect(gb).connect(lp)
          bright.connect(gbr).connect(lp)
          const cut = f * (2 + tone * 10 + vel * 8)
          lp.frequency.setValueAtTime(Math.min(18000, cut), when)
          lp.frequency.setTargetAtTime(Math.min(18000, f * (1.5 + tone * 3)), when, decay * 0.25)
          // Hammer.
          const ham = ctx.createBufferSource()
          ham.buffer = nz
          const hf = ctx.createBiquadFilter()
          hf.type = 'bandpass'
          hf.frequency.value = Math.min(9000, f * 6)
          hf.Q.value = 1.2
          const hg = ctx.createGain()
          hg.gain.setValueAtTime(0.25 * vel, when)
          hg.gain.setTargetAtTime(0, when, 0.008)
          ham.connect(hf).connect(hg).connect(amp)
          ham.start(when, Math.random() * 1.5, 0.08)
          srcs.push(body, body2, bright, ham)
          amp.gain.setValueAtTime(0, when)
          amp.gain.linearRampToValueAtTime(peak, when + 0.003)
          amp.gain.setTargetAtTime(0, when + 0.003, decay / 3.2)
        } else if (model === 'electric') {
          // Two-operator FM: a sine carrier, a 1:1 modulator whose index falls with time, plus a 14:1 tine.
          const car = ctx.createOscillator()
          const mod = ctx.createOscillator()
          const tine = ctx.createOscillator()
          car.frequency.value = f
          mod.frequency.value = f
          tine.frequency.value = f * 14
          const idx = ctx.createGain()
          const i0 = f * (0.6 + tone * 2.2) * (0.4 + vel)
          idx.gain.setValueAtTime(i0, when)
          idx.gain.setTargetAtTime(i0 * 0.15, when, 0.25 + decay * 0.05)
          const tg = ctx.createGain()
          tg.gain.setValueAtTime(f * 0.9 * vel * (0.5 + tone), when)
          tg.gain.setTargetAtTime(0, when, 0.015)
          mod.connect(idx).connect(car.frequency)
          tine.connect(tg).connect(car.frequency)
          car.connect(lp)
          lp.frequency.value = 12000
          srcs.push(car, mod, tine)
          amp.gain.setValueAtTime(0, when)
          amp.gain.linearRampToValueAtTime(peak * 1.1, when + 0.002)
          amp.gain.setTargetAtTime(0, when + 0.002, decay / 2.5)
        } else if (model === 'organ') {
          const o = ctx.createOscillator()
          o.setPeriodicWave(tone > 0.5 ? w.full : w.jazz)
          o.frequency.value = f / 2
          const o2 = ctx.createOscillator()
          o2.setPeriodicWave(tone > 0.5 ? w.full : w.jazz)
          o2.frequency.value = f / 2
          o2.detune.value = 3
          const g2 = ctx.createGain()
          g2.gain.value = 0.5
          o.connect(lp)
          o2.connect(g2).connect(lp)
          lp.frequency.value = 6000 + tone * 8000
          // Key click.
          const click = ctx.createBufferSource()
          click.buffer = nz
          const cg = ctx.createGain()
          cg.gain.setValueAtTime(0.08, when)
          cg.gain.setTargetAtTime(0, when, 0.003)
          click.connect(cg).connect(amp)
          click.start(when, 0, 0.03)
          srcs.push(o, o2, click)
          amp.gain.setValueAtTime(0, when)
          amp.gain.linearRampToValueAtTime(peak * 0.6, when + 0.008)
        } else {
          // Bell: inharmonic FM (3.5:1).
          const car = ctx.createOscillator()
          const mod = ctx.createOscillator()
          car.frequency.value = f
          mod.frequency.value = f * 3.5
          const idx = ctx.createGain()
          idx.gain.setValueAtTime(f * (1 + tone * 3), when)
          idx.gain.setTargetAtTime(f * 0.2, when, decay * 0.2)
          mod.connect(idx).connect(car.frequency)
          car.connect(lp)
          lp.frequency.value = 16000
          srcs.push(car, mod)
          amp.gain.setValueAtTime(0, when)
          amp.gain.linearRampToValueAtTime(peak, when + 0.002)
          amp.gain.setTargetAtTime(0, when + 0.002, decay / 2)
        }
        for (const s of srcs) if (!(s instanceof AudioBufferSourceNode)) s.start(when)
        const hardEnd = when + (model === 'organ' ? 3600 : decay * 3 + 0.5)
        stopAll(srcs, hardEnd)
        const v: Voice = {
          pitch,
          start: when,
          done: false,
          release(t) {
            stopAll(srcs, releaseEnv(amp.gain, t, num(p.release, 300) / 1000))
          },
          kill(t) {
            amp.gain.cancelAndHoldAtTime(t)
            amp.gain.setTargetAtTime(0, t, 0.004)
            stopAll(srcs, t + 0.03)
          }
        }
        srcs[0].onended = () => {
          v.done = true
          amp.disconnect()
        }
        pool.add(v, when)
      },
      noteOff: (pitch, when) => pool.release(pitch, when),
      allOff: (when) => pool.allOff(when ?? ctx.currentTime)
    }
  }
}

// ─── Bass ────────────────────────────────────────────────────────────────────

const bass: InstrumentEntry = {
  def: {
    id: 'bass',
    name: 'Bass',
    description: 'Mono bass synth: saw or square with a sub, punchy filter envelope, drive and glide.',
    params: [
      { key: 'wave', label: 'Wave', type: 'select', default: 'sawtooth', options: WAVES },
      { key: 'sub', label: 'Sub', type: 'number', default: 60, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'cutoff', label: 'Cutoff', type: 'number', default: 500, min: 40, max: 8000, step: 1, unit: 'Hz', log: true },
      { key: 'resonance', label: 'Res', type: 'number', default: 4, min: -3, max: 24, step: 0.1, unit: 'dB' },
      { key: 'envAmount', label: 'Env amt', type: 'number', default: 55, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'filterDecay', label: 'F decay', type: 'number', default: 180, min: 5, max: 3000, step: 1, unit: 'ms', log: true },
      { key: 'drive', label: 'Drive', type: 'number', default: 25, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'glide', label: 'Glide', type: 'number', default: 0, min: 0, max: 500, step: 1, unit: 'ms' },
      { key: 'mono', label: 'Mono', type: 'bool', default: true },
      ...adsr(3, 400, 80, 120),
      velocity(50),
      volume(-6)
    ]
  },
  create(ctx, p, out) {
    const pool = new VoicePool(12)
    // Shared drive (one shaper for all voices).
    const drive = ctx.createWaveShaper()
    const setDrive = (d: number): void => {
      const k = 1 + (d / 100) * 12
      const n = 2048
      const c = new Float32Array(n)
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * 2 - 1
        c[i] = Math.tanh(k * x) / Math.tanh(k)
      }
      drive.curve = c
    }
    setDrive(num(p.drive, 25))
    drive.oversample = '2x'
    drive.connect(out)
    let lastPitch: number | undefined
    return {
      noteOn(pitch, vel, when) {
        const mono = bool(p.mono, true)
        const f = midiHz(pitch)
        const glide = num(p.glide, 0) / 1000
        const from = mono && glide > 0 && lastPitch !== undefined ? midiHz(lastPitch) : f
        lastPitch = pitch
        if (mono) for (const v of pool.voices) if (!v.done && v.releasedAt === undefined) v.kill(when)
        const o = ctx.createOscillator()
        const sub = ctx.createOscillator()
        o.type = str(p.wave, 'sawtooth') as OscillatorType
        sub.type = 'sine'
        o.frequency.setValueAtTime(from, when)
        sub.frequency.setValueAtTime(from / 2, when)
        if (from !== f) {
          o.frequency.setTargetAtTime(f, when, glide / 3)
          sub.frequency.setTargetAtTime(f / 2, when, glide / 3)
        }
        const gs = ctx.createGain()
        gs.gain.value = num(p.sub, 60) / 100
        const filt = ctx.createBiquadFilter()
        filt.type = 'lowpass'
        filt.frequency.value = num(p.cutoff, 500)
        filt.Q.value = num(p.resonance, 4)
        const env = (num(p.envAmount, 55) / 100) * 4200 * (0.4 + 0.6 * vel)
        filt.detune.setValueAtTime(env, when)
        filt.detune.setTargetAtTime(0, when, num(p.filterDecay, 180) / 3000)
        const amp = ctx.createGain()
        envelope(amp.gain, when, 0.45 * velGain(vel, num(p.velocity, 50)), num(p.attack, 3) / 1000, num(p.decay, 400) / 1000, num(p.sustain, 80) / 100)
        o.connect(filt)
        sub.connect(gs).connect(amp)
        filt.connect(amp).connect(drive)
        o.start(when)
        sub.start(when)
        const v: Voice = {
          pitch,
          start: when,
          done: false,
          release(t) {
            stopAll([o, sub], releaseEnv(amp.gain, t, num(p.release, 120) / 1000))
          },
          kill(t) {
            amp.gain.cancelAndHoldAtTime(t)
            amp.gain.setTargetAtTime(0, t, 0.004)
            stopAll([o, sub], t + 0.03)
          }
        }
        o.onended = () => {
          v.done = true
          amp.disconnect()
        }
        pool.add(v, when)
      },
      noteOff: (pitch, when) => pool.release(pitch, when),
      allOff: (when) => pool.allOff(when ?? ctx.currentTime),
      set(key, v) {
        if (key === 'drive') setDrive(num(v, 25))
      },
      dispose: () => drive.disconnect()
    }
  }
}

// ─── Drums ───────────────────────────────────────────────────────────────────

/** General MIDI drum map (the notes a drum clip uses). */
export const GM_DRUMS: Record<number, string> = {
  35: 'Kick 2',
  36: 'Kick',
  37: 'Side stick',
  38: 'Snare',
  39: 'Clap',
  40: 'Snare 2',
  41: 'Low floor tom',
  42: 'Closed hat',
  43: 'High floor tom',
  44: 'Pedal hat',
  45: 'Low tom',
  46: 'Open hat',
  47: 'Low-mid tom',
  48: 'Hi-mid tom',
  49: 'Crash',
  50: 'High tom',
  51: 'Ride',
  52: 'China',
  53: 'Ride bell',
  54: 'Tambourine',
  55: 'Splash',
  56: 'Cowbell',
  57: 'Crash 2',
  59: 'Ride 2',
  60: 'Hi bongo',
  61: 'Low bongo',
  62: 'Mute conga',
  63: 'Open conga',
  64: 'Low conga',
  69: 'Cabasa',
  70: 'Maracas',
  75: 'Claves',
  76: 'Hi wood block',
  77: 'Low wood block'
}

const METAL = [205.3, 304.4, 369.6, 522.7, 540, 800]

const drums: InstrumentEntry = {
  def: {
    id: 'drums',
    name: 'Drum Kit',
    description: 'Synthesised kit on the General MIDI drum map: 808, 909 or acoustic-style kicks, snares, hats, toms and cymbals.',
    params: [
      { key: 'kit', label: 'Kit', type: 'select', default: '909', options: [
        { value: '808', label: '808' },
        { value: '909', label: '909' },
        { value: 'acoustic', label: 'Acoustic' }
      ] },
      { key: 'tune', label: 'Tune', type: 'number', default: 0, min: -12, max: 12, step: 0.1, unit: 'st' },
      { key: 'decay', label: 'Decay', type: 'number', default: 100, min: 25, max: 400, step: 1, unit: '%', log: true },
      { key: 'tone', label: 'Tone', type: 'number', default: 60, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'drive', label: 'Drive', type: 'number', default: 10, min: 0, max: 100, step: 1, unit: '%' },
      velocity(70),
      volume(-3)
    ]
  },
  create(ctx, p, out) {
    const nz = noise(ctx)
    const bus = ctx.createGain()
    const toneLp = ctx.createBiquadFilter()
    toneLp.type = 'lowpass'
    toneLp.Q.value = -3
    const drv = ctx.createWaveShaper()
    const setTone = (): void => {
      toneLp.frequency.value = 3000 * Math.pow(20000 / 3000, num(p.tone, 60) / 100)
      const k = 1 + (num(p.drive, 10) / 100) * 8
      const n = 2048
      const c = new Float32Array(n)
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * 2 - 1
        c[i] = Math.tanh(k * x) / Math.tanh(k)
      }
      drv.curve = c
    }
    setTone()
    bus.connect(drv).connect(toneLp).connect(out)
    // Open hats are choked by closed / pedal hats.
    let openHat: { gain: GainNode; stop: (t: number) => void } | null = null
    const live = new Set<AudioScheduledSourceNode>()
    const track = (s: AudioScheduledSourceNode): void => {
      live.add(s)
      s.onended = () => live.delete(s)
    }

    const tone = (freq: number, type: OscillatorType, when: number, env: { a?: number; d: number; peak: number }, dest: AudioNode, sweep?: { to: number; time: number }): OscillatorNode => {
      const o = ctx.createOscillator()
      o.type = type
      o.frequency.setValueAtTime(freq, when)
      if (sweep) o.frequency.exponentialRampToValueAtTime(Math.max(20, sweep.to), when + sweep.time)
      const g = ctx.createGain()
      g.gain.setValueAtTime(0, when)
      g.gain.linearRampToValueAtTime(env.peak, when + (env.a ?? 0.001))
      g.gain.setTargetAtTime(0, when + (env.a ?? 0.001), env.d / 4)
      o.connect(g).connect(dest)
      o.start(when)
      o.stop(when + env.d * 1.8 + 0.05)
      track(o)
      return o
    }
    const hiss = (when: number, filt: { type: BiquadFilterType; f: number; q?: number }[], env: { a?: number; d: number; peak: number }, dest: AudioNode): GainNode => {
      const s = ctx.createBufferSource()
      s.buffer = nz
      let node: AudioNode = s
      for (const f of filt) {
        const b = ctx.createBiquadFilter()
        b.type = f.type
        b.frequency.value = f.f
        b.Q.value = f.q ?? 0.7
        node.connect(b)
        node = b
      }
      const g = ctx.createGain()
      g.gain.setValueAtTime(0, when)
      g.gain.linearRampToValueAtTime(env.peak, when + (env.a ?? 0.0005))
      g.gain.setTargetAtTime(0, when + (env.a ?? 0.0005), env.d / 4)
      node.connect(g).connect(dest)
      s.start(when, Math.random() * 1.5, env.d * 1.8 + 0.05)
      track(s)
      return g
    }
    const metal = (when: number, pitchMul: number, env: { d: number; peak: number }, band: number, dest: AudioNode): GainNode => {
      const sum = ctx.createGain()
      sum.gain.value = 0.16
      for (const f of METAL) {
        const o = ctx.createOscillator()
        o.type = 'square'
        o.frequency.value = f * pitchMul
        o.connect(sum)
        o.start(when)
        o.stop(when + env.d * 1.8 + 0.05)
        track(o)
      }
      const bp = ctx.createBiquadFilter()
      bp.type = 'bandpass'
      bp.frequency.value = band
      bp.Q.value = 0.8
      const hp = ctx.createBiquadFilter()
      hp.type = 'highpass'
      hp.frequency.value = 6500
      const g = ctx.createGain()
      g.gain.setValueAtTime(0, when)
      g.gain.linearRampToValueAtTime(env.peak, when + 0.0005)
      g.gain.setTargetAtTime(0, when + 0.0005, env.d / 4)
      sum.connect(bp).connect(hp).connect(g).connect(dest)
      return g
    }

    const hit = (pitch: number, vel: number, when: number): void => {
      const kit = str(p.kit, '909')
      const t = Math.pow(2, num(p.tune, 0) / 12)
      const dm = num(p.decay, 100) / 100
      const v = velGain(vel, num(p.velocity, 70))
      const acoustic = kit === 'acoustic'
      const choke = (at: number): void => {
        if (openHat) {
          openHat.stop(at)
          openHat = null
        }
      }
      switch (pitch) {
        case 35:
        case 36: {
          const f0 = kit === '808' ? 150 : kit === '909' ? 260 : 120
          const f1 = kit === '808' ? 46 : kit === '909' ? 52 : 58
          const d = (kit === '808' ? 0.9 : kit === '909' ? 0.38 : 0.3) * dm * (pitch === 35 ? 1.2 : 1)
          tone(f0 * t, 'sine', when, { d, peak: 0.95 * v }, bus, { to: f1 * t, time: kit === '808' ? 0.07 : 0.045 })
          hiss(when, [{ type: 'highpass', f: acoustic ? 1500 : 3000 }], { d: 0.012, peak: (acoustic ? 0.5 : 0.3) * v }, bus)
          break
        }
        case 38:
        case 40: {
          const body = acoustic ? 190 : kit === '808' ? 238 : 185
          tone(body * t, 'triangle', when, { d: 0.11 * dm, peak: 0.5 * v }, bus, { to: body * 0.8 * t, time: 0.05 })
          tone(body * 1.73 * t, 'sine', when, { d: 0.07 * dm, peak: 0.25 * v }, bus)
          hiss(when, [{ type: 'highpass', f: 1800 }, { type: 'lowpass', f: 9000 }], { d: (acoustic ? 0.2 : 0.16) * dm * (pitch === 40 ? 1.3 : 1), peak: 0.55 * v }, bus)
          break
        }
        case 37:
        case 75:
        case 76:
        case 77: {
          const f = pitch === 37 ? 1750 : pitch === 75 ? 2500 : pitch === 76 ? 1200 : 900
          tone(f * t, pitch === 37 ? 'triangle' : 'sine', when, { d: 0.035 * dm, peak: 0.5 * v }, bus)
          if (pitch === 37) hiss(when, [{ type: 'bandpass', f: 3500, q: 2 }], { d: 0.02, peak: 0.3 * v }, bus)
          break
        }
        case 39: {
          // Three quick bursts then a short tail.
          for (let i = 0; i < 3; i++) hiss(when + i * 0.011, [{ type: 'bandpass', f: 1200, q: 1.5 }, { type: 'highpass', f: 600 }], { d: 0.012, peak: 0.6 * v }, bus)
          hiss(when + 0.033, [{ type: 'bandpass', f: 1200, q: 1.5 }], { d: 0.16 * dm, peak: 0.5 * v }, bus)
          break
        }
        case 42:
        case 44: {
          choke(when)
          const d = (pitch === 44 ? 0.07 : 0.045) * dm
          if (acoustic) hiss(when, [{ type: 'highpass', f: 7000 }, { type: 'bandpass', f: 10000, q: 0.8 }], { d, peak: 0.45 * v }, bus)
          else metal(when, t, { d, peak: 2.2 * v }, 10000, bus)
          break
        }
        case 46: {
          choke(when)
          const d = 0.45 * dm
          const g = acoustic ? hiss(when, [{ type: 'highpass', f: 6500 }, { type: 'bandpass', f: 9000, q: 0.7 }], { d, peak: 0.4 * v }, bus) : metal(when, t, { d, peak: 1.8 * v }, 9000, bus)
          openHat = {
            gain: g,
            stop: (at) => {
              g.gain.cancelAndHoldAtTime(at)
              g.gain.setTargetAtTime(0, at, 0.006)
            }
          }
          break
        }
        case 41:
        case 43:
        case 45:
        case 47:
        case 48:
        case 50:
        case 60:
        case 61:
        case 62:
        case 63:
        case 64: {
          const map: Record<number, number> = { 41: 82, 43: 98, 45: 110, 47: 131, 48: 147, 50: 175, 60: 400, 61: 300, 62: 330, 63: 280, 64: 210 }
          const f = map[pitch] * t * (kit === '808' ? 0.9 : 1)
          const d = (pitch >= 60 ? 0.18 : 0.42) * dm
          tone(f * 1.6, 'sine', when, { d, peak: 0.75 * v }, bus, { to: f, time: 0.06 })
          if (acoustic || pitch >= 60) hiss(when, [{ type: 'bandpass', f: f * 4, q: 1 }], { d: 0.03, peak: 0.2 * v }, bus)
          break
        }
        case 49:
        case 52:
        case 55:
        case 57: {
          const d = (pitch === 55 ? 0.7 : pitch === 52 ? 1.2 : 1.6) * dm
          metal(when, t * (pitch === 52 ? 0.85 : 1.1), { d, peak: 0.35 * v }, 8000, bus)
          hiss(when, [{ type: 'highpass', f: 5000 }], { d, peak: 0.28 * v }, bus)
          break
        }
        case 51:
        case 59:
        case 53: {
          const d = (pitch === 53 ? 0.9 : 1.2) * dm
          metal(when, t * 1.4, { d, peak: 0.25 * v }, 7000, bus)
          if (pitch === 53) tone(2300 * t, 'sine', when, { d: d * 0.6, peak: 0.25 * v }, bus)
          hiss(when, [{ type: 'highpass', f: 8000 }], { d: d * 0.5, peak: 0.08 * v }, bus)
          break
        }
        case 56: {
          const g = ctx.createGain()
          const bp = ctx.createBiquadFilter()
          bp.type = 'bandpass'
          bp.frequency.value = 800 * t
          bp.Q.value = 2
          g.connect(bp).connect(bus)
          tone(540 * t, 'square', when, { d: 0.28 * dm, peak: 0.3 * v }, g)
          tone(800 * t, 'square', when, { d: 0.28 * dm, peak: 0.3 * v }, g)
          break
        }
        case 54:
        case 69:
        case 70: {
          const d = (pitch === 54 ? 0.18 : 0.06) * dm
          hiss(when, [{ type: 'highpass', f: pitch === 70 ? 5000 : 6500 }], { a: pitch === 70 ? 0.01 : 0.001, d, peak: 0.35 * v }, bus)
          if (pitch === 54) metal(when, t * 2, { d, peak: 0.2 * v }, 11000, bus)
          break
        }
        default:
          // Anything else: a short pitched blip, so every note makes a sound.
          tone(midiHz(pitch), 'triangle', when, { d: 0.12 * dm, peak: 0.35 * v }, bus)
      }
    }
    return {
      noteOn: (pitch, vel, when) => hit(pitch, vel, when),
      noteOff: () => {},
      allOff(when) {
        const at = when ?? ctx.currentTime
        for (const s of live) {
          try {
            s.stop(at)
          } catch {
            /* ended */
          }
        }
        live.clear()
      },
      set(key) {
        if (key === 'tone' || key === 'drive') setTone()
      },
      dispose: () => bus.disconnect()
    }
  }
}

// ─── Sampler ─────────────────────────────────────────────────────────────────

const sampler: InstrumentEntry = {
  def: {
    id: 'sampler',
    name: 'Sampler',
    description: 'Plays any audio from your library across the keyboard: root note, envelope, loop and start point.',
    params: [
      { key: 'root', label: 'Root', type: 'number', default: 60, min: 0, max: 127, step: 1 },
      { key: 'tune', label: 'Tune', type: 'number', default: 0, min: -24, max: 24, step: 0.01, unit: 'st' },
      { key: 'start', label: 'Start', type: 'number', default: 0, min: 0, max: 99, step: 0.1, unit: '%' },
      { key: 'loop', label: 'Loop', type: 'bool', default: false },
      { key: 'loopStart', label: 'Loop in', type: 'number', default: 10, min: 0, max: 99, step: 0.1, unit: '%' },
      { key: 'loopEnd', label: 'Loop out', type: 'number', default: 90, min: 1, max: 100, step: 0.1, unit: '%' },
      { key: 'oneShot', label: 'One-shot', type: 'bool', default: false },
      ...adsr(2, 1000, 100, 200),
      velocity(60),
      volume(-3)
    ]
  },
  create(ctx, p, out, sample) {
    const pool = new VoicePool(32)
    return {
      noteOn(pitch, vel, when) {
        if (!sample) return
        const src = ctx.createBufferSource()
        src.buffer = sample
        src.playbackRate.value = Math.pow(2, (pitch - num(p.root, 60) + num(p.tune, 0)) / 12)
        const dur = sample.duration
        const loop = bool(p.loop)
        if (loop) {
          src.loop = true
          src.loopStart = (num(p.loopStart, 10) / 100) * dur
          src.loopEnd = Math.max(src.loopStart + 0.01, (num(p.loopEnd, 90) / 100) * dur)
        }
        const amp = ctx.createGain()
        envelope(amp.gain, when, 0.9 * velGain(vel, num(p.velocity, 60)), num(p.attack, 2) / 1000, num(p.decay, 1000) / 1000, num(p.sustain, 100) / 100)
        src.connect(amp).connect(out)
        src.start(when, (num(p.start, 0) / 100) * dur)
        const v: Voice = {
          pitch,
          start: when,
          done: false,
          release(t) {
            if (bool(p.oneShot) && !loop) return
            stopAll([src], releaseEnv(amp.gain, t, num(p.release, 200) / 1000))
          },
          kill(t) {
            amp.gain.cancelAndHoldAtTime(t)
            amp.gain.setTargetAtTime(0, t, 0.004)
            stopAll([src], t + 0.03)
          }
        }
        src.onended = () => {
          v.done = true
          amp.disconnect()
        }
        pool.add(v, when)
      },
      noteOff: (pitch, when) => pool.release(pitch, when),
      allOff: (when) => pool.allOff(when ?? ctx.currentTime)
    }
  }
}

// ─── Registry ────────────────────────────────────────────────────────────────

export const INSTRUMENTS: InstrumentEntry[] = [synth, keys, bass, drums, sampler]

export async function createInstrument(ctx: BaseAudioContext, instrument: DawInstrument, sample?: AudioBuffer): Promise<InstrumentInstance> {
  const entry = INSTRUMENTS.find((i) => i.def.id === instrument.type) ?? synth
  const params: FxParams = { ...defaultsOf(entry.def.params), ...(instrument.params ?? {}) }
  for (const spec of entry.def.params) params[spec.key] = sanitize(spec, params[spec.key])
  const output = ctx.createGain()
  output.gain.value = dbToGain(num(params.volume, -6))
  const inner = entry.create(ctx, params, output, sample)
  return {
    output,
    noteOn: (pitch, velocity, when) => inner.noteOn(clamp(Math.round(pitch), 0, 127), clamp(velocity, 0, 1), Math.max(when, ctx.currentTime)),
    noteOff: (pitch, when) => inner.noteOff(clamp(Math.round(pitch), 0, 127), Math.max(when, ctx.currentTime)),
    allOff: (when) => inner.allOff(when),
    set(key, value) {
      const spec = entry.def.params.find((s) => s.key === key)
      if (!spec) return
      params[key] = sanitize(spec, value)
      if (key === 'volume') output.gain.setTargetAtTime(dbToGain(num(params.volume, -6)), ctx.currentTime, 0.02)
      inner.set?.(key, params[key])
    },
    dispose() {
      inner.allOff(ctx.currentTime)
      inner.dispose?.()
      output.disconnect()
    }
  }
}
