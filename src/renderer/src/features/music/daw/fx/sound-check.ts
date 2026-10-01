// The sound check for AI plugin designs (Create plugin's "Testing" step): the design runs offline over ~1.5 s of
// test material — a noise burst, a sine sweep, a kick-like transient, a drum loop and a sung voice (test-sounds.ts),
// then 1.2 s of silence — at its default knobs and with every knob at its max and at its min. What comes out is checked
// for the mistakes the text model must fix: NaN / Infinity, peaks far over the input (> +12 dBFS before the
// output ceiling), runaway feedback (still growing after the input stops), silence, DC offset, a default that
// changes nothing, code that is too slow or loops that never end.
//
// Code nodes run here synchronously through the DSP language itself (fx/dsp-lang.ts — the same compiler the
// worklet uses), so this also works without Web Audio (Node tests). The whole plugin is rendered in an
// OfflineAudioContext by fx/plugins.ts `testDesign` with the same material and the same judgement.
import type { DawPluginGraph, DawPluginParam } from '@shared/music'
import { compileDsp, formatIssue } from './dsp-lang'
import { renderTestSound } from './test-sounds'

export interface PluginTest {
  /** No problems. */
  ok: boolean
  /** Output peak and level over the test material at the default knobs, before the output ceiling (dBFS). */
  peakDb: number
  rmsDb: number
  /** For the model to fix (and the dialog to show), most important first. */
  problems: string[]
}

export const CHECK_RATE = 48000

export interface Material {
  sr: number
  L: Float32Array
  R: Float32Array
  /** Where each part starts / ends (samples). */
  parts: { name: string; from: number; to: number }[]
  /** First sample of the silent tail. */
  tail: number
  /** Input peak / RMS over the sounding part. */
  inPeak: number
  inRms: number
}

let material: Material | null = null

/** The test material (built once). */
export function checkMaterial(): Material {
  if (material) return material
  const sr = CHECK_RATE
  const secs = (s: number): number => Math.round(s * sr)
  const parts: { name: string; len: number; make: (L: Float32Array, R: Float32Array) => void }[] = [
    {
      name: 'a noise burst',
      len: secs(0.12),
      make: (L, R) => {
        let s = 0x1234567
        for (let i = 0; i < L.length; i++) {
          s ^= s << 13
          s ^= s >>> 17
          s ^= s << 5
          const n = ((s >>> 0) / 4294967296) * 2 - 1
          const env = 0.35 * Math.exp(-i / secs(0.05))
          L[i] = n * env
          R[i] = n * env * 0.9
        }
      }
    },
    {
      name: 'a sine sweep',
      len: secs(0.3),
      make: (L, R) => {
        // 60 Hz → 12 kHz, exponential, −12 dBFS.
        const f0 = 60
        const f1 = 12000
        const T = L.length / sr
        const k = Math.log(f1 / f0)
        for (let i = 0; i < L.length; i++) {
          const t = i / sr
          const ph = ((2 * Math.PI * f0 * T) / k) * (Math.exp((t / T) * k) - 1)
          const fade = Math.min(1, i / secs(0.005), (L.length - i) / secs(0.005))
          L[i] = R[i] = 0.25 * Math.sin(ph) * fade
        }
      }
    },
    {
      name: 'a kick-like hit',
      len: secs(0.16),
      make: (L, R) => {
        let ph = 0
        for (let i = 0; i < L.length; i++) {
          const t = i / sr
          const f = 45 + 120 * Math.exp(-t / 0.03)
          ph += (2 * Math.PI * f) / sr
          const click = i < secs(0.002) ? 0.4 * (1 - i / secs(0.002)) : 0
          L[i] = R[i] = 0.7 * Math.sin(ph) * Math.exp(-t / 0.07) + click
        }
      }
    },
    { name: 'drums', len: secs(0.45), make: (L, R) => take(L, R, 'drums') },
    { name: 'a voice', len: secs(0.45), make: (L, R) => take(L, R, 'voice') }
  ]
  const tailLen = secs(1.2)
  const total = parts.reduce((s, p) => s + p.len, 0) + tailLen
  const L = new Float32Array(total)
  const R = new Float32Array(total)
  const out: Material['parts'] = []
  let at = 0
  for (const p of parts) {
    p.make(L.subarray(at, at + p.len), R.subarray(at, at + p.len))
    out.push({ name: p.name, from: at, to: at + p.len })
    at += p.len
  }
  let peak = 0
  let sum = 0
  for (let i = 0; i < at; i++) {
    peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]))
    sum += L[i] * L[i] + R[i] * R[i]
  }
  material = { sr, L, R, parts: out, tail: at, inPeak: peak, inRms: Math.sqrt(sum / (2 * at)) }
  return material
}

