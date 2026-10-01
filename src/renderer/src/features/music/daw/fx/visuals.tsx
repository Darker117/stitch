// The live visual at the top of each effect card (and, still, on the plugin browser's cards): transfer
// curves, EQ/filter responses with a spectrum, delay taps, reverb and IR envelopes, LFO motion, gate and
// limiter level history. Live data comes from the effect's instance (`extras`), everything else from params.
import { useMemo, useRef, useState } from 'react'
import { ArrowRight, Braces, RotateCcw } from 'lucide-react'
import type { DawPlugin } from '@shared/music'
import { cn } from '@/lib/utils'
import { biquadResponse, clamp, dbToGain, decayEnvelope, gainToDb, logFreqs, makeIR, num, shapeAt, spaceDecay, str, type FxInstanceX, type FxParams, type FxValue } from './dsp'
import { compressorCurve } from './effects/dynamics'
import { reverbDecay } from './effects/space'
import { EQ_BANDS, eqBiquad, resonanceQ } from './effects/tone'
import { builtinEffectName } from './plugins'
import { divisionSeconds } from './tempo'
import { alpha, analyserPeak, colors, curve, FxCanvas, grid, type Draw } from './ui'

export interface VisualProps {
  type: string
  params: FxParams
  instance?: FxInstanceX
  /** Browser card: no live data, no dragging. */
  still?: boolean
  onParam?: (key: string, v: FxValue) => void
  /** EQ: the band the knobs edit. */
  band?: number
  onBand?: (band: number) => void
  plugin?: DawPlugin
  className?: string
}

const F_LO = 20
const F_HI = 20000
const fx = (f: number, w: number): number => (Math.log(f / F_LO) / Math.log(F_HI / F_LO)) * w
const xf = (x: number, w: number): number => F_LO * Math.pow(F_HI / F_LO, clamp(x / w, 0, 1))

/** Scrolling level history for gate / limiter visuals. */
function useHistory(n: number): { push: (v: number) => void; data: () => Float32Array } {
  const ref = useRef({ buf: new Float32Array(n).fill(-90), i: 0, last: 0 })
  return {
    push(v) {
      const r = ref.current
      const now = performance.now()
      if (now - r.last < 30) return
      r.last = now
      r.buf[r.i] = v
      r.i = (r.i + 1) % n
    },
    data() {
      const r = ref.current
      const out = new Float32Array(n)
      for (let k = 0; k < n; k++) out[k] = r.buf[(r.i + k) % n]
      return out
    }
  }
}

function label(g: CanvasRenderingContext2D, text: string, x: number, y: number, align: CanvasTextAlign = 'left', color?: string): void {
  g.font = '600 9.5px Inter Variable, system-ui, sans-serif'
  g.fillStyle = color ?? colors().fg3
  g.textAlign = align
  g.textBaseline = 'alphabetic'
  g.fillText(text, x, y)
}

function meterBar(g: CanvasRenderingContext2D, w: number, h: number, grDb: number): void {
  const p = colors()
  const bw = 4
  const x = w - bw - 3
  g.fillStyle = 'rgba(255,255,255,0.06)'
  g.fillRect(x, 4, bw, h - 8)
  const amt = clamp(-grDb / 24, 0, 1)
  g.fillStyle = p.accent
  g.fillRect(x, 4, bw, (h - 8) * amt)
}

// ─── Per-effect drawings ─────────────────────────────────────────────────────

function drawCompressor(p: FxParams, inst: FxInstanceX | undefined, buf: Float32Array<ArrayBuffer>): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 6, 6)
    const T = num(p.threshold, -18)
    const R = num(p.ratio, 4)
    const K = num(p.knee, 6)
    const M = num(p.makeup, 0)
    const X = (db: number): number => ((db + 60) / 60) * (w - 10)
    const Y = (db: number): number => h - ((db + 60) / 60) * h
    g.strokeStyle = 'rgba(255,255,255,0.12)'
    g.setLineDash([3, 3])
    g.beginPath()
    g.moveTo(X(-60), Y(-60))
    g.lineTo(X(0), Y(0))
    g.stroke()
    g.setLineDash([])
    const pts: [number, number][] = []
    for (let db = -60; db <= 0; db += 0.5) pts.push([X(db), Y(clamp(compressorCurve(db, T, R, K) + M, -60, 6))])
    curve(g, pts, w, h, { fill: true })
    // Threshold marker.
    g.fillStyle = c.accent
    g.beginPath()
    g.arc(X(T), Y(clamp(T + M, -60, 6)), 3, 0, Math.PI * 2)
    g.fill()
    if (inst) {
      const lvl = clamp(gainToDb(analyserPeak(inst.extras?.inputAnalyser, buf)), -60, 0)
      if (lvl > -59) {
        g.fillStyle = c.fg
        g.beginPath()
        g.arc(X(lvl), Y(clamp(compressorCurve(lvl, T, R, K) + M, -60, 6)), 3.5, 0, Math.PI * 2)
        g.fill()
      }
      meterBar(g, w, h, inst.meter?.() ?? 0)
    }
    label(g, '-60', 3, h - 3)
    label(g, '0 dB', w - 12, h - 3, 'right')
  }
}

