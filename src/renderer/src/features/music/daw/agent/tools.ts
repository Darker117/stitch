// The Studio Agent's tools: they operate the open project through the DAW store's actions (so undo covers
// everything the agent does) and generate audio with the music recipes, dropping results on the timeline.
import type { DawClip, DawEffect, DawProject, DawTrack, MidiNote } from '@shared/music'
import type { LlmTool } from '@shared/ipc'
import { automationOf } from '@shared/flows'
import type { GenJob, ID } from '@shared/types'
import { withFlow } from '@/lib/flows'
import type { LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import { useGen, waitForJob } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import type { FxTarget } from '../contract'
import { useDaw } from '../store'
import { fxRegistry, instruments } from '../fx/registry'
import { designPlugin, savePlugin, type PluginStart } from '../fx/plugins'
import { GM_DRUMS } from '../fx/instruments'

// ─── Time ────────────────────────────────────────────────────────────────────

function project(): DawProject {
  const p = useDaw.getState().project
  if (!p) throw new Error('No project is open.')
  return p
}
const barBeats = (p: DawProject): number => (p.timeSignature[0] * 4) / p.timeSignature[1]
const quarter = (p: DawProject): number => 60 / (p.bpm || 120)
export const barSec = (p: DawProject): number => barBeats(p) * quarter(p)
export const barToSec = (p: DawProject, bar: number): number => Math.max(0, (bar - 1) * barSec(p))
export const secToBar = (p: DawProject, s: number): number => Math.round((s / barSec(p) + 1) * 100) / 100
const round = (n: number, d = 2): number => Math.round(n * 10 ** d) / 10 ** d
const dbOf = (g: number): number => (g <= 0.0001 ? -60 : round(20 * Math.log10(g), 1))

// ─── References ──────────────────────────────────────────────────────────────

/** A track by id, name, 1-based number, "selected" or "master"/"main". */
export function findTrack(ref: unknown): { id: FxTarget; track?: DawTrack } | undefined {
  const p = project()
  const s = String(ref ?? 'selected').trim()
  const low = s.toLowerCase().replace(/^["']|["']$/g, '')
  if (low === 'master' || low === 'main' || low === 'main bus') return { id: 'master' }
  if (low === 'selected' || low === 'this track' || low === 'this' || low === '') {
    const sel = useDaw.getState().selection.trackId
    if (sel === 'master') return { id: 'master' }
    const t = p.tracks.find((x) => x.id === sel)
    return t ? { id: t.id, track: t } : undefined
  }
  const byId = p.tracks.find((t) => t.id === s)
  if (byId) return { id: byId.id, track: byId }
  const n = Number(low.replace(/^track\s*/, ''))
  if (Number.isInteger(n) && n >= 1 && n <= p.tracks.length) return { id: p.tracks[n - 1].id, track: p.tracks[n - 1] }
  const byName = p.tracks.find((t) => t.name.toLowerCase() === low) ?? p.tracks.find((t) => t.name.toLowerCase().includes(low) || low.includes(t.name.toLowerCase()))
  return byName ? { id: byName.id, track: byName } : undefined
}

function needTrack(ref: unknown): { id: FxTarget; track?: DawTrack } {
  const t = findTrack(ref)
  if (!t) throw new Error(`No track "${String(ref)}". Tracks: ${project().tracks.map((x, i) => `${i + 1}. ${x.name}`).join(', ') || 'none'}.`)
  return t
}

export function findClip(ref: unknown): { clip: DawClip; track: DawTrack } | undefined {
  const p = project()
  const s = String(ref ?? 'selected').trim()
  const low = s.toLowerCase()
  const all = p.tracks.flatMap((t) => t.clips.map((clip) => ({ clip, track: t })))
  if (low === 'selected' || low === 'this clip' || low === '') {
    const id = useDaw.getState().selection.clipIds[0]
    return all.find((x) => x.clip.id === id)
  }
  return all.find((x) => x.clip.id === s) ?? all.find((x) => (x.clip.name ?? '').toLowerCase() === low) ?? all.find((x) => (x.clip.name ?? '').toLowerCase().includes(low))
}

function effectsOf(target: FxTarget): DawEffect[] {
  const p = project()
  return (target === 'master' ? p.master.effects : p.tracks.find((t) => t.id === target)?.effects) ?? []
}

function findEffect(target: FxTarget, ref: unknown): DawEffect | undefined {
  const s = String(ref ?? '').trim()
  const low = s.toLowerCase()
  const list = effectsOf(target)
  return list.find((e) => e.id === s) ?? list.find((e) => e.type === low) ?? list.find((e) => (e.name ?? fxRegistry.get(e.type)?.name ?? '').toLowerCase() === low) ?? list.find((e) => (fxRegistry.get(e.type)?.name ?? '').toLowerCase().includes(low))
}

/** Effect type from what the model wrote ("reverb", "Convolution", "plugin:abc", a plugin's name). */
function effectType(ref: unknown): string | undefined {
  const low = String(ref ?? '').trim().toLowerCase()
  const defs = fxRegistry.list()
  return (
    defs.find((d) => d.id.toLowerCase() === low)?.id ??
    defs.find((d) => d.name.toLowerCase() === low)?.id ??
    defs.find((d) => d.name.toLowerCase().includes(low) || low.includes(d.name.toLowerCase()))?.id ??
    (/(^|\s)(verb|room|hall)/.test(low) ? 'reverb' : /echo/.test(low) ? 'delay' : /(fuzz|overdrive|drive)/.test(low) ? 'distortion' : /(squash|glue|comp)/.test(low) ? 'compressor' : /(lo-?fi|crush)/.test(low) ? 'bitcrusher' : /(wide|stereo)/.test(low) ? 'width' : /(tape|warm)/.test(low) ? 'saturation' : undefined)
  )
}

/** Params the model sent, checked against the effect's specs (unknown keys reported, values kept in range). */
function effectParams(type: string, raw: unknown): { params: DawEffect['params']; ignored: string[] } {
  const def = fxRegistry.get(type)
  const params: DawEffect['params'] = {}
  const ignored: string[] = []
  if (!def || !raw || typeof raw !== 'object') return { params, ignored }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const spec = def.params.find((p) => p.key === k) ?? def.params.find((p) => p.label.toLowerCase() === k.toLowerCase())
    if (!spec) {
      ignored.push(k)
      continue
    }
    if (spec.type === 'number') {
      const n = Number(v)
      if (Number.isFinite(n)) params[spec.key] = Math.min(spec.max ?? Infinity, Math.max(spec.min ?? -Infinity, n))
      else ignored.push(k)
    } else if (spec.type === 'bool') params[spec.key] = v === true || v === 'true' || v === 1 || v === 'on'
    else {
      const opt = spec.options?.find((o) => o.value === String(v) || o.label.toLowerCase() === String(v).toLowerCase())
      if (opt) params[spec.key] = opt.value
      else ignored.push(k)
    }
  }
  return { params, ignored }
}

// ─── Summaries ───────────────────────────────────────────────────────────────

function effectLine(e: DawEffect): string {
  const name = e.name ?? fxRegistry.get(e.type)?.name ?? e.type
  return `${name} (${e.id}${e.on ? '' : ', off'})`
}

export function trackLine(p: DawProject, t: DawTrack, i: number): string {
  const sel = useDaw.getState().selection.trackId === t.id
  const bits = [
    `id ${t.id}`,
    t.kind === 'midi' ? `MIDI · ${instruments.get(t.instrument?.type ?? '')?.name ?? 'instrument'}` : 'audio',
    `${dbOf(t.volume) >= 0 ? '+' : ''}${dbOf(t.volume)} dB`,
    t.pan ? `pan ${Math.round(t.pan * 100)}` : '',
    t.mute ? 'muted' : '',
    t.solo ? 'solo' : '',
    `${t.clips.length} clip${t.clips.length === 1 ? '' : 's'}`,
    t.effects.length ? `effects: ${t.effects.map(effectLine).join(', ')}` : ''
  ].filter(Boolean)
  return `${i + 1}. "${t.name}" (${bits.join(', ')})${sel ? ' ← selected' : ''}`
}

export function projectSummary(): string {
  const p = project()
  const end = p.tracks.reduce((m, t) => Math.max(m, ...t.clips.map((c) => c.start + c.duration)), 0)
  const s = useDaw.getState()
  const lines = [
    `"${p.name}" · ${p.bpm} BPM · ${p.timeSignature.join('/')}${p.key ? ` · ${p.key}` : ''} · ${Math.ceil(end / barSec(p)) || 0} bars long · playhead at bar ${secToBar(p, s.transport.time)}${p.loop?.on ? ` · looping bars ${secToBar(p, p.loop.start)}–${secToBar(p, p.loop.end)}` : ''}`,
    'Tracks:',
    ...(p.tracks.length ? p.tracks.map((t, i) => trackLine(p, t, i)) : ['(none yet)']),
    `Main bus: ${p.master.effects.length ? p.master.effects.map(effectLine).join(', ') : 'no effects'}${s.selection.trackId === 'master' ? ' ← selected' : ''}`
  ]
  return lines.join('\n')
}

/** Step strings ("x.x.X...") → notes: one character per 16th, repeated to fill the bars. */
function stepNotes(raw: unknown, bars: number, perBar: number): MidiNote[] {
  if (!Array.isArray(raw)) return []
  const total = bars * perBar
  const out: MidiNote[] = []
  for (const row of raw as Record<string, unknown>[]) {
    const pitch = Math.round(Number(row?.pitch))
    const steps = String(row?.steps ?? row?.pattern ?? '').replace(/[\s|]/g, '')
    if (!Number.isFinite(pitch) || pitch < 0 || pitch > 127 || !steps) continue
    const len = steps.length * 0.25
    for (let base = 0; base < total - 1e-6; base += len) {
      for (let i = 0; i < steps.length; i++) {
        const c = steps[i]
        const at = base + i * 0.25
        if (at >= total - 1e-6) break
        if (c === 'x' || c === 'X' || c === 'o' || c === '1') out.push({ pitch, startBeats: at, lengthBeats: 0.25, velocity: c === 'X' ? 1 : 0.8 })
      }
    }
  }
  return out.slice(0, 2000)
}

// ─── Tool definitions ────────────────────────────────────────────────────────

const TRACK = { type: 'string', description: 'Track name, number (1 = first), id, "selected" or "master".' }

export const AGENT_TOOLS: LlmTool[] = [
  {
    name: 'get_project',
    description: 'The project in detail: every track with its clips (id, name, start bar, length in bars) and effects with their settings.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'list_effect_types',
    description: 'Available effects. With `type`: that effect\'s params (key, range, unit, options) to use in add_effect / update_effect.',
    parameters: { type: 'object', properties: { type: { type: 'string' } } }
  },
  {
    name: 'add_track',
    description: 'Add a track. MIDI tracks get an instrument (synth, piano, bass, drums, sampler).',
    parameters: { type: 'object', properties: { name: { type: 'string' }, kind: { type: 'string', enum: ['audio', 'midi'] }, instrument: { type: 'string', enum: ['synth', 'piano', 'bass', 'drums', 'sampler'] } }, required: ['name'] }
  },
  { name: 'remove_track', description: 'Delete a track and its clips.', parameters: { type: 'object', properties: { track: TRACK }, required: ['track'] } },
  {
    name: 'update_track',
    description: 'Rename a track or set its volume (dB, 0 = unchanged), pan (-100 left … 100 right), mute or solo.',
    parameters: { type: 'object', properties: { track: TRACK, name: { type: 'string' }, volume_db: { type: 'number' }, pan: { type: 'number' }, mute: { type: 'boolean' }, solo: { type: 'boolean' } }, required: ['track'] }
  },
  {
    name: 'add_effect',
    description: 'Put an effect on a track (or the master). `params` uses the keys from list_effect_types; leave it out for good defaults.',
    parameters: { type: 'object', properties: { track: TRACK, type: { type: 'string', description: 'Effect id, e.g. reverb, delay, compressor, eq, distortion.' }, params: { type: 'object' }, position: { type: 'integer', description: '0 = first in the chain; default last.' } }, required: ['track', 'type'] }
  },
  {
    name: 'update_effect',
    description: 'Change an effect\'s params or turn it on/off.',
    parameters: { type: 'object', properties: { track: TRACK, effect: { type: 'string', description: 'Effect id, type or name.' }, params: { type: 'object' }, on: { type: 'boolean' } }, required: ['track', 'effect'] }
  },
  { name: 'remove_effect', description: 'Remove an effect from a track.', parameters: { type: 'object', properties: { track: TRACK, effect: { type: 'string' } }, required: ['track', 'effect'] } },
  {
    name: 'set_tempo',
    description: 'Set the project tempo and/or time signature.',
    parameters: { type: 'object', properties: { bpm: { type: 'number' }, time_signature: { type: 'string', description: 'e.g. "4/4", "3/4", "6/8".' } } }
  },
  {
    name: 'set_loop',
    description: 'Loop a range of bars (bar 1 = the start; end is exclusive). on=false stops looping.',
    parameters: { type: 'object', properties: { start_bar: { type: 'number' }, end_bar: { type: 'number' }, on: { type: 'boolean' } } }
  },
  {
    name: 'move_clip',
    description: 'Move a clip to another bar and/or track.',
    parameters: { type: 'object', properties: { clip: { type: 'string', description: 'Clip id, name or "selected".' }, start_bar: { type: 'number' }, track: TRACK }, required: ['clip'] }
  },
  { name: 'split_clip', description: 'Split a clip in two at a bar.', parameters: { type: 'object', properties: { clip: { type: 'string' }, at_bar: { type: 'number' } }, required: ['clip', 'at_bar'] } },
  { name: 'delete_clips', description: 'Delete clips.', parameters: { type: 'object', properties: { clips: { type: 'array', items: { type: 'string' } } }, required: ['clips'] } },
  {
    name: 'add_midi_clip',
    description:
      'Write a new MIDI clip on a MIDI track: `steps` for drum patterns (easiest), or `notes` for melodies and chords. Drums use General MIDI: 36 kick, 38 snare, 39 clap, 42 closed hat, 46 open hat, 49 crash. Beats are quarter notes from the clip start.',
    parameters: {
      type: 'object',
      properties: {
        track: TRACK,
        start_bar: { type: 'number' },
        bars: { type: 'number' },
        name: { type: 'string' },
        steps: {
          type: 'array',
          description: 'Step patterns, one per drum: {"pitch": 42, "steps": "x.x.x.x.x.x.x.x."} — one character per 16th note (x hit, X accent, . rest); it repeats to fill `bars`.',
          items: { type: 'object', properties: { pitch: { type: 'integer' }, steps: { type: 'string' } }, required: ['pitch', 'steps'] }
        },
        notes: { type: 'array', items: { type: 'object', properties: { pitch: { type: 'integer' }, start_beat: { type: 'number' }, length_beats: { type: 'number' }, velocity: { type: 'number', description: '0–1' } }, required: ['pitch', 'start_beat', 'length_beats'] } }
      },
      required: ['track']
    }
  },
  {
    name: 'generate_audio',
    description:
      'Generate new audio with the local music models and drop it on the timeline: a loop (drums, bass line, chords…), a one-shot, a sound effect, or a song / instrumental part. It fits the project tempo. Takes a while.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What it should sound like: instruments, genre, mood, texture.' },
        kind: { type: 'string', enum: ['loop', 'one-shot', 'sound', 'song'] },
        bars: { type: 'number', description: 'Length in bars (loops and songs).' },
        seconds: { type: 'number' },
        lyrics: { type: 'string', description: 'Songs only; leave out for instrumental.' },
        track: { type: 'string', description: 'Existing track to put it on (default: a new track).' },
        new_track_name: { type: 'string' },
        at_bar: { type: 'number', description: 'Where it starts (default: the playhead).' }
      },
      required: ['prompt', 'kind']
    }
  },
  {
    name: 'create_plugin',
    description:
      'Build a new effect plugin for what the user wants (it can write its own DSP code, so anything goes: custom distortion, glitches, ducking, rhythmic effects…), test it, save it and put it on a track. To change an existing effect or plugin ("this reverb but it ducks under the vocal"), pass start_from.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'What it should do and sound like.' },
        track: TRACK,
        start_from: { type: 'string', description: 'Optional: a built-in effect id (reverb, delay, compressor…) or one of the user’s plugins by name to start from and modify.' }
      },
      required: ['description']
    }
  },
  {
    name: 'transport',
    description: 'Play, stop, or move the playhead to a bar.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['play', 'stop', 'seek'] }, bar: { type: 'number' } }, required: ['action'] }
  },
  { name: 'undo', description: 'Undo the last change.', parameters: { type: 'object', properties: {} } }
]