function take(L: Float32Array, R: Float32Array, sound: 'drums' | 'voice'): void {
  try {
    const s = renderTestSound(sound, CHECK_RATE, L.length / CHECK_RATE + 0.01)
    L.set(s.L.subarray(0, L.length))
    R.set(s.R.subarray(0, R.length))
  } catch {
    // No test sounds: a plain two-tone chord instead.
    for (let i = 0; i < L.length; i++) L[i] = R[i] = 0.2 * (Math.sin((2 * Math.PI * 220 * i) / CHECK_RATE) + Math.sin((2 * Math.PI * 330 * i) / CHECK_RATE))
  }
}

/** Which part of the material sample `i` belongs to. */
export function partAt(m: Material, i: number): string {
  if (i >= m.tail) return 'the silence after the material'
  return m.parts.find((p) => i >= p.from && i < p.to)?.name ?? 'the material'
}

// ─── Measuring ───────────────────────────────────────────────────────────────

export interface Analysis {
  peak: number
  /** RMS over the sounding part. */
  rms: number
  /** Mean (DC) over the sounding part. */
  dc: number
  /** Non-finite samples (and the first one's index). */
  bad: number
  firstBad: number
  /** RMS of the tail in three parts (from 0.3 s after the input stopped: a ducker letting go is done by then), and its peak. */
  tail1: number
  tail2: number
  tail3: number
  tailPeak: number
  /** Largest |out − in| over the sounding part. */
  diff: number
}

export function analyse(L: ArrayLike<number>, R: ArrayLike<number>, m: Material): Analysis {
  let peak = 0
  let sum = 0
  let mean = 0
  let bad = 0
  let firstBad = -1
  let diff = 0
  for (let i = 0; i < m.tail; i++) {
    const l = L[i]
    const r = R[i]
    if (l - l !== 0 || r - r !== 0) {
      bad++
      if (firstBad < 0) firstBad = i
      continue
    }
    const a = Math.max(Math.abs(l), Math.abs(r))
    if (a > peak) peak = a
    sum += l * l + r * r
    mean += l + r
    const d = Math.max(Math.abs(l - m.L[i]), Math.abs(r - m.R[i]))
    if (d > diff) diff = d
  }
  const seg = (a: number, b: number): number => {
    let s = 0
    for (let i = a; i < b; i++) {
      const l = L[i]
      const r = R[i]
      if (l - l !== 0 || r - r !== 0) {
        bad++
        if (firstBad < 0) firstBad = i
        continue
      }
      s += l * l + r * r
    }
    return Math.sqrt(s / Math.max(1, 2 * (b - a)))
  }
  const t0 = m.tail + Math.floor(0.3 * m.sr)
  const third = Math.floor((L.length - t0) / 3)
  const tail1 = seg(t0, t0 + third)
  const tail2 = seg(t0 + third, t0 + 2 * third)
  const tail3 = seg(t0 + 2 * third, L.length)
  let tailPeak = 0
  for (let i = m.tail; i < L.length; i++) {
    const a = Math.max(Math.abs(L[i]), Math.abs(R[i]))
    if (a > tailPeak) tailPeak = a
  }
  return { peak, rms: Math.sqrt(sum / (2 * m.tail)), dc: mean / (2 * m.tail), bad, firstBad, tail1, tail2, tail3, tailPeak, diff }
}

const dB = (x: number): number => (x > 1e-9 ? 20 * Math.log10(x) : -180)
const fmtDb = (x: number): string => `${dB(x) >= 0 ? '+' : ''}${dB(x).toFixed(1)} dBFS`

export type Scenario = 'default' | 'max' | 'min'