function drawGate(p: FxParams, inst: FxInstanceX | undefined, hist: ReturnType<typeof useHistory>, buf: Float32Array<ArrayBuffer>): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 6, 4)
    const T = num(p.threshold, -45)
    const F = num(p.floor, -80)
    const Y = (db: number): number => h - ((clamp(db, -80, 0) + 80) / 80) * h
    if (inst) {
      hist.push(gainToDb(analyserPeak(inst.extras?.inputAnalyser, buf)))
      const d = hist.data()
      const bw = w / d.length
      const open = (inst.extras?.state?.() as { open?: boolean } | undefined)?.open
      for (let i = 0; i < d.length; i++) {
        const y = Y(d[i])
        g.fillStyle = d[i] >= T ? alpha(c.accent, 0.75) : 'rgba(255,255,255,0.14)'
        g.fillRect(i * bw, y, Math.max(1, bw - 1), h - y)
      }
      g.fillStyle = open ? c.success : 'rgba(255,255,255,0.18)'
      g.beginPath()
      g.arc(w - 8, 8, 3.5, 0, Math.PI * 2)
      g.fill()
    } else {
      // Still: output vs input — nothing below the threshold, straight through above it.
      const X = (db: number): number => ((db + 80) / 80) * w
      const pts: [number, number][] = []
      for (let db = -80; db <= 0; db += 0.5) pts.push([X(db), Y(db >= T ? db : Math.max(-80, db + F))])
      curve(g, pts, w, h, { fill: true })
    }
    g.strokeStyle = c.accent
    g.lineWidth = 1
    g.setLineDash([4, 3])
    g.beginPath()
    g.moveTo(0, Y(T) + 0.5)
    g.lineTo(w, Y(T) + 0.5)
    g.stroke()
    g.setLineDash([])
    label(g, `${T.toFixed(0)} dB`, 4, Y(T) - 3, 'left', c.accent)
  }
}

function drawLimiter(p: FxParams, inst: FxInstanceX | undefined, hist: ReturnType<typeof useHistory>, buf: Float32Array<ArrayBuffer>): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 6, 4)
    const ceil = num(p.ceiling, -1)
    const gain = num(p.gain, 0)
    const Y = (db: number): number => h - ((clamp(db, -36, 0) + 36) / 36) * h
    if (inst) {
      hist.push(gainToDb(analyserPeak(inst.extras?.outputAnalyser, buf)))
      const d = hist.data()
      const pts: [number, number][] = Array.from(d, (v, i) => [(i / (d.length - 1)) * (w - 10), Y(v)])
      curve(g, pts, w - 10, h, { fill: true })
      meterBar(g, w, h, inst.meter?.() ?? 0)
    } else {
      const X = (db: number): number => ((db + 36) / 36) * w
      const pts: [number, number][] = []
      for (let db = -36; db <= 0; db += 0.5) pts.push([X(db), Y(Math.min(db + gain, ceil))])
      curve(g, pts, w, h, { fill: true })
    }
    g.strokeStyle = c.danger
    g.setLineDash([4, 3])
    g.beginPath()
    g.moveTo(0, Y(ceil) + 0.5)
    g.lineTo(w, Y(ceil) + 0.5)
    g.stroke()
    g.setLineDash([])
    label(g, `ceiling ${ceil.toFixed(1)} dB`, 4, Y(ceil) + 11, 'left', c.danger)
  }
}

function delaySeconds(p: FxParams): number {
  return str(p.mode, 'tempo') === 'tempo' ? divisionSeconds(str(p.division, '1/8d')) : num(p.time, 350) / 1000
}

function drawDelay(p: FxParams): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 8, 4)
    const T = delaySeconds(p)
    const fb = num(p.feedback, 35) / 100
    const mix = num(p.mix, 30) / 100
    const pp = p.pingpong === true
    const span = Math.max(1.2, T * 7)
    const X = (t: number): number => 6 + (t / span) * (w - 12)
    const mid = h / 2
    // The dry hit.
    g.fillStyle = c.fg2
    g.fillRect(X(0) - 1.5, mid - (h / 2 - 8), 3, h - 16)
    const tone = clamp(Math.log(num(p.tone, 6000) / 300) / Math.log(20000 / 300), 0, 1)
    for (let n = 1; X(n * T) < w - 4 && n < 40; n++) {
      const amp = mix * Math.pow(fb, n - 1) * (pp ? 1 : 1)
      if (amp < 0.01) break
      const bh = (h / 2 - 8) * Math.min(1, amp * 1.6)
      const col = pp ? (n % 2 ? c.accent : c.accent2) : c.accent
      g.fillStyle = alpha(col, 0.35 + 0.6 * Math.pow(tone, n / 3))
      if (pp) {
        if (n % 2) g.fillRect(X(n * T) - 1.5, mid - bh, 3, bh)
        else g.fillRect(X(n * T) - 1.5, mid, 3, bh)
      } else g.fillRect(X(n * T) - 1.5, mid - bh, 3, bh * 2)
    }
    label(g, T >= 1 ? `${T.toFixed(2)} s` : `${Math.round(T * 1000)} ms`, w - 4, 11, 'right', c.fg2)
    if (pp) {
      label(g, 'L', 4, 11)
      label(g, 'R', 4, h - 4)
    }
  }
}

