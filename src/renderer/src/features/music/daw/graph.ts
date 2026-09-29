// Web Audio building blocks shared by live playback (engine.ts) and offline export (export.ts):
// the per-track chain (input → effects → volume → pan → mute → meter), clip scheduling (offset / trim /
// reverse / warp rate / fades / gain), MIDI note events, automation curves and metronome clicks.
import type { DawAutomation, DawClip, DawProject, DawTrack } from '@shared/music'
import type { FxInstance } from './contract'
import { automationAt, beatSec, clipRate, quarterSec } from './model'

/** Timeline [from, to) plays from context time `at`. */
export interface Pass {
  from: number
  to: number
  at: number
}

// ─── Chains ──────────────────────────────────────────────────────────────────

export interface Chain {
  /** Clips and the instrument connect here. */
  input: GainNode
  volume: GainNode
  pan: StereoPannerNode
  mute: GainNode
  meter?: AnalyserNode
  /** The chain's last node (connect it to the bus). */
  out: AudioNode
  /** Connections made through the effect section (undone on rewire). */
  links: [AudioNode, AudioNode][]
}

export function makeChain(ctx: BaseAudioContext, meter: boolean): Chain {
  const input = ctx.createGain()
  const volume = ctx.createGain()
  const pan = ctx.createStereoPanner()
  const mute = ctx.createGain()
  volume.connect(pan)
  pan.connect(mute)
  let out: AudioNode = mute
  let an: AnalyserNode | undefined
  if (meter) {
    an = ctx.createAnalyser()
    an.fftSize = 1024
    an.smoothingTimeConstant = 0
    mute.connect(an)
    out = an
  }
  const chain: Chain = { input, volume, pan, mute, meter: an, out, links: [] }
  wireFx(chain, [])
  return chain
}

/** input → each (active) effect in order → volume. */
export function wireFx(chain: Chain, fx: FxInstance[]): void {
  for (const [a, b] of chain.links) {
    try {
      a.disconnect(b)
    } catch {
      /* already gone */
    }
  }
  chain.links = []
  let prev: AudioNode = chain.input
  for (const f of fx) {
    prev.connect(f.input)
    chain.links.push([prev, f.input])
    prev = f.output
  }
  prev.connect(chain.volume)
  chain.links.push([prev, chain.volume])
}

export function disposeChain(chain: Chain): void {
  for (const n of [chain.input, chain.volume, chain.pan, chain.mute, chain.meter]) {
    try {
      n?.disconnect()
    } catch {
      /* ignore */
    }
  }
}

/** Peak level (0–1) of what went through an analyser in its last window. */
export function peakOf(an: AnalyserNode | undefined, scratch: Float32Array<ArrayBuffer>): number {
  if (!an) return 0
  an.getFloatTimeDomainData(scratch)
  let m = 0
  for (let i = 0; i < scratch.length; i++) {
    const v = Math.abs(scratch[i])
    if (v > m) m = v
  }
  return Math.min(1, m)
}

/** Muted or silenced by another track's solo. */
export function isSilenced(track: DawTrack, anySolo: boolean): boolean {
  return !!track.mute || (anySolo && !track.solo)
}

// ─── Buffers ─────────────────────────────────────────────────────────────────

const reversedCache = new WeakMap<AudioBuffer, AudioBuffer>()

export function reversed(buf: AudioBuffer): AudioBuffer {
  let r = reversedCache.get(buf)
  if (r) return r
  r = new AudioBuffer({ length: buf.length, numberOfChannels: buf.numberOfChannels, sampleRate: buf.sampleRate })
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const src = buf.getChannelData(ch)
    const dst = r.getChannelData(ch)
    for (let i = 0, n = src.length; i < n; i++) dst[i] = src[n - 1 - i]
  }
  reversedCache.set(buf, r)
  return r
}

/** Which asset a clip plays: a warp render made with keepPitch replaces the source. */
export function clipSource(clip: DawClip): { assetId?: string; stretched: boolean } {
  const w = clip.warp
  if (w?.on && w.keepPitch && w.stretchedAssetId) return { assetId: w.stretchedAssetId, stretched: true }
  return { assetId: clip.assetId, stretched: false }
}

// ─── Clips ───────────────────────────────────────────────────────────────────

