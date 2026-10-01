// Sounds to try a plugin on while it's being made (Create a plugin), when no track with audio is at hand: short
// loops synthesized here in plain JS — drums, a synth arpeggio, a bass line, a sung "ah", strummed guitar — so
// nothing has to be downloaded. Built once per sample rate, ~5 s each, about equally loud (−18 dB RMS, peaks ≤ −3 dBFS).
export type TestSound = 'drums' | 'synth' | 'bass' | 'voice' | 'guitar'

export const TEST_SOUNDS: { id: TestSound; label: string }[] = [
  { id: 'drums', label: 'Drums' },
  { id: 'synth', label: 'Synth' },
  { id: 'bass', label: 'Bass' },
  { id: 'voice', label: 'Voice' },
  { id: 'guitar', label: 'Guitar' }
]

const BPM = 100
const BEAT = 60 / BPM
/** Two bars of 4/4. */
const LENGTH = BEAT * 8

/** Seeded noise so the loops are the same every time. */
function noise(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return (s / 4294967296) * 2 - 1
  }
}

const midiHz = (p: number): number => 440 * Math.pow(2, (p - 69) / 12)

function drums(L: Float32Array, R: Float32Array, sr: number): void {
  const rnd = noise(7)
  const add = (t0: number, fn: (t: number) => number, dur: number, pan = 0): void => {
    const i0 = Math.floor(t0 * sr)
    const n = Math.floor(dur * sr)
    for (let i = 0; i < n && i0 + i < L.length; i++) {
      const v = fn(i / sr)
      L[i0 + i] += v * (1 - Math.max(0, pan))
      R[i0 + i] += v * (1 + Math.min(0, pan))
    }
  }
  for (let b = 0; b < 8; b++) {
    const t = b * BEAT
    // Kick on 1 and 3 (and a pickup), snare on 2 and 4, hats on eighths.
    if (b % 2 === 0 || b === 7) {
      let ph = 0
      add(t + (b === 7 ? BEAT * 0.5 : 0), (x) => {
        const f = 45 + 110 * Math.exp(-x * 28)
        ph += (2 * Math.PI * f) / sr
        return Math.sin(ph) * Math.exp(-x * 7) * 0.95
      }, 0.5)
    }
    if (b % 2 === 1) {
      let lp = 0
      add(t, (x) => {
        const n = rnd()
        lp += 0.45 * (n - lp)
        return (lp * 0.7 + Math.sin(2 * Math.PI * 185 * x) * 0.35) * Math.exp(-x * 16) * 0.75
      }, 0.3)
    }
    for (const half of [0, 0.5]) {
      let hp = 0
      let last = 0
      add(t + half * BEAT, (x) => {
        const n = rnd()
        hp = 0.85 * (hp + n - last)
        last = n
        return hp * Math.exp(-x * (half ? 55 : 38)) * (half ? 0.22 : 0.3)
      }, 0.12, 0.35)
    }
  }
}

function synth(L: Float32Array, R: Float32Array, sr: number): void {
  // A minor arpeggio in sixteenths, a saw through a gentle low-pass, slight stereo detune.
  const notes = [57, 60, 64, 69, 64, 60, 57, 60, 55, 59, 62, 67, 62, 59, 55, 59]
  const step = BEAT / 4
  let lpL = 0
  let lpR = 0
  for (let s = 0; s < 32; s++) {
    const f = midiHz(notes[s % notes.length] + 12)
    const i0 = Math.floor(s * step * sr)
    const n = Math.floor(step * 1.6 * sr)
    for (let i = 0; i < n && i0 + i < L.length; i++) {
      const x = i / sr
      const env = Math.min(1, x * 400) * Math.exp(-x * 9)
      const sawL = ((x * f) % 1) * 2 - 1
      const sawR = ((x * f * 1.004) % 1) * 2 - 1
      lpL += 0.18 * (sawL - lpL)
      lpR += 0.18 * (sawR - lpR)
      L[i0 + i] += lpL * env * 0.32
      R[i0 + i] += lpR * env * 0.32
    }
  }
}

function bass(L: Float32Array, R: Float32Array, sr: number): void {
  const line = [33, 33, 45, 33, 36, 36, 31, 31]
  for (let b = 0; b < 8; b++) {
    const f = midiHz(line[b])
    const i0 = Math.floor(b * BEAT * sr)
    const n = Math.floor(BEAT * 0.92 * sr)
    let ph = 0
    for (let i = 0; i < n && i0 + i < L.length; i++) {
      const x = i / sr
      ph += (2 * Math.PI * f) / sr
      const env = Math.min(1, x * 200) * (1 - x / (BEAT * 0.92)) ** 0.6
      // A rounded square-ish tone: sine with a little odd harmonic.
      const v = (Math.sin(ph) + 0.25 * Math.sin(3 * ph) + 0.08 * Math.sin(5 * ph)) * env * 0.55
      L[i0 + i] += v
      R[i0 + i] += v
    }
  }
}