const SCENARIO_TEXT: Record<Scenario, string> = { default: 'at the default knob settings', max: 'with every knob turned all the way up', min: 'with every knob turned all the way down' }

/** Problem kinds, so the plugin-level check doesn't repeat what a code node already said. */
export type ProblemKind = 'nan' | 'loud' | 'runaway' | 'silent' | 'dc' | 'same' | 'slow' | 'loop' | 'broken'

export interface Problem {
  kind: ProblemKind
  text: string
}

/**
 * What's wrong with one rendering. `control`: the output drives a param (not heard), so only NaN counts.
 * `hardOnly`: faults only (NaN, too loud, runaway) — for a stage judged on its own while the whole plugin is
 * judged too.
 */
export function judge(a: Analysis, m: Material, who: string, scenario: Scenario, control = false, hardOnly = false): Problem[] {
  const out: Problem[] = []
  const when = SCENARIO_TEXT[scenario]
  if (a.bad) out.push({ kind: 'nan', text: `${who} produced NaN / Infinity ${when} (first during ${partAt(m, a.firstBad)}) — guard divisions and log / sqrt / pow of negative numbers.` })
  if (control) return out
  if (a.peak > 4) out.push({ kind: 'loud', text: `${who} peaks at ${fmtDb(a.peak)} ${when}, far over its input (${fmtDb(m.inPeak)}) — scale the output down and keep any feedback below 1.` })
  // Runaway = still growing from 0.3 s to 1.2 s after the input stopped and already about as loud as the input
  // was (a ducked tail swells while the ducker lets go, then decays), or ending far louder than anything that went in.
  const growing = a.tail3 > Math.max(0.01, 0.5 * m.inRms) && a.tail2 > a.tail1 * 1.15 && a.tail3 > a.tail2 * 1.15
  if (growing || a.tailPeak > Math.max(1, 2 * a.peak)) out.push({ kind: 'runaway', text: `${who} keeps getting louder after the input stops ${when} (runaway feedback) — keep every loop's gain below 1.` })
  if (scenario !== 'default' || hardOnly) return out
  if (a.rms < 0.001 && !a.bad) out.push({ kind: 'silent', text: `${who} is silent ${when} — it should pass the processed input to outL / outR.` })
  else if (Math.abs(a.dc) > 0.05 && Math.abs(a.dc) > 0.3 * a.rms) out.push({ kind: 'dc', text: `${who} has a DC offset (average ${a.dc.toFixed(2)}) — the output sits off zero; remove constant terms or add hp1(x, 10).` })
  if (a.diff < 1e-4 && a.rms >= 0.001) out.push({ kind: 'same', text: `${who} doesn't change the sound ${when} — make the defaults do something audible.` })
  return out
}

/** Knob value → one target's setting (the same mapping the plugin's knobs use). */
export function mapTarget(p: DawPluginParam, t: DawPluginParam['targets'][number], v: number): number {
  const x = p.max === p.min ? 0 : Math.min(1, Math.max(0, (v - p.min) / (p.max - p.min)))
  return t.curve === 'log' ? t.min * Math.pow(t.max / t.min, x) : t.min + (t.max - t.min) * x
}

export function knobValue(p: DawPluginParam, scenario: Scenario): number {
  return scenario === 'max' ? p.max : scenario === 'min' ? p.min : p.default
}

// ─── Code nodes ──────────────────────────────────────────────────────────────

export interface CodeNodeCheck {
  id: string
  problems: Problem[]
  /** At the default knobs. */
  analysis?: Analysis
  /** Runs into a param only (a modulator / envelope), not heard directly. */
  control: boolean
}

type Node = DawPluginGraph['nodes'][number]

/** The values of a code node's variables at a scenario's knob positions. */
export function codeVarValues(node: Node, vars: string[], params: DawPluginParam[], scenario: Scenario): number[] {
  return vars.map((v) => {
    for (const p of params)
      for (const t of p.targets)
        if (t.node === node.id && t.setting === v) {
          const x = mapTarget(p, t, knobValue(p, scenario))
          if (Number.isFinite(x)) return x
        }
    const s = node.settings[v]
    return typeof s === 'number' && Number.isFinite(s) ? s : 0
  })
}