export const TOOL_NAMES = new Set(AGENT_TOOLS.map((t) => t.name))

// ─── Execution ───────────────────────────────────────────────────────────────

export interface ToolContext {
  projectId: ID
  llm?: LlmChoice
  /** Live progress lines ("Rendering in ComfyUI · 4/8"). */
  onStatus?: (text: string) => void
  onJobs?: (ids: ID[]) => void
  signal?: AbortSignal
}

export interface ToolOutcome {
  /** JSON for the model. */
  result: string
  /** One line for the user ("Added Reverb to Vocals"). */
  summary: string
  ok: boolean
}

const ok = (summary: string, data: Record<string, unknown> = {}): ToolOutcome => ({ ok: true, summary, result: JSON.stringify({ ok: true, ...data }) })
const fail = (error: string): ToolOutcome => ({ ok: false, summary: error, result: JSON.stringify({ ok: false, error }) })

const trackName = (t: { id: FxTarget; track?: DawTrack }): string => (t.id === 'master' ? 'Main' : (t.track?.name ?? 'the track'))

function clipInfo(p: DawProject, c: DawClip): Record<string, unknown> {
  return { id: c.id, name: c.name, start_bar: secToBar(p, c.start), length_bars: round(c.duration / barSec(p)), kind: c.notes ? 'midi' : 'audio', notes: c.notes?.length, muted: c.muted || undefined }
}

