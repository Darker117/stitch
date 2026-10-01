// Plugins made with "Create new plugin": the text model designs a small graph with macro knobs (DawPluginGraph +
// DawPluginParam[] in @shared/music) from three kinds of blocks — its own per-sample code (`dsp` nodes: the DSP
// language in fx/dsp-lang.ts, run by the `stitch-dsp` worklet), whole built-in effects (`effect` nodes) and Web
// Audio primitives. Whatever it returns is validated and bounded before anything is built: only the allowed node
// types and settings, every number clamped, code compiled (errors with line / column go back to the model), edges
// checked, cycles only through a delay (with the loop's gains kept under 1), oscillators only as modulators, and a
// soft ceiling on the output. Then the design is played over test material (fx/sound-check.ts) and whatever
// sounds wrong goes back to the model as well.
import { nanoid } from 'nanoid'
import type { DawEffect, DawPlugin, DawPluginGraph, DawPluginParam } from '@shared/music'
import { streamLlm } from '@/lib/api'
import type { LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import type { FxDef, FxParamSpec } from '../contract'
import { followSong, songClock } from './clock'
import { clamp, dbToGain, fn, instantiate, Kit, makeIR, num, safetyCurve, SHAPES, shapeAt, SPACES, str, type Built, type Ctl, type FxInstanceX, type FxParams } from './dsp'
import { compileDsp, DSP_LIMITS, formatIssue, freeNames, splitProgram, type DspSource } from './dsp-lang'
import { designSystemPrompt } from './plugin-prompt'
import { analyse, checkCodeNode, checkMaterial, judge, knobValue, mapTarget, summarize, type Analysis, type PluginTest, type Problem } from './sound-check'
import { dspWorkletNode } from './worklets'

export type { PluginTest } from './sound-check'

type NodeType = DawPluginGraph['nodes'][number]['type']
type PrimitiveType = Exclude<NodeType, 'dsp' | 'effect'>
type PluginNode = DawPluginGraph['nodes'][number]
type Edge = DawPluginGraph['edges'][number]

type SettingSpec =
  | { kind: 'number'; min: number; max: number; default: number; /** AudioParam of the same name (modulation / automation target). */ param?: boolean; help: string }
  | { kind: 'enum'; values: string[]; default: string; help: string }

const BIQUAD_TYPES = ['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass']
const CURVES = [...SHAPES.map((s) => s.value as string), 'tape', 'tube']

/** The Web Audio primitives and their settings (`dsp` and `effect` nodes are checked on their own). */
export const NODE_SPECS: Record<PrimitiveType, Record<string, SettingSpec>> = {
  gain: { gain: { kind: 'number', min: -4, max: 4, default: 1, param: true, help: '1 = unchanged, 0 = silent, negative inverts' } },
  biquad: {
    type: { kind: 'enum', values: BIQUAD_TYPES, default: 'lowpass', help: BIQUAD_TYPES.join('|') },
    frequency: { kind: 'number', min: 10, max: 22000, default: 1000, param: true, help: 'Hz' },
    Q: { kind: 'number', min: -30, max: 40, default: 0.7071, param: true, help: 'resonance (dB for lowpass/highpass, plain Q otherwise)' },
    gain: { kind: 'number', min: -40, max: 40, default: 0, param: true, help: 'dB, shelves and peaking only' },
    detune: { kind: 'number', min: -4800, max: 4800, default: 0, param: true, help: 'cents (a good LFO target: sweeps exponentially)' }
  },
  delay: { delayTime: { kind: 'number', min: 0, max: 4, default: 0.25, param: true, help: 'seconds' } },
  compressor: {
    threshold: { kind: 'number', min: -100, max: 0, default: -24, param: true, help: 'dB' },
    ratio: { kind: 'number', min: 1, max: 20, default: 4, param: true, help: '' },
    knee: { kind: 'number', min: 0, max: 40, default: 20, param: true, help: 'dB' },
    attack: { kind: 'number', min: 0, max: 1, default: 0.005, param: true, help: 'seconds' },
    release: { kind: 'number', min: 0, max: 1, default: 0.2, param: true, help: 'seconds' }
  },
  waveshaper: {
    curve: { kind: 'enum', values: CURVES, default: 'soft', help: CURVES.join('|') },
    amount: { kind: 'number', min: 0, max: 100, default: 30, help: 'drive 0–100' },
    oversample: { kind: 'enum', values: ['none', '2x', '4x'], default: '2x', help: 'none|2x|4x' }
  },
  convolver: {
    ir: { kind: 'enum', values: SPACES.map((s) => s.value), default: 'hall', help: SPACES.map((s) => s.value).join('|') },
    size: { kind: 'number', min: 0, max: 100, default: 50, help: '0–100' },
    damping: { kind: 'number', min: 0, max: 100, default: 35, help: '0–100' }
  },
  panner: { pan: { kind: 'number', min: -1, max: 1, default: 0, param: true, help: '-1 left … 1 right' } },
  oscillator: {
    type: { kind: 'enum', values: ['sine', 'square', 'sawtooth', 'triangle'], default: 'sine', help: 'sine|square|sawtooth|triangle' },
    frequency: { kind: 'number', min: 0.01, max: 20000, default: 2, param: true, help: 'Hz' },
    detune: { kind: 'number', min: -4800, max: 4800, default: 0, param: true, help: 'cents' }
  },
  split: {},
  merge: {}
}

const isPrimitive = (t: string): t is PrimitiveType => Object.prototype.hasOwnProperty.call(NODE_SPECS, t)

const LIMITS = { nodes: 32, edges: 96, params: 8, targets: 8, code: 6, effects: 8 }
const ID_RE = /^[A-Za-z][\w-]{0,31}$/
/** A code node's variable values stay inside this. */
const VAR_RANGE = 1e6

export interface PluginDesign {
  name: string
  description: string
  graph: DawPluginGraph
  params: DawPluginParam[]
}

export interface Checked {
  design: PluginDesign
  /** Problems that make it unusable (the model gets them back to fix). */
  errors: string[]
  /** Things that were fixed or dropped on the way. */
  notes: string[]
  /** designPlugin: how it sounded over the test material (fx/sound-check.ts). */
  test?: PluginTest
}

// ─── Built-in effects (`effect` nodes) ───────────────────────────────────────

export interface BuiltinEffects {
  defs(): FxDef[]
  create(ctx: BaseAudioContext, effect: DawEffect): Promise<FxInstanceX>
}

let builtins: BuiltinEffects | null = null

/** registry.ts hands over the built-in effects (kept out of this module's imports: registry imports this one). */
export function setBuiltinEffects(b: BuiltinEffects): void {
  builtins = b
}

function builtinDefs(): FxDef[] {
  return builtins?.defs() ?? []
}

/** A built-in effect by id or name (any case). */
function builtinDef(ref: string): FxDef | undefined {
  const low = ref.trim().toLowerCase()
  if (!low) return undefined
  const all = builtinDefs()
  return all.find((d) => d.id === low) ?? all.find((d) => d.name.toLowerCase() === low)
}

/** A built-in effect's display name ("Reverb"), for drawing `effect` nodes. */
export function builtinEffectName(id: string): string | undefined {
  return builtinDef(id)?.name
}

function effectDefOf(n: PluginNode): FxDef | undefined {
  return n.type === 'effect' ? builtinDef(String(n.settings.effect ?? '')) : undefined
}

// ─── Code nodes (`dsp`) ──────────────────────────────────────────────────────

const CODE_KEYS = new Set(['init', 'process', 'code'])

/** A code node's knob variables: its number settings, in order (the worklet's p0, p1…). */
export function codeVars(n: Pick<PluginNode, 'settings'>): string[] {
  return Object.keys(n.settings)
    .filter((k) => !CODE_KEYS.has(k) && typeof n.settings[k] === 'number')
    .slice(0, DSP_LIMITS.vars)
}

/** A code node's program. */
export function codeOf(n: Pick<PluginNode, 'settings'>): DspSource {
  const init = n.settings.init
  return { init: typeof init === 'string' && init.trim() ? init : undefined, process: String(n.settings.process ?? '') }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** Code as a string (models sometimes send an array of lines), without Markdown fences. */
function codeText(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v : Array.isArray(v) && v.length && v.every((x) => typeof x === 'string') ? v.join('\n') : undefined
  return s === undefined ? undefined : s.replace(/^\s*```[a-z]*\s*\n?/i, '').replace(/\n?\s*```\s*$/, '')
}

// ─── Checking ────────────────────────────────────────────────────────────────

/** "split1:1" → { id: 'split1', port: 1 }. */
function endpoint(s: string): { id: string; port: number } {
  const m = /^(.+?):([01])$/.exec(s)
  return m ? { id: m[1], port: Number(m[2]) } : { id: s, port: 0 }
}

/** The numeric range a knob may drive `setting` of `node` through, or why it can't. */
function targetRange(node: PluginNode, setting: string): { min: number; max: number } | string {
  if (node.type === 'dsp') {
    const vars = codeVars(node)
    return vars.includes(setting) ? { min: -VAR_RANGE, max: VAR_RANGE } : `"${setting}" isn't a knob variable of code node "${node.id}"${vars.length ? ` (it has ${vars.join(', ')})` : ' (give it a number setting the code reads)'}.`
  }
  if (node.type === 'effect') {
    const def = effectDefOf(node)
    const spec = def?.params.find((p) => p.key === setting)
    if (!def) return `effect node "${node.id}" has no effect.`
    if (!spec) return `${def.name} has no param "${setting}" (numbers: ${def.params.filter((p) => p.type === 'number').map((p) => p.key).join(', ')}).`
    if (spec.type !== 'number') return `${def.name}'s "${setting}" is a ${spec.type === 'bool' ? 'switch' : 'choice'} — set it in the node's settings; knobs only move numbers.`
    return { min: spec.min ?? -VAR_RANGE, max: spec.max ?? VAR_RANGE }
  }
  const s = NODE_SPECS[node.type][setting]
  return s && s.kind === 'number' ? { min: s.min, max: s.max } : `${node.id}.${setting} isn't a numeric setting.`
}

/** Why an edge can't feed `param` of `node` (undefined = it can). */
function paramProblem(node: PluginNode, param: string): string | undefined {
  if (node.type === 'dsp') {
    const vars = codeVars(node)
    return vars.includes(param) ? undefined : `"${param}" isn't a knob variable of code node "${node.id}"${vars.length ? ` (it has ${vars.join(', ')})` : ''}.`
  }
  if (node.type === 'effect') {
    const def = effectDefOf(node)
    const spec = def?.params.find((p) => p.key === param)
    if (spec?.type === 'number' && spec.automatable) return undefined
    const ok = def?.params.filter((p) => p.type === 'number' && p.automatable).map((p) => p.key) ?? []
    return `"${param}" of effect "${node.id}"${def ? ` (${def.name})` : ''} can't take a signal${ok.length ? ` — these can: ${ok.join(', ')}` : ''}.`
  }
  const s = NODE_SPECS[node.type][param]
  return s && s.kind === 'number' && s.param ? undefined : `"${param}" isn't a modulatable param of ${node.type} "${node.id}".`
}

/** Variables knobs ask of each node (with the value at the knob's default), read before the nodes are checked. */
function wantedVars(rawParams: Record<string, unknown>[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>()
  for (const p of rawParams.slice(0, LIMITS.params)) {
    const min = Number(p?.min)
    const max = Number(p?.max)
    const def = Number(p?.default)
    const x = Number.isFinite(min) && Number.isFinite(max) && max !== min && Number.isFinite(def) ? clamp((def - min) / (max - min), 0, 1) : 0.5
    for (const t of (Array.isArray(p?.targets) ? (p.targets as Record<string, unknown>[]) : []).slice(0, LIMITS.targets)) {
      const node = String(t?.node ?? '')
      const setting = String(t?.setting ?? '')
      if (!node || !/^[A-Za-z_$][\w$]*$/.test(setting)) continue
      const tmin = Number.isFinite(Number(t.min)) ? Number(t.min) : 0
      const tmax = Number.isFinite(Number(t.max)) ? Number(t.max) : 1
      const m = out.get(node) ?? new Map<string, number>()
      if (!m.has(setting)) m.set(setting, tmin + (tmax - tmin) * x)
      out.set(node, m)
    }
  }
  return out
}

function checkCode(n: Record<string, unknown>, id: string, wanted: Map<string, number> | undefined, errors: string[], notes: string[]): PluginNode {
  const given = obj(n.settings)
  const code = obj(n.code)
  let init = codeText(given.init) ?? codeText(n.init) ?? codeText(code.init)
  let process = codeText(given.process) ?? codeText(n.process) ?? codeText(code.process)
  const whole = codeText(given.code) ?? codeText(n.code)
  if (process === undefined && whole !== undefined) {
    // One piece of code: top-level statements + function process() { … }.
    const s = splitProgram(whole)
    process = s.process
    init = init ?? s.init
  }
  process = process ?? ''
  if (!process.trim()) {
    errors.push(`Code node "${id}" has no "process" code (the code run for every sample).`)
    process = 'outL = inL\noutR = inR'
  }
  if (process.length > DSP_LIMITS.processChars) {
    errors.push(`Code node "${id}": process is ${process.length} characters — keep it under ${DSP_LIMITS.processChars}.`)
    process = process.slice(0, DSP_LIMITS.processChars)
  }
  if (init && init.length > DSP_LIMITS.initChars) {
    errors.push(`Code node "${id}": init is ${init.length} characters — keep it under ${DSP_LIMITS.initChars}.`)
    init = init.slice(0, DSP_LIMITS.initChars)
  }
  // Knob variables: the number settings.
  const settings: Record<string, number | string> = {}
  const vars: string[] = []
  for (const [k, v] of Object.entries(given)) {
    if (CODE_KEYS.has(k)) continue
    const x = typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : NaN
    if (!Number.isFinite(x)) {
      notes.push(`${id}.${k} isn't a number (dropped).`)
      continue
    }
    if (!/^[A-Za-z_$][\w$]*$/.test(k)) {
      errors.push(`Code node "${id}": "${k}" can't be a variable name (letters, digits and _ only).`)
      continue
    }
    if (vars.length >= DSP_LIMITS.vars) {
      errors.push(`Code node "${id}" has more than ${DSP_LIMITS.vars} knob variables — "${k}" was dropped.`)
      continue
    }
    if (Math.abs(x) > VAR_RANGE) notes.push(`${id}.${k} clamped to ±${VAR_RANGE}.`)
    vars.push(k)
    settings[k] = clamp(x, -VAR_RANGE, VAR_RANGE)
  }
  // Variables only a knob names: the code reads them, so they become knob variables too.
  if (wanted?.size) {
    const free = new Set(freeNames({ init, process }))
    for (const [k, v] of wanted) {
      if (vars.includes(k) || !free.has(k) || vars.length >= DSP_LIMITS.vars) continue
      vars.push(k)
      settings[k] = clamp(Number.isFinite(v) ? v : 0, -VAR_RANGE, VAR_RANGE)
      notes.push(`${id}: "${k}" became a knob variable (a knob drives it).`)
    }
  }
  if (init?.trim()) settings.init = init
  settings.process = process
  const r = compileDsp({ init, process }, { vars, sampleRate: 48000 })
  for (const e of r.errors.slice(0, 6)) errors.push(`Code node "${id}", ${formatIssue(e)}`)
  for (const w of r.warnings.slice(0, 3)) notes.push(`Code node "${id}", ${formatIssue(w)}`)
  return { id, type: 'dsp', settings }
}

function checkEffect(n: Record<string, unknown>, id: string, errors: string[], notes: string[]): PluginNode | null {
  const given = obj(n.settings)
  const want = String(given.effect ?? n.effect ?? '')
  const def = builtinDef(want)
  if (!def) {
    errors.push(`Effect node "${id}": "${want}" isn't a built-in effect. Use one of: ${builtinDefs().map((d) => d.id).join(', ')}.`)
    return null
  }
  const settings: Record<string, number | string> = { effect: def.id }
  for (const [k, v] of Object.entries(given)) {
    if (k === 'effect') continue
    const low = k.toLowerCase()
    const spec = def.params.find((p) => p.key === k) ?? def.params.find((p) => p.key.toLowerCase() === low || p.label.toLowerCase() === low)
    if (!spec) {
      notes.push(`${id}.${k} isn't a ${def.name} param (dropped).`)
      continue
    }
    if (spec.type === 'number') {
      const x = typeof v === 'number' ? v : Number(v)
      if (!Number.isFinite(x)) {
        notes.push(`${id}.${k} isn't a number (dropped).`)
        continue
      }
      const c = clamp(x, spec.min ?? -Infinity, spec.max ?? Infinity)
      if (c !== x) notes.push(`${id}.${spec.key} clamped to ${c}.`)
      settings[spec.key] = c
    } else if (spec.type === 'bool') {
      settings[spec.key] = v === true || v === 1 || v === '1' || v === 'true' || v === 'on' ? 1 : 0
    } else {
      const s = String(v).toLowerCase()
      const o = spec.options?.find((x) => x.value.toLowerCase() === s || x.label.toLowerCase() === s)
      if (o) settings[spec.key] = o.value
      else notes.push(`${id}.${spec.key} "${String(v)}" isn't one of ${spec.options?.map((x) => x.value).join('|')} (kept ${String(spec.default)}).`)
    }
  }
  return { id, type: 'effect', settings }
}

/**
 * Validate and bound whatever came back (the model's JSON, or a saved plugin being edited). Always returns
 * a design that builds; `errors` says whether it's worth keeping.
 */
export function checkDesign(raw: unknown): Checked {
  const errors: string[] = []
  const notes: string[] = []
  const r = obj(raw)
  const g = (r.graph && typeof r.graph === 'object' ? r.graph : r) as Record<string, unknown>
  const name = String(r.name ?? 'My plugin').replace(/\s+/g, ' ').trim().slice(0, 40) || 'My plugin'
  const description = String(r.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 220)
  const rawParams = Array.isArray(r.params) ? (r.params as Record<string, unknown>[]) : []
  const wanted = wantedVars(rawParams)

  // Nodes.
  const nodes: PluginNode[] = []
  const rawNodes = Array.isArray(g.nodes) ? (g.nodes as Record<string, unknown>[]) : []
  if (!rawNodes.length) errors.push('There are no nodes.')
  let codeCount = 0
  let effectCount = 0
  for (const raw0 of rawNodes.slice(0, LIMITS.nodes)) {
    let n = obj(raw0)
    const id = String(n.id ?? '')
    let type = String(n.type ?? '')
    if (!ID_RE.test(id) || id === 'in' || id === 'out') {
      errors.push(`Node id "${id}" is not allowed (letters, digits, _ or -, not "in"/"out").`)
      continue
    }
    if (nodes.some((x) => x.id === id)) {
      errors.push(`Node id "${id}" is used twice.`)
      continue
    }
    // Lenient: "code" means dsp; a built-in effect's id as the type means an effect node.
    if (type === 'code') {
      type = 'dsp'
      notes.push(`${id}: type "code" read as "dsp".`)
    } else if (type !== 'dsp' && type !== 'effect' && !isPrimitive(type) && builtinDef(type)) {
      n = { ...n, settings: { ...obj(n.settings), effect: type } }
      notes.push(`${id}: "${type}" became an effect node.`)
      type = 'effect'
    }
    if (type === 'dsp') {
      if (++codeCount > LIMITS.code) {
        errors.push(`Too many code nodes (max ${LIMITS.code}) — "${id}" was left out; combine the code instead.`)
        continue
      }
      nodes.push(checkCode(n, id, wanted.get(id), errors, notes))
      continue
    }
    if (type === 'effect') {
      if (++effectCount > LIMITS.effects) {
        errors.push(`Too many effect nodes (max ${LIMITS.effects}) — "${id}" was left out.`)
        continue
      }
      const node = checkEffect(n, id, errors, notes)
      if (node) nodes.push(node)
      continue
    }
    if (!isPrimitive(type)) {
      errors.push(`Node "${id}" has unknown type "${type}". Allowed: dsp, effect, ${Object.keys(NODE_SPECS).join(', ')}.`)
      continue
    }
    const spec = NODE_SPECS[type]
    const given = obj(n.settings)
    const settings: Record<string, number | string> = {}
    for (const [k, s] of Object.entries(spec)) {
      const v = given[k]
      if (s.kind === 'number') {
        const x = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
        settings[k] = Number.isFinite(x) ? clamp(x, s.min, s.max) : s.default
        if (Number.isFinite(x) && (x < s.min || x > s.max)) notes.push(`${id}.${k} clamped to ${settings[k]}.`)
      } else {
        const x = String(v ?? '')
        settings[k] = s.values.includes(x) ? x : s.default
        if (v !== undefined && !s.values.includes(x)) notes.push(`${id}.${k} "${x}" → ${s.default}.`)
      }
    }
    for (const k of Object.keys(given)) if (!(k in spec)) notes.push(`${id}.${k} isn't a ${type} setting (dropped).`)
    nodes.push({ id, type, settings })
  }
  if (rawNodes.length > LIMITS.nodes) notes.push(`Only the first ${LIMITS.nodes} nodes are kept.`)
  const byId = new Map(nodes.map((n) => [n.id, n]))

  // Edges.
  const edges: Edge[] = []
  const rawEdges = Array.isArray(g.edges) ? (g.edges as Record<string, unknown>[]) : []
  for (const e of rawEdges.slice(0, LIMITS.edges)) {
    const from = String(e?.from ?? '')
    const to = String(e?.to ?? '')
    const param = e?.param === undefined || e?.param === null || e?.param === '' ? undefined : String(e.param)
    const f = endpoint(from)
    const t = endpoint(to)
    const src = f.id === 'in' ? 'in' : byId.get(f.id)
    const dst = t.id === 'out' ? 'out' : byId.get(t.id)
    if (!src || f.id === 'out') {
      errors.push(`Edge from "${from}": no such source.`)
      continue
    }
    if (!dst || t.id === 'in') {
      errors.push(`Edge to "${to}": no such target.`)
      continue
    }
    if (f.id === t.id) {
      errors.push(`Edge ${from} → ${to} connects a node to itself (put a delay in the loop).`)
      continue
    }
    if (f.port === 1 && (src === 'in' || src.type !== 'split')) {
      errors.push(`"${from}": only a split has output :1.`)
      continue
    }
    if (param !== undefined) {
      if (dst === 'out') {
        errors.push(`Edge ${from} → out can't target a param.`)
        continue
      }
      const why = paramProblem(dst, param)
      if (why) {
        errors.push(why)
        continue
      }
    } else {
      if (dst !== 'out' && dst.type === 'oscillator') {
        errors.push(`Oscillator "${dst.id}" takes no audio input (connect to its "frequency" param instead).`)
        continue
      }
      if (t.port === 1 && (dst === 'out' || (dst.type !== 'merge' && dst.type !== 'dsp'))) {
        errors.push(`"${to}": only a merge (right channel) or a code node (its sidechain) has input :1.`)
        continue
      }
    }
    const key = `${from}>${to}>${param ?? ''}`
    if (edges.some((x) => `${x.from}>${x.to}>${x.param ?? ''}` === key)) continue
    edges.push(param ? { from, to, param } : { from, to })
  }

  // Oscillators only modulate: following audio edges from one must never reach "out" (a code node may take one
  // in — it decides what's heard).
  const audioNext = (id: string): string[] => edges.filter((e) => !e.param && endpoint(e.from).id === id).map((e) => endpoint(e.to).id)
  for (const osc of nodes.filter((n) => n.type === 'oscillator')) {
    const seen = new Set<string>()
    const stack = [osc.id]
    while (stack.length) {
      const id = stack.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      if (id === 'out') {
        errors.push(`Oscillator "${osc.id}" reaches the output as audio — connect it (through a depth gain) to a param instead.`)
        break
      }
      stack.push(...audioNext(id).filter((x) => byId.get(x)?.type !== 'dsp'))
    }
  }

  // Cycles: every loop must include a delay. Loops without one are dropped (Web Audio would mute them).
  const next = (id: string): string[] => edges.filter((e) => endpoint(e.from).id === id).map((e) => endpoint(e.to).id)
  const sccs = stronglyConnected(['in', ...nodes.map((n) => n.id), 'out'], next)
  const inLoop = new Set<string>()
  for (const comp of sccs) {
    if (comp.length < 2) continue
    if (!comp.some((id) => byId.get(id)?.type === 'delay')) {
      errors.push(`Feedback loop ${comp.join(' → ')} has no delay node.`)
      // Drop the edges inside that loop.
      const set = new Set(comp)
      for (let i = edges.length - 1; i >= 0; i--) if (set.has(endpoint(edges[i].from).id) && set.has(endpoint(edges[i].to).id)) edges.splice(i, 1)
      continue
    }
    for (const id of comp) inLoop.add(id)
  }
  // Keep loops stable: gains under 0.95, delays past one render quantum, no boosts in the loop.
  for (const id of inLoop) {
    const n = byId.get(id)!
    if (n.type === 'gain') n.settings.gain = clamp(Number(n.settings.gain), -0.95, 0.95)
    if (n.type === 'delay') n.settings.delayTime = Math.max(0.003, Number(n.settings.delayTime))
    if (n.type === 'biquad') {
      n.settings.gain = Math.min(0, Number(n.settings.gain))
      if (n.settings.type === 'lowpass' || n.settings.type === 'highpass') n.settings.Q = Math.min(0, Number(n.settings.Q))
    }
  }

  // Small models often forget to wire "in" or "out": connect the loose ends (never a modulator's chain).
  {
    const audioFrom = (id: string): string[] => edges.filter((e) => !e.param && endpoint(e.from).id === id).map((e) => endpoint(e.to).id)
    const hasAudioIn = (id: string): boolean => edges.some((e) => !e.param && endpoint(e.to).id === id)
    const modulating = new Set<string>()
    for (const osc of nodes.filter((n) => n.type === 'oscillator')) {
      const stack = [osc.id]
      while (stack.length) {
        const id = stack.pop()!
        if (modulating.has(id) || id === 'out') continue
        modulating.add(id)
        stack.push(...audioFrom(id))
      }
    }
    for (const n of nodes) if (!audioFrom(n.id).length && edges.some((e) => e.param && endpoint(e.from).id === n.id)) modulating.add(n.id)
    if (nodes.length && !audioFrom('in').length) {
      const heads = nodes.filter((n) => !modulating.has(n.id) && !hasAudioIn(n.id))
      for (const n of heads) edges.push({ from: 'in', to: n.id })
      if (heads.length) notes.push(`Connected the input to ${heads.map((n) => n.id).join(', ')}.`)
    }
    const reached = new Set<string>()
    const stack = ['in']
    while (stack.length) {
      const id = stack.pop()!
      if (reached.has(id)) continue
      reached.add(id)
      stack.push(...audioFrom(id))
    }
    if (!reached.has('out')) {
      const tails = nodes.filter((n) => reached.has(n.id) && !modulating.has(n.id) && !audioFrom(n.id).length)
      for (const n of tails) edges.push({ from: n.id, to: 'out' })
      if (tails.length) notes.push(`Connected ${tails.map((n) => n.id).join(', ')} to the output.`)
    }
  }

  // The signal must get through.
  const reach = new Set<string>()
  const stack = ['in']
  while (stack.length) {
    const id = stack.pop()!
    if (reach.has(id)) continue
    reach.add(id)
    stack.push(...audioNext(id))
  }
  if (!reach.has('out')) errors.push('No audio path from "in" to "out".')

  // Code nodes that read a sidechain nobody feeds.
  for (const n of nodes)
    if (n.type === 'dsp' && /\bside[LR]\b/.test(String(n.settings.process) + String(n.settings.init ?? '')) && !edges.some((e) => !e.param && e.to === `${n.id}:1`))
      notes.push(`Code node "${n.id}" reads sideL / sideR, but nothing is wired to "${n.id}:1" (they stay silent).`)

  // Macro knobs.
  const params: DawPluginParam[] = []
  for (const p of rawParams.slice(0, LIMITS.params)) {
    const key = String(p?.key ?? '')
      .replace(/[^\w]/g, '')
      .slice(0, 24)
    if (!/^[A-Za-z]/.test(key) || params.some((x) => x.key === key) || key === 'bypass' || key === 'on' || key.startsWith('_')) {
      errors.push(`Param key "${String(p?.key)}" is invalid or repeated.`)
      continue
    }
    let min = Number(p.min)
    let max = Number(p.max)
    if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) {
      min = 0
      max = 100
      notes.push(`${key}: range set to 0–100.`)
    }
    if (min > max) [min, max] = [max, min]
    const targets: DawPluginParam['targets'] = []
    for (const t of (Array.isArray(p.targets) ? (p.targets as Record<string, unknown>[]) : []).slice(0, LIMITS.targets)) {
      const node = byId.get(String(t?.node ?? ''))
      const setting = String(t?.setting ?? '')
      const range = node ? targetRange(node, setting) : undefined
      if (!node || !range || typeof range === 'string') {
        errors.push(node && typeof range === 'string' && !isPrimitive(node.type) ? `Param "${key}": ${range}` : `Param "${key}" targets ${String(t?.node)}.${setting}, which isn't a numeric setting.`)
        continue
      }
      let fallbackMin = range.min
      let fallbackMax = range.max
      if (node.type === 'dsp') {
        // A code variable has no natural range: 0 … twice its value (or 1).
        const v = Number(node.settings[setting])
        fallbackMin = 0
        fallbackMax = Number.isFinite(v) && v > 0 ? v * 2 : 1
        if (!Number.isFinite(Number(t.min)) || !Number.isFinite(Number(t.max))) notes.push(`${key} → ${node.id}.${setting}: range set to ${fallbackMin}–${fallbackMax}.`)
      }
      let tmin = clamp(Number.isFinite(Number(t.min)) ? Number(t.min) : fallbackMin, range.min, range.max)
      let tmax = clamp(Number.isFinite(Number(t.max)) ? Number(t.max) : fallbackMax, range.min, range.max)
      if (inLoop.has(node.id) && node.type === 'gain') {
        tmin = clamp(tmin, -0.95, 0.95)
        tmax = clamp(tmax, -0.95, 0.95)
      }
      const curve = t.curve === 'log' && tmin > 0 && tmax > 0 ? 'log' : 'linear'
      targets.push({ node: node.id, setting, min: tmin, max: tmax, curve })
    }
    if (!targets.length) {
      errors.push(`Param "${key}" controls nothing.`)
      continue
    }
    params.push({
      key,
      label: String(p.label ?? key).slice(0, 16),
      min,
      max,
      default: clamp(Number.isFinite(Number(p.default)) ? Number(p.default) : (min + max) / 2, min, max),
      unit: p.unit ? String(p.unit).slice(0, 6) : undefined,
      targets
    })
  }
  if (!params.length) notes.push('No knobs: the plugin has no controls.')
  return { design: { name, description, graph: { nodes, edges }, params }, errors, notes }
}

/** Tarjan's strongly connected components. */
function stronglyConnected(ids: string[], next: (id: string) => string[]): string[][] {
  let index = 0
  const idx = new Map<string, number>()
  const low = new Map<string, number>()
  const on = new Set<string>()
  const stack: string[] = []
  const out: string[][] = []
  const visit = (v: string): void => {
    idx.set(v, index)
    low.set(v, index)
    index++
    stack.push(v)
    on.add(v)
    for (const w of next(v)) {
      if (!idx.has(w)) {
        visit(w)
        low.set(v, Math.min(low.get(v)!, low.get(w)!))
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!))
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = []
      let w: string
      do {
        w = stack.pop()!
        on.delete(w)
        comp.push(w)
      } while (w !== v)
      out.push(comp)
    }
  }
  for (const id of ids) if (!idx.has(id)) visit(id)
  return out
}

// ─── Starting points ─────────────────────────────────────────────────────────

/** "Start from…": a built-in effect, or one of the user's plugins. */
export type PluginStart = { kind: 'effect'; type: string } | { kind: 'plugin'; id: string }

/**
 * A design to start from: the built-in effect as one `effect` node with knobs on its main numeric params (the
 * knobs show the effect's own units), or a copy of a saved plugin.
 */
export function startDesign(start: PluginStart): PluginDesign {
  if (start.kind === 'plugin') {
    const p = pluginById(start.id)
    if (!p) throw new Error('That plugin no longer exists.')
    return structuredClone({ name: p.name, description: p.description, graph: p.graph, params: p.params })
  }
  const def = builtinDef(start.type)
  if (!def) throw new Error(`There’s no built-in effect “${start.type}”.`)
  const id = /^[A-Za-z][\w-]{0,31}$/.test(def.id) ? def.id : 'fx'
  const settings: Record<string, number | string> = { effect: def.id }
  for (const p of def.params) settings[p.key] = typeof p.default === 'boolean' ? (p.default ? 1 : 0) : p.default
  // Knobs: the numeric params (bands that start switched off left out), automatable ones first when there are many.
  const bandOff = (p: FxParamSpec): boolean => {
    const m = /^(b\d+)/.exec(p.key)
    return !!m && settings[`${m[1]}on`] === 0
  }
  const numeric = def.params.filter((p) => p.type === 'number' && !bandOff(p))
  const ranked = numeric.length > 6 ? [...numeric].sort((a, b) => Number(!!b.automatable) - Number(!!a.automatable)).slice(0, 6) : numeric
  const chosen = numeric.filter((p) => ranked.includes(p))
  const params: DawPluginParam[] = chosen.map((p) => {
    const band = /^b(\d+)/.exec(p.key)
    const min = p.min ?? 0
    const max = p.max ?? 100
    return { key: p.key, label: (band ? `${band[1]} ${p.label}` : p.label).slice(0, 16), min, max, default: num(p.default, min), unit: p.unit, targets: [{ node: id, setting: p.key, min, max }] }
  })
  return {
    name: def.name,
    description: def.description,
    graph: {
      nodes: [{ id, type: 'effect', settings }],
      edges: [
        { from: 'in', to: id },
        { from: id, to: 'out' }
      ]
    },
    params
  }
}

// ─── Building ────────────────────────────────────────────────────────────────

/** Whether a knob target is an AudioParam (so a straight-line knob can be automated). */
function targetIsParam(plugin: PluginDesign, t: DawPluginParam['targets'][number]): boolean {
  const n = plugin.graph.nodes.find((x) => x.id === t.node)
  if (!n) return false
  if (n.type === 'dsp') return codeVars(n).includes(t.setting)
  if (n.type === 'effect') return !!effectDefOf(n)?.params.find((p) => p.key === t.setting)?.automatable
  const s = NODE_SPECS[n.type][t.setting]
  return s?.kind === 'number' && !!s.param
}

/** A knob is automatable when every target is an AudioParam on a straight line. */
function linearParam(plugin: PluginDesign, p: DawPluginParam): boolean {
  return p.targets.every((t) => t.curve !== 'log' && targetIsParam(plugin, t))
}

export function pluginDef(plugin: DawPlugin | (PluginDesign & { id: string; prompt?: string })): FxDef {
  const params: FxParamSpec[] = plugin.params.map((p) => ({
    key: p.key,
    label: p.label,
    type: 'number',
    default: p.default,
    min: p.min,
    max: p.max,
    step: Math.abs(p.max - p.min) / 200 || 0.01,
    unit: p.unit,
    log: p.min > 0 && p.max / p.min >= 20,
    automatable: linearParam(plugin, p)
  }))
  return {
    id: `plugin:${plugin.id}`,
    name: plugin.name,
    description: plugin.description || 'A plugin you made.',
    category: 'custom',
    params,
    learn: plugin.prompt ? `Made from: “${plugin.prompt}”. ${plugin.description}` : plugin.description
  }
}

/** Live state the rack / dialog can show: code nodes that didn't compile or stopped (by node id). */
export interface PluginState {
  codeErrors: Record<string, string>
}

async function buildGraph(kit: Kit, plugin: PluginDesign, values: FxParams, opts: { raw?: boolean } = {}): Promise<Built> {
  const { ctx } = kit
  const input = kit.stereo()
  const outSum = kit.gain(1)
  let output: AudioNode = outSum
  if (!opts.raw) {
    const ceiling = kit.gain(0.25)
    const safety = kit.shaper(safetyCurve())
    kit.chain(outSum, ceiling, safety)
    output = safety
  }
  // Where each knob puts its targets at the start (code nodes and effects are built with these values).
  const start = new Map<string, Record<string, number>>()
  for (const p of plugin.params) {
    const v = clamp(num(values[p.key], p.default), Math.min(p.min, p.max), Math.max(p.min, p.max))
    for (const t of p.targets) {
      const m = start.get(t.node) ?? {}
      m[t.setting] = mapTarget(p, t, v)
      start.set(t.node, m)
    }
  }
  // Each node: where audio goes in, where it comes out, and its params by setting name.
  interface Live {
    type: NodeType
    in: AudioNode
    out: AudioNode
    /** Audio inputs (a code node's second one is its sidechain). */
    inputs: number
    params: Record<string, AudioParam>
    apply(setting: string, v: number, when: number | undefined, init: boolean): void
  }
  const live = new Map<string, Live>()
  const glideTo = (p: AudioParam, v: number, when: number | undefined, init: boolean): void => kit.direct(p).set(v, when, init)
  const irTimers: ReturnType<typeof setTimeout>[] = []
  kit.cleanups.push(() => irTimers.forEach(clearTimeout))
  const state: PluginState = { codeErrors: {} }
  for (const n of plugin.graph.nodes) {
    const s = n.settings
    const numOf = (k: string): number => num(s[k], ((isPrimitive(n.type) ? NODE_SPECS[n.type][k] : undefined) as { default?: number } | undefined)?.default ?? 0)
    switch (n.type) {
      case 'gain': {
        const g = kit.gain(numOf('gain'))
        live.set(n.id, { type: n.type, in: g, out: g, inputs: 1, params: { gain: g.gain }, apply: (_k, v, w, i) => glideTo(g.gain, v, w, i) })
        break
      }
      case 'biquad': {
        const b = kit.biquad(str(s.type, 'lowpass') as BiquadFilterType, numOf('frequency'), numOf('Q'), numOf('gain'))
        b.detune.value = numOf('detune')
        const params = { frequency: b.frequency, Q: b.Q, gain: b.gain, detune: b.detune }
        live.set(n.id, { type: n.type, in: b, out: b, inputs: 1, params, apply: (k, v, w, i) => params[k as keyof typeof params] && glideTo(params[k as keyof typeof params], v, w, i) })
        break
      }
      case 'delay': {
        const d = kit.delay(4.05, numOf('delayTime'))
        live.set(n.id, { type: n.type, in: d, out: d, inputs: 1, params: { delayTime: d.delayTime }, apply: (_k, v, w, i) => glideTo(d.delayTime, v, w, i) })
        break
      }
      case 'compressor': {
        const c = kit.comp()
        const params = { threshold: c.threshold, ratio: c.ratio, knee: c.knee, attack: c.attack, release: c.release }
        for (const [k, p] of Object.entries(params)) p.value = numOf(k)
        live.set(n.id, { type: n.type, in: c, out: c, inputs: 1, params, apply: (k, v, w, i) => params[k as keyof typeof params] && glideTo(params[k as keyof typeof params], v, w, i) })
        break
      }
      case 'waveshaper': {
        const curveName = str(s.curve, 'soft')
        const sh = kit.shaper(undefined, str(s.oversample, '2x') as OverSampleType)
        const draw = (amount: number): void => {
          const drive = dbToGain((amount / 100) * 30)
          const len = 4096
          const c = new Float32Array(len)
          for (let i = 0; i < len; i++) c[i] = shapeAt(curveName, ((i / (len - 1)) * 2 - 1) * drive)
          sh.curve = c
        }
        draw(numOf('amount'))
        live.set(n.id, { type: n.type, in: sh, out: sh, inputs: 1, params: {}, apply: (k, v) => k === 'amount' && draw(v) })
        break
      }
      case 'convolver': {
        const cv = kit.convolver()
        const st = { size: numOf('size'), damping: numOf('damping') }
        const ir = str(s.ir, 'hall')
        cv.buffer = makeIR(ctx, ir, st.size, st.damping)
        let timer: ReturnType<typeof setTimeout> | undefined
        live.set(n.id, {
          type: n.type,
          in: cv,
          out: cv,
          inputs: 1,
          params: {},
          apply: (k, v, _w, init) => {
            if (k !== 'size' && k !== 'damping') return
            st[k] = v
            if (init) cv.buffer = makeIR(ctx, ir, st.size, st.damping)
            else {
              clearTimeout(timer)
              timer = setTimeout(() => (cv.buffer = makeIR(ctx, ir, st.size, st.damping)), 80)
              irTimers.push(timer)
            }
          }
        })
        break
      }
      case 'panner': {
        const p = kit.panner(numOf('pan'))
        live.set(n.id, { type: n.type, in: p, out: p, inputs: 1, params: { pan: p.pan }, apply: (_k, v, w, i) => glideTo(p.pan, v, w, i) })
        break
      }
      case 'oscillator': {
        const o = kit.osc(str(s.type, 'sine') as OscillatorType, numOf('frequency'))
        o.detune.value = numOf('detune')
        const params = { frequency: o.frequency, detune: o.detune }
        live.set(n.id, { type: n.type, in: o, out: o, inputs: 1, params, apply: (k, v, w, i) => params[k as keyof typeof params] && glideTo(params[k as keyof typeof params], v, w, i) })
        break
      }
      case 'split': {
        const st = kit.stereo()
        const sp = kit.split(2)
        st.connect(sp)
        live.set(n.id, { type: n.type, in: st, out: sp, inputs: 1, params: {}, apply: () => {} })
        break
      }
      case 'merge': {
        const m = kit.merge(2)
        live.set(n.id, { type: n.type, in: m, out: m, inputs: 2, params: {}, apply: () => {} })
        break
      }
      case 'dsp': {
        const vars = codeVars(n)
        const at = start.get(n.id) ?? {}
        const parameterData: Record<string, number> = {}
        vars.forEach((v, i) => (parameterData[`p${i}`] = clamp(at[v] ?? num(s[v], 0), -VAR_RANGE, VAR_RANGE)))
        const code = codeOf(n)
        const node = await dspWorkletNode(ctx, { ...code, vars, ...songClock(ctx) }, parameterData)
        if (!node) {
          // No worklet here: the sound passes through.
          const g = kit.stereo()
          state.codeErrors[n.id] = 'Code can’t run here (no AudioWorklet).'
          live.set(n.id, { type: n.type, in: g, out: g, inputs: 1, params: {}, apply: () => {} })
          break
        }
        kit.track(node)
        node.port.onmessage = (e: MessageEvent) => {
          const d = e.data as { t?: string; message?: string }
          if (d?.t === 'error' && d.message) {
            state.codeErrors[n.id] = d.message
            console.warn(`[daw] plugin “${plugin.name}”, code node "${n.id}":`, d.message)
          }
        }
        const unfollow = followSong(ctx, node.port)
        kit.cleanups.push(() => {
          unfollow()
          node.port.onmessage = null
          node.port.postMessage('stop')
        })
        const params: Record<string, AudioParam> = {}
        vars.forEach((v, i) => {
          const p = node.parameters.get(`p${i}`)
          if (p) params[v] = p
        })
        live.set(n.id, { type: n.type, in: node, out: node, inputs: 2, params, apply: (k, v, w, i) => params[k] && glideTo(params[k], clamp(v, -VAR_RANGE, VAR_RANGE), w, i) })
        break
      }
      case 'effect': {
        const def = effectDefOf(n)
        if (!def || !builtins) {
          const g = kit.stereo()
          live.set(n.id, { type: n.type, in: g, out: g, inputs: 1, params: {}, apply: () => {} })
          break
        }
        const fxParams: DawEffect['params'] = {}
        for (const [k, v] of Object.entries(s)) if (k !== 'effect') fxParams[k] = v
        Object.assign(fxParams, start.get(n.id))
        const inst = await builtins.create(ctx, { id: `${n.id}`, type: def.id, on: true, params: fxParams })
        kit.cleanups.push(() => inst.dispose())
        const params: Record<string, AudioParam> = {}
        for (const spec of def.params) {
          const p = spec.automatable ? inst.param?.(spec.key) : undefined
          if (p) params[spec.key] = p
        }
        // Built with the knobs' starting values, so the first apply is already done.
        live.set(n.id, { type: n.type, in: inst.input, out: inst.output, inputs: 1, params, apply: (k, v, w, init) => !init && inst.set(k, v, w) })
        break
      }
    }
  }
  for (const e of plugin.graph.edges) {
    const f = endpoint(e.from)
    const t = endpoint(e.to)
    const src = f.id === 'in' ? input : live.get(f.id)?.out
    if (!src) continue
    try {
      if (e.param) {
        const p = live.get(t.id)?.params[e.param]
        if (p) src.connect(p, f.port)
      } else {
        const to = live.get(t.id)
        const dst = t.id === 'out' ? outSum : to?.in
        if (!dst) continue
        if (t.port === 1 && (to?.inputs ?? 1) < 2) continue
        src.connect(dst, f.port, t.id !== 'out' && (to?.inputs ?? 1) > 1 ? t.port : 0)
      }
    } catch (err) {
      console.warn('[daw] plugin edge', e, err)
    }
  }
  // Macro knobs.
  const ctls: Record<string, Ctl> = {}
  for (const p of plugin.params) {
    const targets = linearParam(plugin, p)
      ? p.targets.map((t) => {
          const slope = p.max === p.min ? 0 : (t.max - t.min) / (p.max - p.min)
          return { param: live.get(t.node)?.params[t.setting], scale: slope, base: t.min - slope * p.min }
        })
      : null
    if (targets && targets.every((t) => !!t.param)) {
      // Automatable: one source in the knob's units drives every target along its line.
      ctls[p.key] = kit.bridge(num(values[p.key], p.default), targets as { param: AudioParam; scale: number; base: number }[])
    } else {
      ctls[p.key] = fn((v, when, init) => {
        const x = clamp(num(v, p.default), Math.min(p.min, p.max), Math.max(p.min, p.max))
        for (const t of p.targets) live.get(t.node)?.apply(t.setting, mapTarget(p, t, x), when, init)
      })
    }
  }
  return { input, output, ctls, extras: { state: () => ({ ...state }) } }
}

// ─── Instances ───────────────────────────────────────────────────────────────

/** Designs being previewed in the Create plugin dialog (not saved yet). */
const drafts = new Map<string, DawPlugin>()

export function setDraft(plugin: DawPlugin): void {
  drafts.set(plugin.id, plugin)
}
export function dropDraft(id: string): void {
  drafts.delete(id)
}

export function pluginById(id: string): DawPlugin | undefined {
  return drafts.get(id) ?? db.get('dawPlugins', id)
}

/**
 * A plugin instance. Its graph can be swapped in place: `set('_rev', …)` rebuilds from the latest saved (or
 * draft) design, so an edited plugin updates on every track that uses it without touching the chain.
 */
export async function createPlugin(ctx: BaseAudioContext, effect: DawEffect, plugin: DawPlugin | undefined): Promise<FxInstanceX> {
  const id = effect.type.slice('plugin:'.length)
  const values: FxParams = { ...effect.params }
  const input = ctx.createGain()
  const output = ctx.createGain()
  const empty: DawPlugin = { id, name: 'Missing plugin', description: 'This plugin was deleted.', graph: { nodes: [], edges: [{ from: 'in', to: 'out' }] }, params: [], createdAt: 0, updatedAt: 0 }
  let current = plugin ?? empty
  let bypassed = false
  const mount = async (p: DawPlugin): Promise<FxInstanceX> => {
    const checked = checkDesign(p).design
    const def = pluginDef({ ...p, ...checked, id: p.id })
    const inst = await instantiate(ctx, def, { ...effect, on: true, params: values }, (kit, vals) => buildGraph(kit, checked, vals))
    if (bypassed) inst.set('bypass', true)
    return inst
  }
  let inner = await mount(current)
  input.connect(inner.input)
  inner.output.connect(output)
  const shell: FxInstanceX = {
    get def() {
      return inner.def
    },
    input,
    output,
    get extras() {
      return inner.extras
    },
    set(key, value, when) {
      if (key === '_rev') {
        const latest = pluginById(id)
        if (!latest) return
        current = latest
        void mount(current).then((next) => {
          const old = inner
          inner = next
          input.connect(next.input)
          next.output.connect(output)
          input.disconnect(old.input)
          old.dispose()
        })
        return
      }
      if (key === 'bypass') bypassed = value === true
      if (key === 'on') bypassed = value === false
      else if (key !== 'bypass') values[key] = value
      inner.set(key, value, when)
    },
    param: (key) => inner.param?.(key),
    meter: () => inner.meter?.(),
    dispose() {
      inner.dispose()
      input.disconnect()
      output.disconnect()
    }
  }
  return shell
}

// ─── Hearing a design offline ────────────────────────────────────────────────

/**
 * Play stereo audio through a design in an OfflineAudioContext (knobs at `values`, defaults otherwise).
 * `raw`: before the output ceiling. For previews (before / after pictures) and the sound check.
 */
export async function renderDesign(design: PluginDesign, input: { L: Float32Array; R: Float32Array }, sampleRate: number, values: FxParams = {}, opts: { raw?: boolean } = {}): Promise<{ L: Float32Array; R: Float32Array }> {
  const checked = checkDesign(design).design
  const n = input.L.length
  const ctx = new OfflineAudioContext(2, Math.max(1, n), sampleRate)
  const kit = new Kit(ctx)
  const vals: FxParams = { ...Object.fromEntries(checked.params.map((p) => [p.key, p.default])), ...values }
  const built = await buildGraph(kit, checked, vals, { raw: opts.raw })
  for (const p of checked.params) built.ctls[p.key]?.set(vals[p.key], undefined, true)
  const buf = ctx.createBuffer(2, Math.max(1, n), sampleRate)
  buf.copyToChannel(input.L as Float32Array<ArrayBuffer>, 0)
  buf.copyToChannel(input.R as Float32Array<ArrayBuffer>, 1)
  const src = ctx.createBufferSource()
  src.buffer = buf
  src.connect(built.input)
  built.output.connect(ctx.destination)
  src.start()
  try {
    const out = await ctx.startRendering()
    return { L: out.getChannelData(0), R: out.getChannelData(1) }
  } finally {
    built.dispose?.()
    kit.dispose()
  }
}

/** Nodes whose output is heard (an audio path to "out"), as opposed to ones that only drive params. */
function heardNodes(design: PluginDesign): Set<string> {
  const heard = new Set<string>(['out'])
  let grew = true
  while (grew) {
    grew = false
    for (const e of design.graph.edges) {
      if (e.param) continue
      const from = endpoint(e.from).id
      if (!heard.has(from) && heard.has(endpoint(e.to).id)) {
        heard.add(from)
        grew = true
      }
    }
  }
  return heard
}

/**
 * The sound check (fx/sound-check.ts): each code node runs over the test material through the DSP language, and
 * — where Web Audio exists — the whole plugin is rendered offline at the default knobs and at every knob's max and
 * min. Undefined when there was nothing it could play (no code nodes and no Web Audio).
 */
export async function testDesign(design: PluginDesign): Promise<PluginTest | undefined> {
  const offline = typeof OfflineAudioContext !== 'undefined'
  const problems: Problem[] = []
  let level: Analysis | undefined
  const heard = heardNodes(design)
  const code = design.graph.nodes.filter((n) => n.type === 'dsp')
  for (const n of code) {
    const control = !heard.has(n.id)
    const sidechain = design.graph.edges.some((e) => !e.param && e.to === `${n.id}:1`)
    // With the whole plugin rendered below, a node on its own is only judged on hard faults (it may be one stage).
    const c = checkCodeNode(n, codeVars(n), design.params, { control, sidechain, hardOnly: offline })
    problems.push(...c.problems)
    if (!offline && !control && c.analysis) level = c.analysis
  }
  if (offline) {
    const m = checkMaterial()
    for (const scenario of ['default', 'max', 'min'] as const) {
      const values = Object.fromEntries(design.params.map((p) => [p.key, knobValue(p, scenario)]))
      try {
        const out = await renderDesign(design, m, m.sr, values, { raw: true })
        const a = analyse(out.L, out.R, m)
        if (scenario === 'default') level = a
        for (const p of judge(a, m, 'The plugin', scenario)) if (!problems.some((x) => x.kind === p.kind)) problems.push(p)
      } catch (err) {
        problems.push({ kind: 'broken', text: `The plugin didn't render: ${err instanceof Error ? err.message : String(err)}` })
        break
      }
    }
  } else if (!code.length) return undefined
  return summarize(problems, level)
}

// ─── Design with the text model ──────────────────────────────────────────────

function nodeGuide(): string {
  return Object.entries(NODE_SPECS)
    .map(([type, settings]) => {
      const list = Object.entries(settings).map(([k, s]) => (s.kind === 'enum' ? `${k} (${s.help})` : `${k}${s.help ? ` (${s.help})` : ''} ${s.min}…${s.max}`))
      return `- ${type}: ${list.length ? list.join(', ') : 'no settings'}`
    })
    .join('\n')
}

const short = (x: number | undefined): string => (x === undefined ? '?' : String(Math.round(x * 1000) / 1000))

/** One line per built-in effect: its params, ranges and defaults (`*` = takes a param edge). */
export function effectGuide(defs: FxDef[] = builtinDefs()): string {
  return defs
    .map((d) => {
      const parts: string[] = []
      let bands = 0
      for (const p of d.params) {
        const band = /^b(\d+)(\w+)$/.exec(p.key)
        if (band) {
          bands = Math.max(bands, Number(band[1]))
          if (band[1] !== '1') continue
        }
        const k = band ? `b<n>${band[2]}` : p.key
        const star = p.automatable ? '*' : ''
        if (p.type === 'number') parts.push(`${k}${star} ${short(p.min)}–${short(p.max)}${p.unit ?? ''}${band ? '' : ` (${typeof p.default === 'number' ? short(p.default) : String(p.default)})`}`)
        else if (p.type === 'bool') parts.push(`${k} 0/1`)
        else {
          const o = (p.options ?? []).map((x) => x.value)
          parts.push(`${k} ${o.slice(0, 6).join('|')}${o.length > 6 ? '|…' : ''}`)
        }
      }
      return `- ${d.id}: ${parts.join(', ')}${bands ? ` (bands n = 1…${bands})` : ''}`
    })
    .join('\n')
}

/** The design as the model writes it. */
function designJson(d: PluginDesign): string {
  return JSON.stringify({ name: d.name, description: d.description, nodes: d.graph.nodes, edges: d.graph.edges, params: d.params })
}

function designRequest(prompt: string, base: PluginDesign | undefined, start: PluginStart | undefined): string {
  if (!base) return `Build this effect: ${prompt}`
  if (start?.kind === 'effect')
    return `Start from the built-in ${base.name} effect, here as one "effect" node:\n${designJson(base)}\n\nMake it into: ${prompt}\nKeep what helps and change its settings, add your own dsp code or other nodes around it — or replace it if that serves the request better. Answer with the whole JSON.`
  return `Here is the current plugin:\n${designJson(base)}\n\nChange it: ${prompt}\nAnswer with the whole updated JSON.`
}

/**
 * The JSON object in a reply, forgiving the usual slips: Markdown fences, thinking, raw line breaks inside strings
 * (code!), backtick strings, // comments and trailing commas.
 */
export function parseDesignJson(text: string): Record<string, unknown> | null {
  let body = text.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const fenced = /```(?:json|JSON)?\s*\n([\s\S]*?)\n\s*```/.exec(body)
  if (fenced && fenced[1].includes('{')) body = fenced[1]
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  const slice = body.slice(start, end + 1)
  for (const candidate of [slice, repairJson(slice)]) {
    try {
      const v = JSON.parse(candidate) as unknown
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
    } catch {
      /* try the repaired text */
    }
  }
  return null
}

function repairJson(s: string): string {
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inStr) {
      if (esc) {
        out += c
        esc = false
      } else if (c === '\\') {
        out += c
        esc = true
      } else if (c === '"') {
        inStr = false
        out += c
      } else if (c === '\n') out += '\\n'
      else if (c === '\r') continue
      else if (c === '\t') out += '\\t'
      else out += c
      continue
    }
    if (c === '"') {
      inStr = true
      out += c
    } else if (c === '`') {
      // A template-literal string → a JSON string.
      let j = i + 1
      let str = ''
      while (j < s.length && s[j] !== '`') {
        if (s[j] === '\\' && s[j + 1] === '`') {
          str += '`'
          j += 2
          continue
        }
        str += s[j]
        j++
      }
      out += JSON.stringify(str)
      i = j
    } else if (c === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i++
      out += '\n'
    } else out += c
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

export interface DesignProgress {
  /** 'writing' while the model writes, 'fixing' when it gets its errors or sound problems back, 'testing' during the sound check. */
  phase: 'writing' | 'fixing' | 'testing'
  attempt: number
  chars: number
  /** While fixing: what it was asked to fix. */
  issues?: string[]
}

/** Lower is better: builds, then sounds right, then fewest problems. */
function score(c: Checked): number {
  return (c.errors.length ? 1000 + c.errors.length * 10 : 0) + (c.test && !c.test.ok ? 100 + c.test.problems.length : 0)
}

/**
 * Ask the text model for a plugin, check it, play it over the test material, and give it its errors and sound
 * problems back (up to two more tries). `base` refines an existing design ("make it darker"); `start` begins from
 * a built-in effect or a saved plugin (as if refining it). The best try comes back, its sound check in `test`.
 */
export async function designPlugin(opts: { prompt: string; llm: LlmChoice; base?: PluginDesign; start?: PluginStart; onProgress?: (p: DesignProgress) => void; signal?: AbortSignal }): Promise<Checked> {
  const base = opts.base ?? (opts.start ? startDesign(opts.start) : undefined)
  const request = designRequest(opts.prompt, base, opts.base ? undefined : opts.start)
  const system = designSystemPrompt(nodeGuide(), effectGuide())
  let messages: { role: 'user' | 'assistant'; content: string }[] = [{ role: 'user', content: request }]
  const tries: Checked[] = []
  let issues: string[] | undefined
  // JSON mode where the server takes it (LM Studio rejects response_format json_object; the prompt asks for JSON anyway).
  const kind = (db.get('connectors', opts.llm.connectorId) as { kind?: string } | undefined)?.kind
  const jsonMode = kind !== 'lmstudio' && kind !== 'device'
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (opts.signal?.aborted) throw new Error('Canceled')
    const phase = attempt === 1 ? 'writing' : 'fixing'
    opts.onProgress?.({ phase, attempt, chars: 0, issues })
    const h = streamLlm({ connectorId: opts.llm.connectorId, model: opts.llm.model, system, messages, maxTokens: 4000, temperature: 0.4, json: jsonMode }, (full) => opts.onProgress?.({ phase, attempt, chars: full.length, issues }))
    const abort = (): void => h.abort()
    opts.signal?.addEventListener('abort', abort)
    let text: string
    try {
      text = (await h.done).text
    } finally {
      opts.signal?.removeEventListener('abort', abort)
    }
    if (opts.signal?.aborted) throw new Error('Canceled')
    const json = parseDesignJson(text)
    // Each fix round shows the model its last answer and what to change (not the whole history: small contexts).
    if (!json) {
      issues = ['The answer was not a JSON object.']
      messages = [messages[0], { role: 'assistant', content: text.slice(0, 4000) }, { role: 'user', content: 'That was not a JSON object. Answer with only the JSON object.' }]
      continue
    }
    const checked = checkDesign(json)
    tries.push(checked)
    const answer = { role: 'assistant' as const, content: JSON.stringify(json).slice(0, 14000) }
    if (checked.errors.length) {
      issues = checked.errors.slice(0, 10)
      messages = [messages[0], answer, { role: 'user', content: `Fix these problems and answer with the whole corrected JSON:\n- ${issues.join('\n- ')}` }]
      continue
    }
    opts.onProgress?.({ phase: 'testing', attempt, chars: 0 })
    try {
      checked.test = await testDesign(checked.design)
    } catch (err) {
      console.warn('[daw] plugin sound check:', err)
    }
    if (opts.signal?.aborted) throw new Error('Canceled')
    if (!checked.test || checked.test.ok) return checked
    issues = checked.test.problems
    const hints = checked.notes.filter((n) => n.startsWith('Code node')).slice(0, 3)
    messages = [
      messages[0],
      answer,
      {
        role: 'user',
        content: `It builds. Played over a noise burst, a sine sweep, a kick, drums and a voice, it has these problems — fix them and answer with the whole corrected JSON:\n- ${issues.join('\n- ')}${hints.length ? `\nAlso check:\n- ${hints.join('\n- ')}` : ''}`
      }
    ]
  }
  if (tries.length) return tries.reduce((best, c) => (score(c) <= score(best) ? c : best))
  throw new Error('The model did not return a plugin design. Try again or pick another model.')
}

/** Save a design as a plugin (new, or over an existing one — tracks using it rebuild via `_rev`). */
export async function savePlugin(design: PluginDesign, opts: { id?: string; prompt?: string } = {}): Promise<DawPlugin> {
  const now = Date.now()
  const prev = opts.id ? db.get('dawPlugins', opts.id) : undefined
  const plugin: DawPlugin = {
    id: opts.id ?? nanoid(10),
    name: design.name,
    description: design.description,
    prompt: opts.prompt ?? prev?.prompt,
    graph: design.graph,
    params: design.params,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now
  }
  await db.put('dawPlugins', plugin)
  drafts.delete(plugin.id)
  return plugin
}