function drawReverb(p: FxParams, conv: boolean, inst?: FxInstanceX): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 8, 4)
    const pre = num(p.predelay, 20) / 1000
    const decay = conv ? ((inst?.extras?.state?.() as { decay?: number } | undefined)?.decay ?? spaceDecay(str(p.ir, 'hall'), num(p.size, 50))) : reverbDecay(num(p.size, 60))
    const width = conv ? 1 : num(p.width, 100) / 100
    const damp = num(p.damping, 40) / 100
    const span = Math.max(1, pre + decay * 1.15)
    const X = (t: number): number => 4 + (t / span) * (w - 8)
    const mid = h / 2
    const top: [number, number][] = []
    const bot: [number, number][] = []
    for (let i = 0; i <= 120; i++) {
      const t = (i / 120) * span
      const e = t < pre ? 0 : decayEnvelope(decay, t - pre) * Math.min(1, (t - pre) / 0.015 + 0.05)
      top.push([X(t), mid - e * (h / 2 - 6)])
      bot.push([X(t), mid + e * (h / 2 - 6) * (0.35 + 0.65 * width)])
    }
    const grad = g.createLinearGradient(0, 0, w, 0)
    grad.addColorStop(0, alpha(c.accent, 0.55))
    grad.addColorStop(1, alpha(c.accent2, 0.1 + 0.4 * (1 - damp)))
    g.beginPath()
    top.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)))
    for (let i = bot.length - 1; i >= 0; i--) g.lineTo(bot[i][0], bot[i][1])
    g.closePath()
    g.fillStyle = grad
    g.fill()
    curve(g, top, w, h)
    g.fillStyle = c.fg2
    g.fillRect(X(0) - 1, 6, 2, h - 12)
    label(g, `${decay.toFixed(1)} s`, w - 4, 11, 'right', c.fg2)
    if (pre > 0.004) label(g, `pre ${Math.round(pre * 1000)} ms`, X(pre) + 3, h - 4)
  }
}

/** A small IR envelope for convolution cards (low-rate render, cached). */
const irShapes = new Map<string, Float32Array>()
function irShape(ir: string, size: number, damping: number, buffer?: AudioBuffer | null): Float32Array {
  const key = buffer ? `buf:${buffer.length}:${buffer.sampleRate}` : `${ir}:${size}:${damping}`
  let s = irShapes.get(key)
  if (!s) {
    const b = buffer ?? makeIR(new OfflineAudioContext(2, 1, 8000), ir, size, damping)
    const d = b.getChannelData(0)
    const n = 160
    s = new Float32Array(n)
    const step = Math.max(1, Math.floor(d.length / n))
    for (let i = 0; i < n; i++) {
      let m = 0
      for (let k = i * step; k < Math.min(d.length, (i + 1) * step); k++) m = Math.max(m, Math.abs(d[k]))
      s[i] = m
    }
    const peak = Math.max(...s) || 1
    for (let i = 0; i < n; i++) s[i] /= peak
    if (irShapes.size > 40) irShapes.clear()
    irShapes.set(key, s)
  }
  return s
}

function drawConvolution(p: FxParams, inst?: FxInstanceX): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 8, 4)
    const ir = str(p.ir, 'hall')
    const buffer = (inst?.extras?.state?.() as { buffer?: AudioBuffer | null } | undefined)?.buffer
    const shape = irShape(ir, num(p.size, 50), num(p.damping, 35), ir.startsWith('asset:') ? buffer : undefined)
    const pre = num(p.predelay, 10) / 1000
    const dur = ir.startsWith('asset:') ? (buffer?.duration ?? 1) : spaceDecay(ir, num(p.size, 50)) * 1.15
    const span = pre + dur
    const x0 = 4 + (pre / span) * (w - 8)
    const bw = (w - 8 - x0 + 4) / shape.length
    const mid = h / 2
    for (let i = 0; i < shape.length; i++) {
      const a = Math.sqrt(shape[i])
      g.fillStyle = alpha(i < shape.length * 0.3 ? c.accent : c.accent2, 0.35 + 0.55 * a)
      g.fillRect(x0 + i * bw, mid - a * (h / 2 - 6), Math.max(1, bw - 0.5), a * (h - 12))
    }
    g.fillStyle = c.fg2
    g.fillRect(4, 6, 2, h - 12)
    label(g, ir.startsWith('asset:') ? 'Custom IR' : ir[0].toUpperCase() + ir.slice(1), w - 4, 11, 'right', c.fg2)
  }
}