export async function runTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const s = useDaw.getState()
  const p = project()
  switch (name) {
    case 'get_project':
      return ok('Read the project', {
        name: p.name,
        bpm: p.bpm,
        time_signature: p.timeSignature.join('/'),
        playhead_bar: secToBar(p, s.transport.time),
        selected: { track: s.selection.trackId, clips: s.selection.clipIds },
        tracks: p.tracks.map((t, i) => ({
          number: i + 1,
          id: t.id,
          name: t.name,
          kind: t.kind,
          instrument: t.instrument?.type,
          volume_db: dbOf(t.volume),
          pan: Math.round(t.pan * 100),
          mute: t.mute || undefined,
          solo: t.solo || undefined,
          clips: t.clips.map((c) => clipInfo(p, c)),
          effects: t.effects.map((e) => ({ id: e.id, type: e.type, name: e.name ?? fxRegistry.get(e.type)?.name, on: e.on, params: e.params }))
        })),
        master: { volume_db: dbOf(p.master.volume), effects: p.master.effects.map((e) => ({ id: e.id, type: e.type, on: e.on, params: e.params })) }
      })
    case 'list_effect_types': {
      if (args.type) {
        const type = effectType(args.type)
        const def = type ? fxRegistry.get(type) : undefined
        if (!def) return fail(`No effect "${String(args.type)}".`)
        return ok(`Looked up ${def.name}`, {
          type: def.id,
          name: def.name,
          params: def.params.map((sp) => ({ key: sp.key, label: sp.label, type: sp.type, default: sp.default, min: sp.min, max: sp.max, unit: sp.unit, options: sp.options?.map((o) => o.value) }))
        })
      }
      return ok('Listed effects', { effects: fxRegistry.list().map((d) => ({ type: d.id, name: d.name, what: d.description })) })
    }
    case 'add_track': {
      const kind = args.kind === 'midi' || args.instrument ? 'midi' : 'audio'
      const drumsy = /drum|beat|hat|kick|snare|perc|groove|clap/i.test(String(args.name ?? ''))
      const inst = typeof args.instrument === 'string' && instruments.get(args.instrument) ? args.instrument : kind === 'midi' ? (drumsy ? 'drums' : 'synth') : undefined
      const id = s.addTrack({ kind, name: String(args.name ?? (kind === 'midi' ? 'MIDI' : 'Audio')).slice(0, 60), ...(inst ? { instrument: { type: inst, params: instruments.defaults(inst) } } : {}) })
      return ok(`Added the track “${String(args.name ?? 'New track')}”`, { id, kind, instrument: inst })
    }
    case 'remove_track': {
      const t = needTrack(args.track)
      if (t.id === 'master') return fail('The Main bus can’t be removed.')
      s.removeTrack(t.id)
      return ok(`Removed ${trackName(t)}`)
    }
    case 'update_track': {
      const t = needTrack(args.track)
      const vol = typeof args.volume_db === 'number' ? Math.pow(10, Math.max(-60, Math.min(6, args.volume_db)) / 20) : undefined
      s.update((d) => {
        if (t.id === 'master') {
          if (vol !== undefined) d.master.volume = vol
          return
        }
        const tr = d.tracks.find((x) => x.id === t.id)
        if (!tr) return
        if (typeof args.name === 'string' && args.name.trim()) tr.name = args.name.trim().slice(0, 60)
        if (vol !== undefined) tr.volume = vol
        if (typeof args.pan === 'number') tr.pan = Math.max(-1, Math.min(1, args.pan / 100))
        if (typeof args.mute === 'boolean') tr.mute = args.mute
        if (typeof args.solo === 'boolean') tr.solo = args.solo
      }, 'Studio Agent')
      const what = [args.name && `renamed to “${String(args.name)}”`, vol !== undefined && `volume ${Number(args.volume_db) > 0 ? '+' : ''}${args.volume_db} dB`, typeof args.pan === 'number' && `pan ${args.pan}`, typeof args.mute === 'boolean' && (args.mute ? 'muted' : 'unmuted'), typeof args.solo === 'boolean' && (args.solo ? 'soloed' : 'unsoloed')].filter(Boolean)
      return ok(`${trackName(t)}: ${what.join(', ') || 'no change'}`)
    }
    case 'add_effect': {
      const t = needTrack(args.track)
      const type = effectType(args.type)
      if (!type) return fail(`No effect "${String(args.type)}". Types: ${fxRegistry.list().map((d) => d.id).join(', ')}.`)
      const { params, ignored } = effectParams(type, args.params)
      const id = s.addEffect(t.id, type, params, typeof args.position === 'number' ? args.position : undefined)
      s.select({ trackId: t.id })
      if (s.panel !== 'plugins') s.setPanel('plugins')
      const def = fxRegistry.get(type)!
      return ok(`Added ${def.name} to ${trackName(t)}`, { effect_id: id, type, params: { ...fxRegistry.defaults(type), ...params }, ignored: ignored.length ? ignored : undefined })
    }
    case 'update_effect': {
      const t = needTrack(args.track)
      const e = findEffect(t.id, args.effect)
      if (!e) return fail(`${trackName(t)} has no effect "${String(args.effect)}". It has: ${effectsOf(t.id).map(effectLine).join(', ') || 'none'}.`)
      const { params, ignored } = effectParams(e.type, args.params)
      s.setEffect(t.id, e.id, { params, ...(typeof args.on === 'boolean' ? { on: args.on } : {}) })
      const name = e.name ?? fxRegistry.get(e.type)?.name ?? e.type
      return ok(`${name} on ${trackName(t)}: ${Object.entries(params).map(([k, v]) => `${k} ${v}`).join(', ') || (typeof args.on === 'boolean' ? (args.on ? 'on' : 'off') : 'no change')}`, { ignored: ignored.length ? ignored : undefined })
    }
    case 'remove_effect': {
      const t = needTrack(args.track)
      const e = findEffect(t.id, args.effect)
      if (!e) return fail(`${trackName(t)} has no effect "${String(args.effect)}".`)
      s.removeEffect(t.id, e.id)
      return ok(`Removed ${e.name ?? fxRegistry.get(e.type)?.name ?? e.type} from ${trackName(t)}`)
    }
    case 'set_tempo': {
      const bpm = typeof args.bpm === 'number' ? Math.max(20, Math.min(400, args.bpm)) : undefined
      const ts = typeof args.time_signature === 'string' ? /^(\d{1,2})\s*\/\s*(\d{1,2})$/.exec(args.time_signature) : null
      s.update((d) => {
        if (bpm) d.bpm = Math.round(bpm * 100) / 100
        if (ts) d.timeSignature = [Math.max(1, Math.min(16, Number(ts[1]))), [2, 4, 8, 16].includes(Number(ts[2])) ? Number(ts[2]) : 4]
      }, 'Studio Agent')
      return ok(`Tempo ${bpm ?? p.bpm} BPM${ts ? `, ${ts[1]}/${ts[2]}` : ''}`)
    }
    case 'set_loop': {
      const on = args.on !== false
      if (on && (typeof args.start_bar !== 'number' || typeof args.end_bar !== 'number')) {
        if (!p.loop) return fail('Give start_bar and end_bar.')
      }
      s.update((d) => {
        if (typeof args.start_bar === 'number' && typeof args.end_bar === 'number') {
          const a = barToSec(d, Math.min(args.start_bar, args.end_bar))
          const b = barToSec(d, Math.max(args.start_bar, args.end_bar))
          d.loop = { start: a, end: Math.max(a + 0.1, b), on }
        } else if (d.loop) d.loop = { ...d.loop, on }
      }, 'Studio Agent')
      return ok(on ? `Looping bars ${String(args.start_bar ?? '')}–${String(args.end_bar ?? '')}` : 'Loop off')
    }
    case 'move_clip': {
      const f = findClip(args.clip)
      if (!f) return fail(`No clip "${String(args.clip)}".`)
      const to = args.track !== undefined ? needTrack(args.track) : undefined
      if (to?.id === 'master') return fail('Clips go on tracks, not the Main bus.')
      if (to?.track && (to.track.kind === 'midi') !== !!f.clip.notes) return fail(`A ${f.clip.notes ? 'MIDI' : 'audio'} clip can’t go on a ${to.track.kind} track.`)
      const start = typeof args.start_bar === 'number' ? barToSec(p, args.start_bar) : f.clip.start
      s.update((d) => {
        const from = d.tracks.find((t) => t.id === f.track.id)
        const dest = d.tracks.find((t) => t.id === (to?.id ?? f.track.id))
        if (!from || !dest) return
        const i = from.clips.findIndex((c) => c.id === f.clip.id)
        if (i < 0) return
        const [c] = from.clips.splice(i, 1)
        dest.clips.push({ ...c, start })
      }, 'Studio Agent')
      return ok(`Moved “${f.clip.name ?? 'clip'}” to bar ${secToBar(p, start)}${to?.track ? ` on ${to.track.name}` : ''}`)
    }
    case 'split_clip': {
      const f = findClip(args.clip)
      if (!f) return fail(`No clip "${String(args.clip)}".`)
      const t = barToSec(p, Number(args.at_bar))
      const u = t - f.clip.start
      if (u <= 0.01 || u >= f.clip.duration - 0.01) return fail(`Bar ${String(args.at_bar)} isn’t inside that clip (bars ${secToBar(p, f.clip.start)}–${secToBar(p, f.clip.start + f.clip.duration)}).`)
      const w = f.clip.warp
      const r = f.clip.notes ? 1 : w?.on ? (w.rate ?? (w.sourceBpm ? p.bpm / w.sourceBpm : 1)) : 1
      const rightId = `${f.clip.id.slice(0, 6)}${Math.random().toString(36).slice(2, 6)}`
      s.update((d) => {
        const tr = d.tracks.find((x) => x.id === f.track.id)
        const i = tr?.clips.findIndex((c) => c.id === f.clip.id) ?? -1
        if (!tr || i < 0) return
        const c = tr.clips[i]
        const left: DawClip = { ...c, duration: u, fadeOut: 0 }
        const right: DawClip = { ...c, id: rightId, start: t, duration: c.duration - u, fadeIn: 0 }
        if (c.reverse && !c.notes) left.offset = c.offset + (c.duration - u) * r
        else right.offset = c.offset + u * r
        tr.clips.splice(i, 1, left, right)
      }, 'Studio Agent')
      return ok(`Split “${f.clip.name ?? 'clip'}” at bar ${String(args.at_bar)}`, { left: f.clip.id, right: rightId })
    }
    case 'delete_clips': {
      const refs = Array.isArray(args.clips) ? args.clips : [args.clips]
      const found = refs.map((r) => findClip(r)).filter((x): x is NonNullable<typeof x> => !!x)
      if (!found.length) return fail('None of those clips exist.')
      s.removeClips(found.map((f) => f.clip.id))
      return ok(`Deleted ${found.length} clip${found.length === 1 ? '' : 's'}`)
    }
    case 'add_midi_clip': {
      const t = needTrack(args.track)
      if (!t.track || t.track.kind !== 'midi') return fail(`${trackName(t)} isn’t a MIDI track. Add one with add_track kind "midi".`)
      const raw = Array.isArray(args.notes) ? (args.notes as Record<string, unknown>[]) : []
      const fromSteps = stepNotes(args.steps, typeof args.bars === 'number' && args.bars > 0 ? args.bars : 1, barBeats(p))
      const notes: MidiNote[] = [
        ...fromSteps,
        ...raw.map((n) => ({ pitch: Math.round(Number(n.pitch)), startBeats: Number(n.start_beat ?? n.startBeats ?? n.start), lengthBeats: Number(n.length_beats ?? n.lengthBeats ?? n.length ?? 0.5), velocity: Number(n.velocity ?? 0.8) }))
      ]
        .filter((n) => Number.isFinite(n.pitch) && n.pitch >= 0 && n.pitch <= 127 && Number.isFinite(n.startBeats) && n.startBeats >= 0 && Number.isFinite(n.lengthBeats) && n.lengthBeats > 0)
        .map((n) => ({ ...n, velocity: Math.max(0.05, Math.min(1, n.velocity > 1 ? n.velocity / 127 : n.velocity)) }))
        .slice(0, 2000)
      if (!notes.length) return fail('No valid notes: give `steps` like [{"pitch":42,"steps":"x.x.x.x.x.x.x.x."}] or notes with pitch 0–127, start_beat ≥ 0, length_beats > 0.')
      const lastBeat = notes.reduce((m, n) => Math.max(m, n.startBeats + n.lengthBeats), 0)
      const bars = typeof args.bars === 'number' && args.bars > 0 ? args.bars : Math.max(1, Math.ceil(lastBeat / barBeats(p) - 1e-6))
      const start = typeof args.start_bar === 'number' ? barToSec(p, args.start_bar) : s.transport.time
      const id = await s.addClip(t.id as ID, { notes, start, duration: bars * barSec(p), name: typeof args.name === 'string' ? args.name : undefined })
      const drums = t.track.instrument?.type === 'drums'
      const used = drums ? [...new Set(notes.map((n) => GM_DRUMS[n.pitch] ?? n.pitch))].slice(0, 6).join(', ') : `${notes.length} notes`
      return ok(`Wrote ${bars} bar${bars === 1 ? '' : 's'} of MIDI on ${trackName(t)} (${used})`, { clip_id: id, start_bar: secToBar(p, start), bars })
    }
    case 'generate_audio':
      return generateAudio(args, ctx)
    case 'create_plugin': {
      if (!ctx.llm) return fail('No text model to design with.')
      const t = args.track !== undefined ? needTrack(args.track) : findTrack('selected')
      let start: PluginStart | undefined
      if (typeof args.start_from === 'string' && args.start_from.trim()) {
        const type = effectType(args.start_from)
        if (!type) return fail(`Nothing called "${args.start_from}" to start from. Effects: ${fxRegistry.list().map((d) => (d.id.startsWith('plugin:') ? `“${d.name}”` : d.id)).join(', ')}.`)
        start = type.startsWith('plugin:') ? { kind: 'plugin', id: type.slice(7) } : { kind: 'effect', type }
      }
      ctx.onStatus?.('Designing the plugin…')
      const r = await designPlugin({
        prompt: String(args.description ?? ''),
        llm: ctx.llm,
        start,
        signal: ctx.signal,
        onProgress: (pr) => ctx.onStatus?.(pr.phase === 'writing' ? 'Designing the plugin…' : pr.phase === 'testing' ? 'Listening to it…' : `Fixing the design (${pr.attempt}/3)…`)
      })
      if (!r.design.graph.nodes.length || r.errors.some((e) => e.startsWith('No audio path'))) return fail(`The design didn’t work: ${r.errors.slice(0, 3).join(' ')}`)
      const plugin = await savePlugin(r.design, { prompt: String(args.description ?? '') })
      let where = ''
      // Only on the track it was made for, in the project it was asked in (the user may have opened another meanwhile).
      const live = useDaw.getState().project
      const still = t && live?.id === ctx.projectId && (t.id === 'master' || live.tracks.some((x) => x.id === t.id))
      if (t && still) {
        useDaw.getState().addEffect(t.id, `plugin:${plugin.id}`)
        where = ` and put it on ${trackName(t)}`
      } else if (t) where = ' (its project isn’t open any more — it’s in the plugin browser)'
      const test = r.test ? { ok: r.test.ok, peak_db: r.test.peakDb, problems: r.test.problems.length ? r.test.problems : undefined } : undefined
      return ok(`Made the plugin “${plugin.name}”${where}${r.test && !r.test.ok ? ' (it still has sound problems)' : ''}`, {
        plugin_id: plugin.id,
        type: `plugin:${plugin.id}`,
        knobs: plugin.params.map((k) => k.key),
        code_nodes: plugin.graph.nodes.filter((n) => n.type === 'dsp').length || undefined,
        test,
        left_out: r.errors.length ? r.errors.slice(0, 4) : undefined
      })
    }
    case 'transport': {
      if (args.action === 'play') s.play(typeof args.bar === 'number' ? barToSec(p, args.bar) : undefined)
      else if (args.action === 'stop') s.stop()
      else if (typeof args.bar === 'number') s.seek(barToSec(p, args.bar))
      return ok(args.action === 'play' ? 'Playing' : args.action === 'stop' ? 'Stopped' : `Playhead at bar ${String(args.bar)}`)
    }
    case 'undo':
      if (!s.canUndo) return fail('Nothing to undo.')
      s.undo()
      return ok('Undid the last change')
  }
  return fail(`Unknown tool ${name}.`)
}