/**
 * Run one code node over the material, alone (its input = the material; its sidechain too when one is wired),
 * at the three knob scenarios.
 */
export function checkCodeNode(node: Node, vars: string[], params: DawPluginParam[], opts: { control: boolean; sidechain: boolean; hardOnly?: boolean }): CodeNodeCheck {
  const m = checkMaterial()
  const who = `Code node "${node.id}"`
  const problems: Problem[] = []
  let analysis: Analysis | undefined
  const src = { init: typeof node.settings.init === 'string' ? node.settings.init : undefined, process: String(node.settings.process ?? '') }
  const n = m.L.length
  const oL = new Float32Array(n)
  const oR = new Float32Array(n)
  const add = (p: Problem): void => {
    if (!problems.some((x) => x.kind === p.kind)) problems.push(p)
  }
  const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  scenarios: for (const scenario of ['default', 'max', 'min'] as Scenario[]) {
    const r = compileDsp(src, { vars, sampleRate: m.sr })
    if (!r.ok || !r.program) {
      add({ kind: 'broken', text: `${who}: ${r.errors.map(formatIssue).join('; ')}` })
      break
    }
    const prog = r.program
    const initErr = prog.init()
    if (initErr) {
      add({ kind: 'slow', text: `${who}: ${initErr}.` })
      break
    }
    codeVarValues(node, vars, params, scenario).forEach((v, i) => prog.setVar(i, v))
    prog.setClock(120, 0, true)
    const t0 = now()
    for (let at = 0; at < n; at += 128) {
      const k = Math.min(128, n - at)
      prog.process(k, m.L.subarray(at, at + k), m.R.subarray(at, at + k), opts.sidechain ? m.L.subarray(at, at + k) : null, opts.sidechain ? m.R.subarray(at, at + k) : null, oL.subarray(at, at + k), oR.subarray(at, at + k))
      if (prog.error) break
      // A loop that never ends on its own: no need to hear the rest (and the check stays quick).
      if (prog.stats.loopCaps) {
        add({ kind: 'loop', text: `${who}: a loop (${prog.stats.loopCapWhere ?? 'process'}) ran into its 1024-step cap ${SCENARIO_TEXT[scenario]} — make sure every loop ends quickly.` })
        break scenarios
      }
      // Far heavier than real time can afford (this thread is no faster than the audio one).
      if ((at & 0x3fff) === 0 && at && now() - t0 > (at / m.sr) * 1000 * 0.6 + 50) {
        add({ kind: 'slow', text: `${who} is too heavy: it needs about ${Math.round(((now() - t0) / ((at / m.sr) * 1000)) * 100)} % of a CPU core in real time — use fewer or shorter loops.` })
        break scenarios
      }
    }
    if (prog.error) {
      add({ kind: 'slow', text: `${who} ${SCENARIO_TEXT[scenario]}: ${prog.error}.` })
      break
    }
    const a = analyse(oL, oR, m)
    if (prog.stats.nan) {
      // The guard muted those samples: report where it started.
      a.bad += prog.stats.nan
      if (a.firstBad < 0) a.firstBad = Math.round(prog.stats.nanAt * m.sr)
    }
    if (scenario === 'default') analysis = a
    for (const p of judge(a, m, who, scenario, opts.control, opts.hardOnly)) add(p)
  }
  return { id: node.id, problems, analysis, control: opts.control }
}

/** The order problems are worth fixing in. */
const RANK: Record<ProblemKind, number> = { broken: 0, slow: 1, nan: 2, runaway: 3, loud: 4, loop: 5, silent: 6, dc: 7, same: 8 }

/** Combine node and plugin results into the dialog's test summary. */
export function summarize(problems: Problem[], level: Analysis | undefined): PluginTest {
  const seen = new Set<string>()
  const list = problems
    .slice()
    .sort((a, b) => RANK[a.kind] - RANK[b.kind])
    .filter((p) => (seen.has(p.text) ? false : (seen.add(p.text), true)))
    .slice(0, 8)
  return {
    ok: list.length === 0,
    peakDb: level ? Math.round(dB(level.peak) * 10) / 10 : -180,
    rmsDb: level ? Math.round(dB(level.rms) * 10) / 10 : -180,
    problems: list.map((p) => p.text)
  }
}