function drawShaper(p: FxParams, kind: 'distortion' | 'saturation'): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 4, 4)
    const shape = kind === 'distortion' ? str(p.shape, 'soft') : str(p.mode, 'tape')
    const drive = kind === 'distortion' ? dbToGain(num(p.drive, 35) * 0.36) : dbToGain(num(p.drive, 30) * 0.24)
    const bias = kind === 'distortion' ? (num(p.bias, 0) / 100) * 0.5 : 0
    const auto = 0.25 / Math.tanh(0.25 * drive)
    g.strokeStyle = 'rgba(255,255,255,0.12)'
    g.setLineDash([3, 3])
    g.beginPath()
    g.moveTo(0, h)
    g.lineTo(w, 0)
    g.stroke()
    g.setLineDash([])
    const pts: [number, number][] = []
    for (let i = 0; i <= 200; i++) {
      const x = (i / 200) * 2 - 1
      const y = clamp(shapeAt(shape, x * drive + bias) * Math.min(1.6, auto), -1.2, 1.2)
      pts.push([((x + 1) / 2) * w, h / 2 - (y * (h - 8)) / 2])
    }
    curve(g, pts, w, h)
  }
}

function drawCrusher(p: FxParams): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 8, 4)
    const bits = num(p.bits, 8)
    const ds = num(p.downsample, 4)
    const levels = Math.pow(2, bits) / 2
    g.strokeStyle = 'rgba(255,255,255,0.2)'
    g.beginPath()
    for (let x = 0; x <= w; x++) {
      const y = h / 2 - Math.sin((x / w) * Math.PI * 4) * (h / 2 - 8)
      if (x) g.lineTo(x, y)
      else g.moveTo(x, y)
    }
    g.stroke()
    const pts: [number, number][] = []
    const step = Math.max(1, ds * 1.5)
    for (let x = 0; x <= w; x += step) {
      const v = Math.round(Math.sin((x / w) * Math.PI * 4) * levels) / levels
      const y = h / 2 - v * (h / 2 - 8)
      pts.push([x, y], [Math.min(w, x + step), y])
    }
    curve(g, pts, w, h)
    label(g, `${bits.toFixed(bits % 1 ? 1 : 0)}-bit`, w - 4, 11, 'right', c.fg2)
  }
}

/** EQ response of the params (no instance needed). */
function eqResponse(p: FxParams, freqs: Float32Array): Float32Array {
  const total = new Float32Array(freqs.length).fill(dbToGain(num(p.output, 0)))
  EQ_BANDS.forEach((b, i) => {
    const n = i + 1
    const on = p[`b${n}on`] === undefined ? b.on : p[`b${n}on`] === true
    if (!on) return
    const bq = eqBiquad(str(p[`b${n}type`], b.type), num(p[`b${n}q`], b.q), num(p[`b${n}gain`], 0), true)
    const mag = biquadResponse(bq.type, num(p[`b${n}freq`], b.freq), bq.Q, bq.gain, freqs)
    for (let k = 0; k < freqs.length; k++) total[k] *= mag[k]
  })
  return total
}

function filterResponse(p: FxParams, freqs: Float32Array, shiftOct = 0): Float32Array {
  const type = str(p.type, 'lowpass') as BiquadFilterType
  const f = clamp(num(p.cutoff, 1200) * Math.pow(2, shiftOct), 20, 20000)
  const a = biquadResponse(type, f, resonanceQ(type, num(p.resonance, 20)), 0, freqs)
  if (str(p.slope, '12') === '24') {
    const b = biquadResponse(type, f, type === 'lowpass' || type === 'highpass' ? -3.01 : 0.7071, 0, freqs)
    for (let i = 0; i < a.length; i++) a[i] *= b[i]
  }
  return a
}

function drawResponse(mags: Float32Array, freqs: Float32Array, g: CanvasRenderingContext2D, w: number, h: number, range = 24): void {
  const Y = (m: number): number => h / 2 - (clamp(gainToDb(m), -range, range) / range) * (h / 2 - 4)
  const pts: [number, number][] = Array.from(freqs, (f, i) => [fx(f, w), Y(mags[i])])
  curve(g, pts, w, h, { fill: true, baseline: h / 2 })
}