export interface Scheduled {
  src: AudioScheduledSourceNode
  gain: GainNode
}

/**
 * Play the part of an audio clip that falls in the pass. `buf` = the decoded source (not reversed —
 * this handles reverse). Returns the nodes (for stopping), or null when nothing of it plays.
 */
export function scheduleAudioClip(ctx: BaseAudioContext, clip: DawClip, buf: AudioBuffer, dest: AudioNode, pass: Pass, bpm: number, stretched: boolean): Scheduled | null {
  if (clip.muted || clip.duration <= 0) return null
  const cEnd = clip.start + clip.duration
  const a = Math.max(clip.start, pass.from)
  const b = Math.min(cEnd, pass.to)
  if (b - a < 1e-4) return null
  const r = clipRate(clip, bpm)
  const into = a - clip.start
  const len = b - a
  const when = pass.at + (a - pass.from)
  // Forward source position (seconds of the original) at timeline offset u into the clip.
  const fwd = (u: number): number => (clip.reverse ? clip.offset + (clip.duration - u) * r : clip.offset + u * r)
  const scale = stretched ? 1 / r : 1
  const source = clip.reverse ? reversed(buf) : buf
  const srcRate = stretched ? 1 : r
  const pos = clip.reverse ? buf.duration - fwd(into) * scale : fwd(into) * scale
  if (pos >= buf.duration - 1e-4 || pos + len * srcRate <= 0) return null
  const src = ctx.createBufferSource()
  src.buffer = source
  src.playbackRate.value = srcRate
  const gain = ctx.createGain()
  src.connect(gain)
  gain.connect(dest)
  applyFades(gain.gain, clip, into, len, when)
  src.start(Math.max(when, 0), Math.max(0, pos), len * srcRate)
  src.stop(when + len + 0.01)
  return { src, gain }
}

/** Clip gain with its fade-in / fade-out ramps from `into` seconds for `len` seconds. */
function applyFades(g: AudioParam, clip: DawClip, into: number, len: number, when: number): void {
  const gain = clip.gain ?? 1
  const fi = Math.min(clip.fadeIn ?? 0, clip.duration)
  const fo = Math.min(clip.fadeOut ?? 0, clip.duration)
  const env = (u: number): number => gain * (fi > 0 ? Math.min(1, u / fi) : 1) * (fo > 0 ? Math.min(1, Math.max(0, (clip.duration - u) / fo)) : 1)
  const at = (u: number): number => when + (u - into)
  const end = into + len
  g.setValueAtTime(env(into), Math.max(0, when))
  if (fi > 0 && into < fi) g.linearRampToValueAtTime(env(Math.min(fi, end)), at(Math.min(fi, end)))
  if (fo > 0) {
    const foStart = clip.duration - fo
    if (foStart > into && foStart < end) g.setValueAtTime(env(foStart), at(foStart))
    if (end > Math.max(into, foStart)) g.linearRampToValueAtTime(env(end), at(end))
  }
}

// ─── MIDI ────────────────────────────────────────────────────────────────────

export interface NoteEvent {
  /** Timeline seconds. */
  time: number
  on: boolean
  pitch: number
  velocity: number
}

/** Note on/off events of a MIDI track inside [from, to), in time order (offs first at equal times). */
export function midiEvents(p: Pick<DawProject, 'bpm'>, track: DawTrack, from: number, to: number): NoteEvent[] {
  const q = quarterSec(p)
  const out: NoteEvent[] = []
  for (const clip of track.clips) {
    if (clip.muted || !clip.notes?.length) continue
    const cEnd = clip.start + clip.duration
    if (cEnd <= from || clip.start >= to) continue
    const base = clip.start - clip.offset
    for (const n of clip.notes) {
      const on = base + n.startBeats * q
      if (on < clip.start - 1e-6 || on >= cEnd || on < from || on >= to) continue
      const off = Math.min(on + Math.max(0.01, n.lengthBeats * q), cEnd, to)
      const velocity = Math.max(0.01, Math.min(1, n.velocity * (clip.gain ?? 1)))
      out.push({ time: on, on: true, pitch: n.pitch, velocity }, { time: off, on: false, pitch: n.pitch, velocity: 0 })
    }
  }
  return out.sort((a, b) => a.time - b.time || Number(a.on) - Number(b.on))
}