function voice(L: Float32Array, R: Float32Array, sr: number): void {
  // A sung "ah" over a short melody: a glottal pulse train through three formant resonators, vibrato.
  const melody = [64, 67, 69, 67, 64, 62, 64, 64]
  const formants = [
    [730, 90, 1],
    [1090, 110, 0.5],
    [2440, 160, 0.25]
  ]
  const state = formants.map(() => ({ y1: 0, y2: 0 }))
  let ph = 0
  let hp = 0
  let last = 0
  for (let i = 0; i < L.length; i++) {
    const t = i / sr
    const b = Math.min(7, Math.floor(t / BEAT))
    const local = t - b * BEAT
    const f0 = midiHz(melody[b]) * (1 + 0.012 * Math.sin(2 * Math.PI * 5.2 * t) * Math.min(1, local * 3))
    ph += f0 / sr
    const pulse = ph % 1 < 0.06 ? 1 : 0
    let out = 0
    formants.forEach(([fc, bw, g], k) => {
      const r = Math.exp((-Math.PI * bw) / sr)
      const a1 = 2 * r * Math.cos((2 * Math.PI * fc) / sr)
      const a2 = -r * r
      const s = state[k]
      const y = pulse * (1 - r) + a1 * s.y1 + a2 * s.y2
      s.y2 = s.y1
      s.y1 = y
      out += y * g
    })
    const env = Math.min(1, local * 12) * Math.min(1, (BEAT - local) * 10)
    // The pulse train carries DC: a gentle high-pass takes it out.
    hp = out - last + 0.995 * hp
    last = out
    L[i] += hp * env * 0.9
    R[i] += hp * env * 0.9
  }
}

function guitar(L: Float32Array, R: Float32Array, sr: number): void {
  // Karplus-Strong strums: Am, F, C, G, one per two beats, strings a few ms apart.
  const chords = [
    [45, 52, 57, 60, 64],
    [41, 48, 53, 57, 60],
    [48, 52, 55, 60, 64],
    [43, 47, 50, 55, 59]
  ]
  const rnd = noise(3)
  chords.forEach((chord, c) => {
    chord.forEach((p, k) => {
      const f = midiHz(p)
      const period = Math.max(2, Math.round(sr / f))
      const buf = new Float32Array(period)
      for (let i = 0; i < period; i++) buf[i] = rnd() * 0.5
      const i0 = Math.floor((c * 2 * BEAT + k * 0.012) * sr)
      const n = Math.floor(2 * BEAT * sr)
      let idx = 0
      const pan = (k - 2) * 0.15
      for (let i = 0; i < n && i0 + i < L.length; i++) {
        const next = (idx + 1) % period
        const v = buf[idx]
        buf[idx] = 0.996 * 0.5 * (buf[idx] + buf[next])
        idx = next
        L[i0 + i] += v * 0.42 * (1 - Math.max(0, pan))
        R[i0 + i] += v * 0.42 * (1 + Math.min(0, pan))
      }
    })
  })
}

const MAKERS: Record<TestSound, (L: Float32Array, R: Float32Array, sr: number) => void> = { drums, synth, bass, voice, guitar }

/** The loop as raw stereo samples (also usable off the audio graph, e.g. to audition a design in code). */
export function renderTestSound(sound: TestSound, sampleRate: number, seconds = LENGTH): { L: Float32Array<ArrayBuffer>; R: Float32Array<ArrayBuffer> } {
  const n = Math.ceil(Math.min(seconds, LENGTH) * sampleRate)
  const L = new Float32Array(Math.ceil(LENGTH * sampleRate))
  const R = new Float32Array(L.length)
  MAKERS[sound](L, R, sampleRate)
  // About equally loud (−18 dB RMS), peaks never above −3 dBFS.
  let peak = 0
  let sum = 0
  for (let i = 0; i < L.length; i++) {
    peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]))
    sum += L[i] * L[i] + R[i] * R[i]
  }
  const rms = Math.sqrt(sum / (2 * L.length))
  const g = peak > 0 && rms > 0 ? Math.min(0.708 / peak, 0.126 / rms) : 1
  for (let i = 0; i < L.length; i++) {
    L[i] *= g
    R[i] *= g
  }
  return { L: L.subarray(0, n), R: R.subarray(0, n) }
}

const cache = new Map<string, AudioBuffer>()

/** A two-bar loop of `sound` for this context's sample rate (built once). */
export function testSound(ctx: BaseAudioContext, sound: TestSound): AudioBuffer {
  const key = `${sound}@${ctx.sampleRate}`
  const hit = cache.get(key)
  if (hit) return hit
  const { L, R } = renderTestSound(sound, ctx.sampleRate)
  const buf = ctx.createBuffer(2, L.length, ctx.sampleRate)
  buf.copyToChannel(L, 0)
  buf.copyToChannel(R, 1)
  cache.set(key, buf)
  return buf
}