function spectrum(g: CanvasRenderingContext2D, a: AnalyserNode | undefined, w: number, h: number, buf: Float32Array<ArrayBuffer>): void {
  if (!a) return
  a.getFloatFrequencyData(buf)
  const sr = a.context.sampleRate
  g.beginPath()
  g.moveTo(0, h)
  for (let x = 0; x <= w; x += 2) {
    const f = xf(x, w)
    const bin = Math.min(buf.length - 1, Math.round((f / (sr / 2)) * buf.length))
    const db = clamp(buf[bin], -100, -10)
    g.lineTo(x, h - ((db + 100) / 90) * h)
  }
  g.lineTo(w, h)
  g.closePath()
  g.fillStyle = 'rgba(255,255,255,0.06)'
  g.fill()
}

function freqGrid(g: CanvasRenderingContext2D, w: number, h: number): void {
  g.strokeStyle = 'rgba(255,255,255,0.05)'
  g.lineWidth = 1
  g.beginPath()
  for (const f of [100, 1000, 10000]) {
    const x = Math.round(fx(f, w)) + 0.5
    g.moveTo(x, 0)
    g.lineTo(x, h)
  }
  g.moveTo(0, Math.round(h / 2) + 0.5)
  g.lineTo(w, Math.round(h / 2) + 0.5)
  g.stroke()
  label(g, '100', fx(100, w) + 2, h - 3)
  label(g, '1k', fx(1000, w) + 2, h - 3)
  label(g, '10k', fx(10000, w) + 2, h - 3)
}

function lfoShape(shape: string, ph: number): number {
  const x = ph - Math.floor(ph)
  if (shape === 'triangle') return 1 - 4 * Math.abs(x - 0.5)
  if (shape === 'square') return x < 0.5 ? 1 : -1
  if (shape === 'sawtooth') return 2 * x - 1
  return Math.sin(2 * Math.PI * x)
}

function lfoRateOf(p: FxParams, fallback: number): number {
  const sync = str(p.sync, 'off')
  return sync !== 'off' ? 1 / divisionSeconds(sync) : num(p.rate, fallback)
}

function drawLfo(type: string, p: FxParams, still: boolean): Draw {
  return (g, w, h, t) => {
    const c = colors()
    grid(g, w, h, 8, 4)
    const rate = lfoRateOf(p, 1)
    const depth = num(p.depth, 50) / 100
    const shape = type === 'tremolo' ? str(p.shape, 'sine') : 'sine'
    const time = still ? 0 : t
    const cycles = clamp(rate * 1.5, 1, 6)
    const mid = h / 2
    const amp = (h / 2 - 8) * (0.15 + 0.85 * depth)
    if (type === 'tremolo' && str(p.mode, 'tremolo') === 'autopan') {
      const pan = lfoShape(shape, time * rate) * depth
      g.strokeStyle = 'rgba(255,255,255,0.12)'
      g.beginPath()
      g.moveTo(8, mid)
      g.lineTo(w - 8, mid)
      g.stroke()
      label(g, 'L', 4, mid - 6)
      label(g, 'R', w - 4, mid - 6, 'right')
      const x = w / 2 + pan * (w / 2 - 14)
      const grad = g.createRadialGradient(x, mid, 0, x, mid, 16)
      grad.addColorStop(0, alpha(c.accent, 0.9))
      grad.addColorStop(1, alpha(c.accent, 0))
      g.fillStyle = grad
      g.beginPath()
      g.arc(x, mid, 16, 0, Math.PI * 2)
      g.fill()
      return
    }
    const pts: [number, number][] = []
    for (let x = 0; x <= w; x += 2) {
      const ph = (x / w) * cycles - time * rate
      let y = lfoShape(shape, ph)
      if (type === 'tremolo') {
        // Tremolo: a carrier whose loudness follows the LFO.
        const env = 1 - depth / 2 + (depth / 2) * y
        y = Math.sin(x * 0.9) * env
        pts.push([x, mid - y * (h / 2 - 8)])
        continue
      }
      pts.push([x, mid - y * amp])
    }
    curve(g, pts, w, h, { width: type === 'tremolo' ? 1.2 : 1.75 })
    if (type === 'phaser' || type === 'flanger' || type === 'chorus') {
      const x = w * 0.5
      const ph = 0.5 * cycles - time * rate
      g.fillStyle = c.fg
      g.beginPath()
      g.arc(x, mid - lfoShape(shape, ph) * amp, 3, 0, Math.PI * 2)
      g.fill()
    }
    label(g, `${rate < 1 ? rate.toFixed(2) : rate.toFixed(1)} Hz`, w - 4, 11, 'right', c.fg2)
  }
}