// ─── Automation ──────────────────────────────────────────────────────────────

/** Active lane for a target (on, with points). */
export function laneFor(auto: DawAutomation[] | undefined, target: string): DawAutomation | undefined {
  const a = auto?.find((x) => x.target === target)
  return a?.on && a.points.length ? a : undefined
}

/** Write a lane's curve for a pass onto an AudioParam. */
export function scheduleLane(param: AudioParam, lane: DawAutomation, pass: Pass, fallback: number): void {
  const pts = [...lane.points].sort((a, b) => a.time - b.time)
  const t0 = pass.at
  const map = (t: number): number => pass.at + (t - pass.from)
  // Just after t0: the previous loop turn's last ramp ends exactly at t0 and must stay.
  param.cancelScheduledValues(Math.max(0, t0) + 1e-4)
  param.setValueAtTime(automationAt(pts, pass.from, fallback), Math.max(0, t0))
  for (let i = 0; i < pts.length; i++) {
    const b = pts[i]
    if (b.time <= pass.from) continue
    if (b.time > pass.to) {
      // The segment that runs past the pass end: land on its value at the end.
      param.linearRampToValueAtTime(automationAt(pts, pass.to, fallback), map(pass.to))
      break
    }
    const a = pts[i - 1]
    if (!a || a.curve === 'linear' || !a.curve) param.linearRampToValueAtTime(b.value, map(b.time))
    else if (a.curve === 'step') param.setValueAtTime(b.value, map(b.time))
    else {
      // Smooth: a short cosine curve from the segment's (visible) start.
      const s = Math.max(a.time, pass.from)
      const n = 24
      const curve = new Float32Array(n)
      for (let k = 0; k < n; k++) curve[k] = automationAt(pts, s + ((b.time - s) * k) / (n - 1), fallback)
      const dur = b.time - s
      if (dur > 0.005) param.setValueCurveAtTime(curve, map(s) + 0.0001, dur - 0.0002)
      param.setValueAtTime(b.value, map(b.time))
    }
  }
}

// ─── Metronome ───────────────────────────────────────────────────────────────

export type ClickSound = 'click' | 'wood' | 'beep'

let noise: AudioBuffer | null = null

export function click(ctx: BaseAudioContext, dest: AudioNode, when: number, accent: boolean, sound: ClickSound, volume: number): void {
  const g = ctx.createGain()
  g.connect(dest)
  const peak = Math.max(0.0001, volume * (accent ? 1 : 0.62))
  const len = sound === 'beep' ? 0.08 : 0.045
  g.gain.setValueAtTime(0.0001, when)
  g.gain.exponentialRampToValueAtTime(peak, when + 0.002)
  g.gain.exponentialRampToValueAtTime(0.0001, when + len)
  if (sound === 'wood') {
    if (!noise || noise.sampleRate !== ctx.sampleRate) {
      noise = new AudioBuffer({ length: Math.round(ctx.sampleRate * 0.06), numberOfChannels: 1, sampleRate: ctx.sampleRate })
      const d = noise.getChannelData(0)
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1
    }
    const src = ctx.createBufferSource()
    src.buffer = noise
    const bp = ctx.createBiquadFilter()
    bp.type = 'bandpass'
    bp.frequency.value = accent ? 2600 : 1800
    bp.Q.value = 6
    src.connect(bp)
    bp.connect(g)
    src.start(when)
    src.stop(when + len + 0.01)
    return
  }
  const osc = ctx.createOscillator()
  osc.type = sound === 'beep' ? 'sine' : 'square'
  osc.frequency.value = sound === 'beep' ? (accent ? 1320 : 880) : accent ? 2000 : 1500
  osc.connect(g)
  osc.start(when)
  osc.stop(when + len + 0.01)
}

/** Timeline times of metronome clicks in [from, to), with bar accents. */
export function clicksIn(p: Pick<DawProject, 'bpm' | 'timeSignature'>, from: number, to: number): { time: number; accent: boolean }[] {
  const b = beatSec(p)
  const out: { time: number; accent: boolean }[] = []
  let i = Math.ceil(from / b - 1e-6)
  for (let t = i * b; t < to; i++, t = i * b) out.push({ time: t, accent: i % p.timeSignature[0] === 0 })
  return out
}