// ─── Generation ──────────────────────────────────────────────────────────────

/** Wait for a render; stopping the agent cancels it. */
function waitAbortable(id: ID, signal?: AbortSignal): Promise<GenJob> {
  return new Promise<GenJob>((resolve, reject) => {
    const stop = (): void => {
      void useGen.getState().cancel(id).catch(() => {})
      reject(new Error('Stopped — the render was canceled.'))
    }
    if (signal?.aborted) return stop()
    signal?.addEventListener('abort', stop, { once: true })
    waitForJob(id).then(
      (j) => {
        signal?.removeEventListener('abort', stop)
        resolve(j)
      },
      (err) => {
        signal?.removeEventListener('abort', stop)
        reject(err)
      }
    )
  })
}

async function generateAudio(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const p = project()
  const kind = String(args.kind ?? 'loop')
  const song = kind === 'song'
  const recipeId = song ? 'ace-step-music' : 'stable-audio-sfx'
  const { recipes, submit } = useGen.getState()
  const recipe = recipes.find((r) => r.id === recipeId)
  if (!recipe) return fail(`No ${song ? 'song' : 'sound'} model is set up (${recipeId}). The user can add one in Models.`)
  if (!recipe.available) return fail(`${recipe.name} isn’t installed (missing: ${(recipe.missing ?? []).join(', ') || 'models'}). The user can add it in Models.`)
  if (!useGen.getState().comfy.some((c) => c.online)) return fail('ComfyUI isn’t running, so nothing can render right now. Start it in Settings → GPUs, then ask again.')
  const bars = typeof args.bars === 'number' && args.bars > 0 ? args.bars : undefined
  let seconds = typeof args.seconds === 'number' && args.seconds > 0 ? args.seconds : bars ? bars * barSec(p) : kind === 'one-shot' ? 2 : kind === 'sound' ? 6 : song ? 60 : 4 * barSec(p)
  seconds = Math.min(song ? 300 : 190, Math.max(1, seconds))
  const prompt = String(args.prompt ?? '').trim()
  if (!prompt) return fail('Say what it should sound like.')
  const shaped = kind === 'loop' ? `${prompt}, ${Math.round(p.bpm)} BPM${p.key ? `, ${p.key}` : ''}, seamless loop` : kind === 'one-shot' ? `${prompt}, one-shot` : prompt
  const params: Record<string, unknown> = song
    ? { prompt: shaped, lyrics: typeof args.lyrics === 'string' && args.lyrics.trim() ? args.lyrics : '[instrumental]', duration: Math.max(10, Math.round(seconds)), bpm: Math.round(p.bpm) }
    : { prompt: shaped, duration: Math.round(seconds * 10) / 10, bpm: Math.round(p.bpm), soundType: kind === 'loop' ? 'loop' : 'one-shot' }
  const origin = { type: 'daw' as const, id: ctx.projectId }
  const req = { recipeId, params, label: kind === 'song' ? 'Studio Agent · song' : `Studio Agent · ${kind}`, origin }
  let job: GenJob
  if (automationOf(useSettings.getState().settings).music) {
    // Automated model management is on for music: plan where the render runs next to the chat's model.
    ctx.onStatus?.('Planning where it runs…')
    job = await withFlow(
      { kind: 'daw-agent', label: 'Studio Agent', prompt, needs: { ...(ctx.llm ? { text: { purpose: 'creative' as const, llm: ctx.llm, keep: true, optional: true } } : {}), audio: { recipeId, count: 1 } } },
      async (run) => {
        const jobs = await run.step('audio', () => submit(run.pin(req)))
        if (!jobs.length) throw new Error('The render didn’t start.')
        ctx.onJobs?.(jobs.map((j) => j.id))
        ctx.onStatus?.('Rendering…')
        return run.step('audio', () => waitAbortable(jobs[0].id, ctx.signal))
      },
      { background: true }
    )
  } else {
    // Off (the default): straight to the queue — no plan, no unloading.
    const jobs = await submit(req)
    if (!jobs.length) return fail('The render didn’t start.')
    ctx.onJobs?.(jobs.map((j) => j.id))
    ctx.onStatus?.('Rendering…')
    job = await waitAbortable(jobs[0].id, ctx.signal)
  }
  if (job.status !== 'done' || !job.outputs.length) return fail(job.error ?? (job.status === 'canceled' ? 'The render was canceled.' : 'The render failed.'))
  const assetId = job.outputs[0]
  // Rendered for a project that isn't open any more (the user opened another, or left): it isn't placed anywhere.
  if (useDaw.getState().project?.id !== ctx.projectId) return fail(`It rendered (asset ${assetId}, in the library), but its project isn’t open any more, so it wasn’t placed. Open the project and drag it in from the Library panel.`)
  // Where it lands.
  let target = args.track !== undefined ? findTrack(args.track) : undefined
  if (target?.id === 'master' || (target?.track && target.track.kind !== 'audio')) target = undefined
  const s = useDaw.getState()
  const name = typeof args.new_track_name === 'string' && args.new_track_name.trim() ? args.new_track_name.trim() : prompt.replace(/\s+/g, ' ').slice(0, 32)
  const trackId = (target?.id as ID | undefined) ?? s.addTrack({ kind: 'audio', name })
  const start = typeof args.at_bar === 'number' ? barToSec(p, args.at_bar) : s.transport.time
  const clipName = db.get('assets', assetId)?.name?.replace(/\.[a-z0-9]+$/i, '') ?? name
  const clipId = trackId ? await useDaw.getState().addClip(trackId, { assetId, start, name: kind === 'loop' ? `${name} loop` : clipName }) : ''
  if (!clipId) return fail(`It rendered (asset ${assetId}, in the library), but it couldn’t be placed on the timeline.`)
  useDaw.getState().select({ trackId, clipIds: [clipId] })
  const tn = target?.track?.name ?? name
  return ok(`Generated “${name}” and placed it on ${tn} at bar ${secToBar(p, start)}`, { asset_id: assetId, clip_id: clipId, track_id: trackId, seconds: Math.round(seconds * 10) / 10 })
}