function drawWidth(p: FxParams): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 4, 4)
    const width = num(p.width, 100) / 100
    const cx = w / 2
    const cy = h / 2
    const r = h / 2 - 8
    g.strokeStyle = 'rgba(255,255,255,0.12)'
    g.beginPath()
    g.arc(cx, cy, r, 0, Math.PI * 2)
    g.stroke()
    g.beginPath()
    g.ellipse(cx, cy, Math.max(1.5, r * width), r, 0, 0, Math.PI * 2)
    const grad = g.createLinearGradient(cx - r * 2, 0, cx + r * 2, 0)
    grad.addColorStop(0, alpha(c.accent2, 0.35))
    grad.addColorStop(1, alpha(c.accent, 0.35))
    g.fillStyle = grad
    g.fill()
    g.strokeStyle = c.accent
    g.lineWidth = 1.5
    g.stroke()
    label(g, 'M', cx + 3, 11)
    label(g, 'S', w - 6, cy - 3, 'right')
    label(g, `${Math.round(width * 100)}%`, 4, 11, 'left', c.fg2)
  }
}

function drawUtility(p: FxParams, inst: FxInstanceX | undefined): Draw {
  return (g, w, h) => {
    const c = colors()
    grid(g, w, h, 4, 4)
    const gain = num(p.gain, 0)
    const pan = num(p.pan, 0) / 100
    const bars = [
      { label: p.invertL ? 'L ø' : 'L', v: dbToGain(gain) * Math.min(1, 1 - pan) },
      { label: p.invertR ? 'R ø' : 'R', v: dbToGain(gain) * Math.min(1, 1 + pan) }
    ]
    const bw = Math.min(28, w / 5)
    bars.forEach((b, i) => {
      const x = w / 2 + (i ? 8 : -8 - bw)
      const bh = clamp(Math.sqrt(b.v / 4), 0, 1) * (h - 22) * (p.mono ? 0.85 : 1)
      const grad = g.createLinearGradient(0, h, 0, h - bh)
      grad.addColorStop(0, alpha(c.accent2, 0.7))
      grad.addColorStop(1, alpha(c.accent, 0.9))
      g.fillStyle = grad
      g.fillRect(x, h - 14 - bh, bw, bh)
      label(g, b.label, x + bw / 2, h - 3, 'center', c.fg2)
    })
    if (p.mono) label(g, 'MONO', w - 4, 11, 'right', c.accent)
    void inst
  }
}

// ─── The component ───────────────────────────────────────────────────────────

/** The live picture for one effect. */
export function FxVisual({ type, params, instance, still, onParam, band, onBand, plugin, className }: VisualProps): React.JSX.Element {
  const hist = useHistory(64)
  const buf = useMemo(() => new Float32Array(2048), [])
  const freqs = useMemo(() => logFreqs(160), [])
  const live = !still && !!instance
  const cls = cn('h-full w-full rounded-xl bg-black/25', className)
  const key = JSON.stringify(params)

  if (type.startsWith('plugin:')) return <PluginGraph plugin={plugin} className={cls} />
  if (type === 'eq') return <EqCurve params={params} instance={instance} still={still} onParam={onParam} band={band} onBand={onBand} className={cls} />

  let draw: Draw
  let animate = live
  switch (type) {
    case 'compressor':
      draw = drawCompressor(params, live ? instance : undefined, buf)
      break
    case 'gate':
      draw = drawGate(params, live ? instance : undefined, hist, buf)
      break
    case 'limiter':
      draw = drawLimiter(params, live ? instance : undefined, hist, buf)
      break
    case 'delay':
      draw = drawDelay(params)
      animate = false
      break
    case 'reverb':
      draw = drawReverb(params, false)
      animate = false
      break
    case 'convolution':
      draw = drawConvolution(params, instance)
      animate = live && str(params.ir, '').startsWith('asset:')
      break
    case 'distortion':
    case 'saturation':
      draw = drawShaper(params, type)
      animate = false
      break
    case 'bitcrusher':
      draw = drawCrusher(params)
      animate = false
      break
    case 'filter': {
      const depth = num(params.lfoDepth, 0) / 100
      draw = (g, w, h, t) => {
        freqGrid(g, w, h)
        const rate = str(params.lfoSync, 'off') !== 'off' ? 1 / divisionSeconds(str(params.lfoSync, 'off')) : num(params.lfoRate, 1)
        const shift = still || !depth ? 0 : lfoShape(str(params.lfoShape, 'sine'), t * rate) * depth * 4
        drawResponse(filterResponse(params, freqs, shift), freqs, g, w, h, 36)
      }
      animate = !still && depth > 0
      break
    }
    case 'chorus':
    case 'flanger':
    case 'phaser':
    case 'tremolo':
      draw = drawLfo(type, params, !!still)
      animate = !still
      break
    case 'width':
      draw = drawWidth(params)
      animate = false
      break
    case 'utility':
      draw = drawUtility(params, instance)
      animate = false
      break
    default:
      draw = (g, w, h) => grid(g, w, h, 6, 4)
  }
  return <FxCanvas draw={draw} live={animate} deps={[key, type, !!instance]} className={cls} />
}

// ─── EQ: a response you can drag ─────────────────────────────────────────────

