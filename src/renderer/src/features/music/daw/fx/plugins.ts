// Plugins made with "Create new plugin": the text model designs a small graph of Web Audio primitives with
// macro knobs (DawPluginGraph + DawPluginParam[] in @shared/music). Whatever it returns is validated and
// bounded before anything is built: only the allowed node types and settings, every number clamped, edges
// checked, cycles only through a delay (with the loop's gains kept under 1), oscillators only as modulators,
// and a soft ceiling on the output.
import { nanoid } from 'nanoid'
import type { DawEffect, DawPlugin, DawPluginGraph, DawPluginParam } from '@shared/music'
import { parseJsonLoose, streamLlm } from '@/lib/api'
import type { LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import type { FxDef, FxParamSpec } from '../contract'
import { clamp, dbToGain, fn, instantiate, Kit, makeIR, num, safetyCurve, SHAPES, shapeAt, SPACES, str, type Built, type Ctl, type FxInstanceX, type FxParams } from './dsp'

type NodeType = DawPluginGraph['nodes'][number]['type']
type PluginNode = DawPluginGraph['nodes'][number]
type Edge = DawPluginGraph['edges'][number]

type SettingSpec =
  | { kind: 'number'; min: number; max: number; default: number; /** AudioParam of the same name (modulation / automation target). */ param?: boolean; help: string }
  | { kind: 'enum'; values: string[]; default: string; help: string }

const BIQUAD_TYPES = ['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass']
const CURVES = [...SHAPES.map((s) => s.value as string), 'tape', 'tube']

export const NODE_SPECS: Record<NodeType, Record<string, SettingSpec>> = {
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

const LIMITS = { nodes: 32, edges: 96, params: 8, targets: 8 }
const ID_RE = /^[A-Za-z][\w-]{0,31}$/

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
}

/** "split1:1" → { id: 'split1', port: 1 }. */
function endpoint(s: string): { id: string; port: number } {
  const m = /^(.+?):([01])$/.exec(s)
  return m ? { id: m[1], port: Number(m[2]) } : { id: s, port: 0 }
}

/**
 * Validate and bound whatever came back (the model's JSON, or a saved plugin being edited). Always returns
 * a design that builds; `errors` says whether it's worth keeping.
 */
export function checkDesign(raw: unknown): Checked {
  const errors: string[] = []
  const notes: string[] = []
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const g = (r.graph && typeof r.graph === 'object' ? r.graph : r) as Record<string, unknown>
  const name = String(r.name ?? 'My plugin').replace(/\s+/g, ' ').trim().slice(0, 40) || 'My plugin'
  const description = String(r.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 220)

  // Nodes.
  const nodes: PluginNode[] = []
  const rawNodes = Array.isArray(g.nodes) ? (g.nodes as Record<string, unknown>[]) : []
  if (!rawNodes.length) errors.push('There are no nodes.')
  for (const n of rawNodes.slice(0, LIMITS.nodes)) {
    const id = String(n?.id ?? '')
    const type = String(n?.type ?? '') as NodeType
    if (!ID_RE.test(id) || id === 'in' || id === 'out') {
      errors.push(`Node id "${id}" is not allowed (letters, digits, _ or -, not "in"/"out").`)
      continue
    }
    if (nodes.some((x) => x.id === id)) {
      errors.push(`Node id "${id}" is used twice.`)
      continue
    }
    const spec = NODE_SPECS[type]
    if (!spec) {
      errors.push(`Node "${id}" has unknown type "${type}". Allowed: ${Object.keys(NODE_SPECS).join(', ')}.`)
      continue
    }
    const given = (n.settings && typeof n.settings === 'object' ? n.settings : {}) as Record<string, unknown>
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
      const s = NODE_SPECS[dst.type][param]
      if (!s || s.kind !== 'number' || !s.param) {
        errors.push(`"${param}" isn't a modulatable param of ${dst.type} "${dst.id}".`)
        continue
      }
    } else {
      if (dst !== 'out' && dst.type === 'oscillator') {
        errors.push(`Oscillator "${dst.id}" takes no audio input (connect to its "frequency" param instead).`)
        continue
      }
      if (t.port === 1 && (dst === 'out' || dst.type !== 'merge')) {
        errors.push(`"${to}": only a merge has input :1.`)
        continue
      }
    }
    const key = `${from}>${to}>${param ?? ''}`
    if (edges.some((x) => `${x.from}>${x.to}>${x.param ?? ''}` === key)) continue
    edges.push(param ? { from, to, param } : { from, to })
  }

  // Oscillators only modulate: following audio edges from one must never reach "out".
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
      stack.push(...audioNext(id))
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

  // Macro knobs.
  const params: DawPluginParam[] = []
  const rawParams = Array.isArray(r.params) ? (r.params as Record<string, unknown>[]) : []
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
      const s = node ? NODE_SPECS[node.type][setting] : undefined
      if (!node || !s || s.kind !== 'number') {
        errors.push(`Param "${key}" targets ${String(t?.node)}.${setting}, which isn't a numeric setting.`)
        continue
      }
      let tmin = clamp(Number.isFinite(Number(t.min)) ? Number(t.min) : s.min, s.min, s.max)
      let tmax = clamp(Number.isFinite(Number(t.max)) ? Number(t.max) : s.max, s.min, s.max)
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

// ─── Building ────────────────────────────────────────────────────────────────

/** Macro value → one target's setting. */
function mapTarget(p: DawPluginParam, t: DawPluginParam['targets'][number], v: number): number {
  const x = p.max === p.min ? 0 : clamp((v - p.min) / (p.max - p.min), 0, 1)
  return t.curve === 'log' ? t.min * Math.pow(t.max / t.min, x) : t.min + (t.max - t.min) * x
}

/** A knob is automatable when every target is an AudioParam on a straight line. */
function linearParam(plugin: PluginDesign, p: DawPluginParam): boolean {
  return p.targets.every((t) => {
    const n = plugin.graph.nodes.find((x) => x.id === t.node)
    const s = n ? NODE_SPECS[n.type][t.setting] : undefined
    return t.curve !== 'log' && s?.kind === 'number' && !!s.param
  })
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

function buildGraph(kit: Kit, plugin: PluginDesign, values: FxParams): Built {
  const { ctx } = kit
  const input = kit.stereo()
  const outSum = kit.gain(1)
  const ceiling = kit.gain(0.25)
  const safety = kit.shaper(safetyCurve())
  kit.chain(outSum, ceiling, safety)
  // Each node: where audio goes in, where it comes out, and its params by setting name.
  interface Live {
    type: NodeType
    in: AudioNode
    out: AudioNode
    params: Record<string, AudioParam>
    apply(setting: string, v: number, when: number | undefined, init: boolean): void
  }
  const live = new Map<string, Live>()
  const glideTo = (p: AudioParam, v: number, when: number | undefined, init: boolean): void => kit.direct(p).set(v, when, init)
  const irTimers: ReturnType<typeof setTimeout>[] = []
  kit.cleanups.push(() => irTimers.forEach(clearTimeout))
  for (const n of plugin.graph.nodes) {
    const s = n.settings
    const numOf = (k: string): number => num(s[k], (NODE_SPECS[n.type][k] as { default: number }).default)
    switch (n.type) {
      case 'gain': {
        const g = kit.gain(numOf('gain'))
        live.set(n.id, { type: n.type, in: g, out: g, params: { gain: g.gain }, apply: (_k, v, w, i) => glideTo(g.gain, v, w, i) })
        break
      }
      case 'biquad': {
        const b = kit.biquad(str(s.type, 'lowpass') as BiquadFilterType, numOf('frequency'), numOf('Q'), numOf('gain'))
        b.detune.value = numOf('detune')
        const params = { frequency: b.frequency, Q: b.Q, gain: b.gain, detune: b.detune }
        live.set(n.id, { type: n.type, in: b, out: b, params, apply: (k, v, w, i) => params[k as keyof typeof params] && glideTo(params[k as keyof typeof params], v, w, i) })
        break
      }
      case 'delay': {
        const d = kit.delay(4.05, numOf('delayTime'))
        live.set(n.id, { type: n.type, in: d, out: d, params: { delayTime: d.delayTime }, apply: (_k, v, w, i) => glideTo(d.delayTime, v, w, i) })
        break
      }
      case 'compressor': {
        const c = kit.comp()
        const params = { threshold: c.threshold, ratio: c.ratio, knee: c.knee, attack: c.attack, release: c.release }
        for (const [k, p] of Object.entries(params)) p.value = numOf(k)
        live.set(n.id, { type: n.type, in: c, out: c, params, apply: (k, v, w, i) => params[k as keyof typeof params] && glideTo(params[k as keyof typeof params], v, w, i) })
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
        live.set(n.id, { type: n.type, in: sh, out: sh, params: {}, apply: (k, v) => k === 'amount' && draw(v) })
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
        live.set(n.id, { type: n.type, in: p, out: p, params: { pan: p.pan }, apply: (_k, v, w, i) => glideTo(p.pan, v, w, i) })
        break
      }
      case 'oscillator': {
        const o = kit.osc(str(s.type, 'sine') as OscillatorType, numOf('frequency'))
        o.detune.value = numOf('detune')
        const params = { frequency: o.frequency, detune: o.detune }
        live.set(n.id, { type: n.type, in: o, out: o, params, apply: (k, v, w, i) => params[k as keyof typeof params] && glideTo(params[k as keyof typeof params], v, w, i) })
        break
      }
      case 'split': {
        const st = kit.stereo()
        const sp = kit.split(2)
        st.connect(sp)
        live.set(n.id, { type: n.type, in: st, out: sp, params: {}, apply: () => {} })
        break
      }
      case 'merge': {
        const m = kit.merge(2)
        live.set(n.id, { type: n.type, in: m, out: m, params: {}, apply: () => {} })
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
        const dst = t.id === 'out' ? outSum : live.get(t.id)?.in
        if (dst) src.connect(dst, f.port, t.id !== 'out' && live.get(t.id)?.type === 'merge' ? t.port : 0)
      }
    } catch (err) {
      console.warn('[daw] plugin edge', e, err)
    }
  }
  // Macro knobs.
  const ctls: Record<string, Ctl> = {}
  for (const p of plugin.params) {
    if (linearParam(plugin, p)) {
      // Automatable: one source in the knob's units drives every target along its line.
      const targets = p.targets.map((t) => {
        const slope = p.max === p.min ? 0 : (t.max - t.min) / (p.max - p.min)
        return { param: live.get(t.node)!.params[t.setting], scale: slope, base: t.min - slope * p.min }
      })
      ctls[p.key] = kit.bridge(num(values[p.key], p.default), targets)
    } else {
      ctls[p.key] = fn((v, when, init) => {
        const x = clamp(num(v, p.default), Math.min(p.min, p.max), Math.max(p.min, p.max))
        for (const t of p.targets) live.get(t.node)?.apply(t.setting, mapTarget(p, t, x), when, init)
      })
    }
  }
  return { input, output: safety, ctls }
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

// ─── Design with the text model ──────────────────────────────────────────────

function nodeGuide(): string {
  return Object.entries(NODE_SPECS)
    .map(([type, settings]) => {
      const list = Object.entries(settings).map(([k, s]) => (s.kind === 'enum' ? `${k} (${s.help})` : `${k}${s.help ? ` (${s.help})` : ''} ${s.min}…${s.max}`))
      return `- ${type}: ${list.length ? list.join(', ') : 'no settings'}`
    })
    .join('\n')
}

const EXAMPLE_1 = {
  name: 'Telephone',
  description: 'Narrow, gritty phone-line voice.',
  nodes: [
    { id: 'hp', type: 'biquad', settings: { type: 'highpass', frequency: 350, Q: 3 } },
    { id: 'lp', type: 'biquad', settings: { type: 'lowpass', frequency: 3200, Q: 2 } },
    { id: 'grit', type: 'waveshaper', settings: { curve: 'hard', amount: 25, oversample: '2x' } },
    { id: 'level', type: 'gain', settings: { gain: 0.8 } }
  ],
  edges: [
    { from: 'in', to: 'hp' },
    { from: 'hp', to: 'lp' },
    { from: 'lp', to: 'grit' },
    { from: 'grit', to: 'level' },
    { from: 'level', to: 'out' }
  ],
  params: [
    { key: 'tone', label: 'Tone', min: 0, max: 100, default: 40, unit: '%', targets: [{ node: 'lp', setting: 'frequency', min: 1500, max: 6000, curve: 'log' }] },
    { key: 'grit', label: 'Grit', min: 0, max: 100, default: 25, unit: '%', targets: [{ node: 'grit', setting: 'amount', min: 0, max: 80 }] }
  ]
}

const EXAMPLE_2 = {
  name: 'Dub Echo',
  description: 'Dark repeating echo with a slow wobble.',
  nodes: [
    { id: 'dry', type: 'gain', settings: { gain: 1 } },
    { id: 'echo', type: 'delay', settings: { delayTime: 0.375 } },
    { id: 'dark', type: 'biquad', settings: { type: 'lowpass', frequency: 2200, Q: -3 } },
    { id: 'fb', type: 'gain', settings: { gain: 0.6 } },
    { id: 'wet', type: 'gain', settings: { gain: 0.5 } },
    { id: 'lfo', type: 'oscillator', settings: { type: 'sine', frequency: 0.3 } },
    { id: 'depth', type: 'gain', settings: { gain: 0.002 } }
  ],
  edges: [
    { from: 'in', to: 'dry' },
    { from: 'dry', to: 'out' },
    { from: 'in', to: 'echo' },
    { from: 'echo', to: 'dark' },
    { from: 'dark', to: 'fb' },
    { from: 'fb', to: 'echo' },
    { from: 'dark', to: 'wet' },
    { from: 'wet', to: 'out' },
    { from: 'lfo', to: 'depth' },
    { from: 'depth', to: 'echo', param: 'delayTime' }
  ],
  params: [
    { key: 'time', label: 'Time', min: 50, max: 1000, default: 375, unit: 'ms', targets: [{ node: 'echo', setting: 'delayTime', min: 0.05, max: 1 }] },
    { key: 'repeats', label: 'Repeats', min: 0, max: 100, default: 60, unit: '%', targets: [{ node: 'fb', setting: 'gain', min: 0, max: 0.9 }] },
    { key: 'mix', label: 'Mix', min: 0, max: 100, default: 50, unit: '%', targets: [{ node: 'wet', setting: 'gain', min: 0, max: 1 }] }
  ]
}

export function designSystemPrompt(): string {
  return `You design audio effect plugins for a music studio. A plugin is a small graph of Web Audio nodes between "in" and "out", plus 1–6 macro knobs. Answer with ONE JSON object only — no prose, no code fences.

Schema:
{"name": string (≤ 3 words), "description": string (one sentence), "nodes": [{"id": string, "type": string, "settings": {…}}], "edges": [{"from": string, "to": string, "param"?: string}], "params": [{"key": string, "label": string (≤ 12 chars), "min": number, "max": number, "default": number, "unit"?: string, "targets": [{"node": string, "setting": string, "min": number, "max": number, "curve"?: "linear"|"log"}]}]}

Node types and their settings:
${nodeGuide()}

Rules:
- Audio flows from "in" to "out". Several edges into one node are summed; one node can feed many.
- "split" turns stereo into "<id>:0" (left) and "<id>:1" (right); "merge" takes "<id>:0" and "<id>:1" back to stereo.
- An edge with "param" modulates that setting of the target (e.g. oscillator → gain (depth) → biquad "detune"). Oscillators are only modulators: never route one to "out".
- A feedback loop must pass through a delay and a gain below 1.
- To blend the effect with the original, send "in" through a dry gain to "out" as well as through the effect.
- Keep it small (under 20 nodes). Knobs map their own range onto each target's [min, max]; use "log" for frequencies.

Example:
${JSON.stringify(EXAMPLE_1)}

Example:
${JSON.stringify(EXAMPLE_2)}`
}

export interface DesignProgress {
  /** 'thinking' while the model writes, 'fixing' when it gets its errors back. */
  phase: 'writing' | 'fixing'
  attempt: number
  chars: number
}

/**
 * Ask the text model for a plugin, check it, and give it its errors back (up to two more tries). `base`
 * refines an existing design ("make it darker").
 */
export async function designPlugin(opts: { prompt: string; llm: LlmChoice; base?: PluginDesign; onProgress?: (p: DesignProgress) => void; signal?: AbortSignal }): Promise<Checked> {
  const messages: { role: 'user' | 'assistant'; content: string }[] = [
    {
      role: 'user',
      content: opts.base
        ? `Here is the current plugin:\n${JSON.stringify({ name: opts.base.name, description: opts.base.description, ...opts.base.graph, params: opts.base.params })}\n\nChange it: ${opts.prompt}\nAnswer with the whole updated JSON.`
        : `Design this effect: ${opts.prompt}`
    }
  ]
  let last: Checked | null = null
  // JSON mode where the server takes it (LM Studio rejects response_format json_object; the prompt asks for JSON anyway).
  const kind = (db.get('connectors', opts.llm.connectorId) as { kind?: string } | undefined)?.kind
  const jsonMode = kind !== 'lmstudio' && kind !== 'device'
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (opts.signal?.aborted) throw new Error('Canceled')
    opts.onProgress?.({ phase: attempt === 1 ? 'writing' : 'fixing', attempt, chars: 0 })
    const h = streamLlm(
      { connectorId: opts.llm.connectorId, model: opts.llm.model, system: designSystemPrompt(), messages, maxTokens: 2500, temperature: 0.4, json: jsonMode },
      (full) => opts.onProgress?.({ phase: attempt === 1 ? 'writing' : 'fixing', attempt, chars: full.length })
    )
    const abort = (): void => h.abort()
    opts.signal?.addEventListener('abort', abort)
    let text: string
    try {
      text = (await h.done).text
    } finally {
      opts.signal?.removeEventListener('abort', abort)
    }
    const json = parseJsonLoose(text)
    if (!json) {
      messages.push({ role: 'assistant', content: text.slice(0, 4000) }, { role: 'user', content: 'That was not a JSON object. Answer with only the JSON object.' })
      continue
    }
    last = checkDesign(json)
    if (!last.errors.length) return last
    messages.push({ role: 'assistant', content: JSON.stringify(json).slice(0, 6000) }, { role: 'user', content: `Fix these problems and answer with the whole corrected JSON:\n- ${last.errors.slice(0, 10).join('\n- ')}` })
  }
  if (last) return last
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