function EqCurve({ params, instance, still, onParam, band, onBand, className }: Omit<VisualProps, 'type'>): React.JSX.Element {
  const freqs = useMemo(() => logFreqs(200), [])
  const buf = useMemo(() => new Float32Array(2048), [])
  const drag = useRef<{ band: number; x: number; y: number } | null>(null)
  const [hover, setHover] = useState<number | null>(null)
  const size = useRef({ w: 1, h: 1 })
  const key = JSON.stringify(params)
  const RANGE = 24
  const bandPos = (i: number, w: number, h: number): { x: number; y: number; on: boolean } => {
    const n = i + 1
    const b = EQ_BANDS[i]
    const on = params[`b${n}on`] === undefined ? b.on : params[`b${n}on`] === true
    const type = str(params[`b${n}type`], b.type)
    const gain = type === 'peak' || type === 'lowshelf' || type === 'highshelf' ? num(params[`b${n}gain`], 0) : 0
    return { x: fx(num(params[`b${n}freq`], b.freq), w), y: h / 2 - (clamp(gain, -RANGE, RANGE) / RANGE) * (h / 2 - 4), on }
  }
  const draw: Draw = (g, w, h) => {
    size.current = { w, h }
    const c = colors()
    freqGrid(g, w, h)
    if (instance && !still) spectrum(g, instance.extras?.outputAnalyser, w, h, buf)
    const mags = instance?.extras?.response ? instance.extras.response(freqs) : eqResponse(params, freqs)
    drawResponse(mags, freqs, g, w, h, RANGE)
    if (still) return
    EQ_BANDS.forEach((_, i) => {
      const p = bandPos(i, w, h)
      const active = band === i + 1
      g.beginPath()
      g.arc(p.x, p.y, active ? 7.5 : 6.5, 0, Math.PI * 2)
      g.fillStyle = !p.on ? 'rgba(255,255,255,0.12)' : active ? c.accent : alpha(c.accent2, hover === i ? 0.9 : 0.7)
      g.fill()
      if (active) {
        g.strokeStyle = c.fg
        g.lineWidth = 1.5
        g.stroke()
      }
      g.font = '700 9px Inter Variable, system-ui, sans-serif'
      g.fillStyle = p.on ? '#140f1c' : c.fg3
      g.textAlign = 'center'
      g.textBaseline = 'middle'
      g.fillText(String(i + 1), p.x, p.y + 0.5)
    })
  }
  const pick = (x: number, y: number): number | null => {
    const { w, h } = size.current
    let best: number | null = null
    let dist = 14
    EQ_BANDS.forEach((_, i) => {
      const p = bandPos(i, w, h)
      const d = Math.hypot(p.x - x, p.y - y)
      if (d < dist) [best, dist] = [i, d]
    })
    return best
  }
  const local = (e: React.PointerEvent | React.WheelEvent): { x: number; y: number } => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  return (
    <FxCanvas
      draw={draw}
      live={!!instance && !still}
      deps={[key, band, hover]}
      className={cn(className, !still && 'cursor-crosshair touch-none')}
      onPointerDown={(e) => {
        if (still || !onParam) return
        const { x, y } = local(e)
        const i = pick(x, y)
        if (i === null) return
        ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
        drag.current = { band: i, x, y }
        onBand?.(i + 1)
        if (params[`b${i + 1}on`] === false) onParam(`b${i + 1}on`, true)
      }}
      onPointerMove={(e) => {
        const { x, y } = local(e)
        if (!drag.current) {
          setHover(pick(x, y))
          return
        }
        const { w, h } = size.current
        const n = drag.current.band + 1
        onParam?.(`b${n}freq`, Math.round(clamp(xf(x, w), 20, 20000)))
        const type = str(params[`b${n}type`], EQ_BANDS[n - 1].type)
        if (type === 'peak' || type === 'lowshelf' || type === 'highshelf') onParam?.(`b${n}gain`, Math.round(clamp(((h / 2 - y) / (h / 2 - 4)) * RANGE, -RANGE, RANGE) * 10) / 10)
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerLeave={() => setHover(null)}
      onDoubleClick={(e) => {
        const { x, y } = local(e as unknown as React.PointerEvent)
        const i = pick(x, y)
        if (i !== null) onParam?.(`b${i + 1}gain`, 0)
      }}
      onWheel={(e) => {
        if (still || !onParam) return
        const { x, y } = local(e)
        const i = pick(x, y) ?? (band ? band - 1 : null)
        if (i === null) return
        const n = i + 1
        const q = num(params[`b${n}q`], EQ_BANDS[i].q)
        onParam(`b${n}q`, Math.round(clamp(q * (e.deltaY < 0 ? 1.12 : 1 / 1.12), 0.1, 18) * 100) / 100)
      }}
    />
  )
}

// ─── Plugins: the graph as a chain of pills ──────────────────────────────────

const NODE_LABEL: Record<string, string> = {
  gain: 'Gain',
  biquad: 'Filter',
  delay: 'Delay',
  compressor: 'Comp',
  waveshaper: 'Shaper',
  convolver: 'Reverb',
  panner: 'Pan',
  oscillator: 'LFO',
  split: 'Split',
  merge: 'Merge',
  dsp: 'Code',
  effect: 'Effect'
}

/** What a node is, in a word or two: a filter's type, a built-in effect's name. */
function nodeKind(n: DawPlugin['graph']['nodes'][number]): string {
  if (n.type === 'biquad') return String(n.settings.type ?? 'filter').replace(/pass$/, '-pass')
  if (n.type === 'effect') return builtinEffectName(String(n.settings.effect ?? '')) ?? 'Effect'
  return NODE_LABEL[n.type] ?? n.type
}

/** Hover text: a code node's code, otherwise the settings. */
function nodeTitle(n: DawPlugin['graph']['nodes'][number]): string {
  if (n.type === 'dsp') {
    const code = [n.settings.init, n.settings.process].filter((x) => typeof x === 'string' && x.trim()).join('\n\n')
    return code.length > 600 ? `${code.slice(0, 600)}…` : code
  }
  return `${n.type} ${JSON.stringify(n.settings)}`
}

export function PluginGraph({ plugin, className }: { plugin?: Pick<DawPlugin, 'graph'>; className?: string }): React.JSX.Element {
  const nodes = plugin?.graph.nodes ?? []
  // Audio order: breadth-first from "in"; modulators after.
  const order: string[] = []
  const edges = plugin?.graph.edges ?? []
  const base = (s: string): string => s.replace(/:[01]$/, '')
  const queue = edges.filter((e) => e.from === 'in' && !e.param).map((e) => base(e.to))
  while (queue.length) {
    const id = queue.shift()!
    if (id === 'out' || order.includes(id)) continue
    order.push(id)
    queue.push(...edges.filter((e) => base(e.from) === id && !e.param).map((e) => base(e.to)))
  }
  const mods = nodes.filter((n) => !order.includes(n.id))
  const loops = edges.some((e) => order.indexOf(base(e.to)) >= 0 && order.indexOf(base(e.to)) < order.indexOf(base(e.from)))
  const Pill = ({ id }: { id: string }): React.JSX.Element => {
    const n = nodes.find((x) => x.id === id)
    const kind = n ? nodeKind(n) : ''
    // The model's own ids are usually descriptive ("dry", "echo", "fb"): show them, with the kind beside.
    const bare = id.toLowerCase().replace(/[-_]?\d+$/, '')
    const generic = !n || !bare || [n.type, kind.toLowerCase(), 'node', 'n', 'filter', 'fx', 'code', 'effect', 'main', 'proc'].includes(bare)
    const code = n?.type === 'dsp'
    const sidechain = code && edges.some((e) => !e.param && e.to === `${id}:1`)
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold text-fg-2',
          code ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]' : 'border-line-strong bg-white/[0.06]'
        )}
        title={n ? nodeTitle(n) : id}
      >
        {code && <Braces className="size-2.5 shrink-0 text-accent" />}
        {generic ? kind : id}
        {!generic && <span className="text-[9px] font-medium text-fg-3">{kind.toLowerCase()}</span>}
        {sidechain && <span className="text-[9px] font-medium text-fg-3">+ side</span>}
      </span>
    )
  }
  return (
    <div className={cn('flex flex-col justify-center gap-1.5 overflow-hidden p-2.5', className)}>
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-[10px] font-semibold text-fg-3">in</span>
        {order.slice(0, 9).map((id) => (
          <span key={id} className="flex items-center gap-1">
            <ArrowRight className="size-2.5 text-fg-3" />
            <Pill id={id} />
          </span>
        ))}
        <ArrowRight className="size-2.5 text-fg-3" />
        <span className="text-[10px] font-semibold text-fg-3">out</span>
      </div>
      {(mods.length > 0 || loops) && (
        <div className="flex flex-wrap items-center gap-1 text-[10px] text-fg-3">
          {loops && (
            <span className="flex items-center gap-1">
              <RotateCcw className="size-2.5" /> feedback
            </span>
          )}
          {mods.slice(0, 4).map((m) => {
            const into = edges.find((e) => e.param && base(e.from) === m.id)?.param
            return (
              <span key={m.id} className="inline-flex items-center gap-1 rounded-md bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] px-1.5 py-0.5 font-semibold text-accent" title={nodeTitle(m)}>
                {m.type === 'dsp' && <Braces className="size-2.5 shrink-0" />}
                {nodeKind(m)} {m.type === 'oscillator' ? `${Number(m.settings.frequency ?? 0).toFixed(1)} Hz` : into ? `→ ${into}` : ''}
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
}
