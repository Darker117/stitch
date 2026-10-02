// Pure DAW helpers: musical time (bars/beats), snapping, clip maths (rate, split, trims), automation curves,
// takes, the instrument colour palette and structural sharing for the store. No React, no audio.
import { nanoid } from 'nanoid'
import type { DawAutomation, DawClip, DawProject, DawTake, DawTrack } from '@shared/music'
import type { ID } from '@shared/types'

// ─── Time ────────────────────────────────────────────────────────────────────
// A "beat" in MIDI notes and BPM is a quarter note. A bar holds `num` units of 1/`den` notes.

/** Seconds per quarter note. */
export const quarterSec = (p: Pick<DawProject, 'bpm'>): number => 60 / Math.max(20, p.bpm || 120)
/** Quarter notes per bar. */
export const barQuarters = (p: Pick<DawProject, 'timeSignature'>): number => (p.timeSignature[0] * 4) / p.timeSignature[1]
export const barSec = (p: Pick<DawProject, 'bpm' | 'timeSignature'>): number => barQuarters(p) * quarterSec(p)
/** Seconds per counted beat (the time signature's denominator unit — metronome clicks). */
export const beatSec = (p: Pick<DawProject, 'bpm' | 'timeSignature'>): number => (quarterSec(p) * 4) / p.timeSignature[1]

/** "007.3.3" — bar, beat, sixteenth (1-based). */
export function formatBars(p: Pick<DawProject, 'bpm' | 'timeSignature'>, t: number): string {
  const bs = barSec(p)
  const b = beatSec(p)
  const six = quarterSec(p) / 4
  const time = Math.max(0, t) + 1e-6
  const bar = Math.floor(time / bs)
  const inBar = time - bar * bs
  const beat = Math.min(p.timeSignature[0] - 1, Math.floor(inBar / b))
  const s = Math.floor((inBar - beat * b) / six)
  return `${String(bar + 1).padStart(3, '0')}.${beat + 1}.${s + 1}`
}

/** "00:20.543". */
export function formatClock(t: number): string {
  const time = Math.max(0, t)
  const m = Math.floor(time / 60)
  const s = time - m * 60
  return `${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0')}`
}

/** "01:30" for rulers. */
export function formatRuler(t: number): string {
  const m = Math.floor(t / 60)
  const s = Math.round(t - m * 60)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

// ─── Snapping ────────────────────────────────────────────────────────────────

export type SnapMode = 'auto' | 'bar' | 'beat' | '1/8' | '1/16' | 'off'

export const SNAP_OPTIONS: { value: SnapMode; label: string }[] = [
  { value: 'auto', label: 'Automatic (follows zoom)' },
  { value: 'bar', label: 'Bar' },
  { value: 'beat', label: 'Beat' },
  { value: '1/8', label: '1/8 note' },
  { value: '1/16', label: '1/16 note' },
  { value: 'off', label: 'Off' }
]

/** Grid step in seconds for a snap mode at a zoom (px per second); 0 = no snapping. */
export function gridStep(p: Pick<DawProject, 'bpm' | 'timeSignature'>, mode: SnapMode, zoom: number): number {
  const q = quarterSec(p)
  switch (mode) {
    case 'off':
      return 0
    case 'bar':
      return barSec(p)
    case 'beat':
      return beatSec(p)
    case '1/8':
      return q / 2
    case '1/16':
      return q / 4
    default: {
      const steps = [q / 4, q / 2, beatSec(p), barSec(p), barSec(p) * 2, barSec(p) * 4, barSec(p) * 8]
      return steps.find((s) => s * zoom >= 14) ?? steps[steps.length - 1]
    }
  }
}

export function snapTime(t: number, step: number): number {
  if (!step) return Math.max(0, t)
  return Math.max(0, Math.round(t / step) * step)
}

// ─── Clips ───────────────────────────────────────────────────────────────────

/** Source seconds consumed per timeline second (warp without keepPitch = varispeed). */
export function clipRate(clip: DawClip, bpm: number): number {
  const w = clip.warp
  if (!w?.on) return 1
  if (w.rate && w.rate > 0) return w.rate
  if (w.sourceBpm && w.sourceBpm > 0) return bpm / w.sourceBpm
  return 1
}

export const clipEnd = (c: DawClip): number => c.start + c.duration

/** Last clip end on the timeline (0 for an empty project). */
export function projectEnd(p: DawProject): number {
  let end = 0
  for (const t of p.tracks) for (const c of t.clips) end = Math.max(end, clipEnd(c))
  return end
}

/** Beats → length of a MIDI clip's content, rounded up to whole bars. */
export function midiLength(p: DawProject, notes: { startBeats: number; lengthBeats: number }[]): number {
  const beats = notes.reduce((m, n) => Math.max(m, n.startBeats + n.lengthBeats), 0)
  const bars = Math.max(1, Math.ceil(beats / barQuarters(p) - 1e-6))
  return bars * barSec(p)
}

/**
 * Split a clip at timeline time `t` (strictly inside it) → [left, right] (right gets a new id).
 * Reversed audio plays its source window backwards, so its left half is the end of that window.
 */
export function splitClip(clip: DawClip, t: number, bpm: number): [DawClip, DawClip] | null {
  const u = t - clip.start
  if (u <= 0.005 || u >= clip.duration - 0.005) return null
  const r = clip.notes ? 1 : clipRate(clip, bpm)
  const left: DawClip = { ...clip, duration: u, fadeOut: 0, fadeIn: Math.min(clip.fadeIn ?? 0, u) }
  const right: DawClip = { ...clip, id: nanoid(10), start: t, duration: clip.duration - u, fadeIn: 0, fadeOut: Math.min(clip.fadeOut ?? 0, clip.duration - u) }
  if (clip.reverse && !clip.notes) {
    left.offset = clip.offset + (clip.duration - u) * r
    right.offset = clip.offset
  } else {
    right.offset = clip.offset + u * r
  }
  return [left, right]
}

/** Trim the left edge to timeline time `t`; `srcDur` = source length (audio) for limits. */
export function trimStart(clip: DawClip, t: number, bpm: number, srcDur?: number): DawClip {
  const r = clip.notes ? 1 : clipRate(clip, bpm)
  const end = clip.start + clip.duration
  let start = Math.min(t, end - 0.02)
  if (clip.reverse && !clip.notes) {
    // Earlier start = more of the source's end: offset stays, the window grows.
    if (srcDur !== undefined) start = Math.max(start, end - (srcDur - clip.offset) / r)
    start = Math.max(0, start)
    return { ...clip, start, duration: end - start }
  }
  start = Math.max(start, clip.start - clip.offset / r, 0)
  return { ...clip, start, duration: end - start, offset: clip.offset + (start - clip.start) * r }
}

/** Trim the right edge to timeline time `t`. */
export function trimEnd(clip: DawClip, t: number, bpm: number, srcDur?: number): DawClip {
  const r = clip.notes ? 1 : clipRate(clip, bpm)
  let end = Math.max(t, clip.start + 0.02)
  if (clip.reverse && !clip.notes) {
    // The right edge is the source window's start.
    const maxDur = clip.duration + clip.offset / r
    end = Math.min(end, clip.start + maxDur)
    const dur = end - clip.start
    return { ...clip, duration: dur, offset: clip.offset + (clip.duration - dur) * r }
  }
  if (srcDur !== undefined && !clip.notes) end = Math.min(end, clip.start + (srcDur - clip.offset) / r)
  return { ...clip, duration: end - clip.start }
}

// ─── Automation ──────────────────────────────────────────────────────────────

export type AutoPoint = DawAutomation['points'][number]

/** Value of a lane at time `t` (the curve of a point shapes the segment that leaves it). */
export function automationAt(points: AutoPoint[], t: number, fallback: number): number {
  if (!points.length) return fallback
  if (t <= points[0].time) return points[0].value
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]
    const b = points[i + 1]
    if (t < b.time) {
      const k = (t - a.time) / Math.max(1e-9, b.time - a.time)
      if (a.curve === 'step') return a.value
      if (a.curve === 'smooth') return a.value + (b.value - a.value) * (0.5 - Math.cos(Math.PI * k) / 2)
      return a.value + (b.value - a.value) * k
    }
  }
  return points[points.length - 1].value
}

export const sortPoints = (pts: AutoPoint[]): AutoPoint[] => [...pts].sort((a, b) => a.time - b.time)

export interface AutoTargetInfo {
  target: string
  label: string
  min: number
  max: number
  log?: boolean
  unit?: string
  /** The value the lane starts at (the control's static value). */
  base: number
}

// ─── Takes ───────────────────────────────────────────────────────────────────

/** Range a take covers. */
export function takeRange(take: DawTake): { start: number; end: number } {
  if (!take.clips.length) return { start: 0, end: 0 }
  return { start: Math.min(...take.clips.map((c) => c.start)), end: Math.max(...take.clips.map(clipEnd)) }
}

/** A take plays when all of its clips are on the track. */
export function takeActive(track: DawTrack, take: DawTake): boolean {
  if (!take.clips.length) return false
  const ids = new Set(track.clips.map((c) => c.id))
  return take.clips.every((c) => ids.has(c.id))
}

/** Make `takeId` the take that plays: other takes' clips overlapping its range leave the track. */
export function chooseTake(track: DawTrack, takeId: ID): void {
  const take = track.takes?.find((t) => t.id === takeId)
  if (!take) return
  const r = takeRange(take)
  const otherIds = new Set((track.takes ?? []).filter((t) => t.id !== takeId && overlaps(takeRange(t), r)).flatMap((t) => t.clips.map((c) => c.id)))
  const own = new Set(take.clips.map((c) => c.id))
  track.clips = track.clips.filter((c) => !otherIds.has(c.id) && !own.has(c.id))
  track.clips.push(...take.clips.map((c) => ({ ...c })))
}

export const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }): boolean => a.start < b.end - 1e-6 && b.start < a.end - 1e-6

/** Keep each take's copy of a clip in step with the track's (moves, trims, fades on the active take). */
export function syncTakes(track: DawTrack): void {
  if (!track.takes?.length) return
  const byId = new Map(track.clips.map((c) => [c.id, c]))
  for (const take of track.takes) take.clips = take.clips.map((c) => byId.get(c.id) ?? c)
}

// ─── Colours ─────────────────────────────────────────────────────────────────
// Stems are identified by colour (like Suno's lanes), so tracks use a fixed instrument palette.

export const INSTRUMENT_COLORS: { match: RegExp; color: string; label: string }[] = [
  { match: /backing|harmon|choir/i, color: '#b86ad6', label: 'Backing vocals' },
  { match: /vocal|voice|lead|sing|vox/i, color: '#e05690', label: 'Vocals' },
  { match: /drum|kick|snare|hat|beat/i, color: '#e8843c', label: 'Drums' },
  { match: /perc|shaker|conga|clap/i, color: '#d99a36', label: 'Percussion' },
  { match: /bass|sub/i, color: '#5b7cf0', label: 'Bass' },
  { match: /guitar|gtr/i, color: '#43b673', label: 'Guitar' },
  { match: /piano|key|organ|rhodes/i, color: '#9a6cf0', label: 'Keys' },
  { match: /synth|pad|lead synth|arp/i, color: '#35b6c8', label: 'Synth' },
  { match: /string|violin|cello|viola/i, color: '#e0663f', label: 'Strings' },
  { match: /brass|trumpet|horn|trombone/i, color: '#cfae35', label: 'Brass' },
  { match: /wood|flute|clarinet|sax|oboe/i, color: '#7fbf4a', label: 'Woodwinds' },
  { match: /fx|effect|sfx|riser|noise/i, color: '#6f93b0', label: 'FX' },
  { match: /instrumental|backing track|accomp/i, color: '#8f84c9', label: 'Instrumental' }
]

/** The full-song track (Suno's warm grey-brown). */
export const SONG_COLOR = '#a28e79'

/** Swatches for the track colour picker. */
export const TRACK_SWATCHES = ['#e05690', '#b86ad6', '#9a6cf0', '#5b7cf0', '#35b6c8', '#43b673', '#7fbf4a', '#cfae35', '#d99a36', '#e8843c', '#e0663f', '#6f93b0', SONG_COLOR, '#8a8398']

export function colorFor(label: string, index = 0): string {
  const hit = INSTRUMENT_COLORS.find((c) => c.match.test(label))
  return hit?.color ?? TRACK_SWATCHES[index % (TRACK_SWATCHES.length - 2)]
}

// ─── Factories ───────────────────────────────────────────────────────────────

export function makeTrack(t: Partial<DawTrack> & { kind: DawTrack['kind'] }, index: number): DawTrack {
  const name = t.name ?? (t.kind === 'midi' ? `MIDI ${index + 1}` : `Track ${index + 1}`)
  return {
    id: t.id ?? nanoid(10),
    name,
    kind: t.kind,
    color: t.color ?? colorFor(name, index),
    volume: t.volume ?? 1,
    pan: t.pan ?? 0,
    mute: t.mute,
    solo: t.solo,
    armed: t.armed,
    height: t.height,
    effects: t.effects ?? [],
    automation: t.automation ?? [],
    clips: t.clips ?? [],
    takes: t.takes,
    instrument: t.instrument,
    stemOf: t.stemOf
  }
}

export function emptyProject(name = 'Untitled Project'): DawProject {
  const now = Date.now()
  return {
    id: nanoid(10),
    name,
    bpm: 120,
    timeSignature: [4, 4],
    tracks: [makeTrack({ kind: 'audio' }, 0)],
    master: { volume: 1, effects: [], automation: [] },
    view: {},
    createdAt: now,
    updatedAt: now
  }
}

/** Fill in anything an older or hand-made project is missing. */
export function migrate(p: DawProject): DawProject {
  return {
    ...p,
    bpm: p.bpm || 120,
    timeSignature: p.timeSignature?.length === 2 ? p.timeSignature : [4, 4],
    tracks: (p.tracks ?? []).map((t, i) => ({ ...makeTrack(t, i), ...t, effects: t.effects ?? [], automation: t.automation ?? [], clips: (t.clips ?? []).map((c) => ({ ...c, offset: c.offset ?? 0 })) })),
    master: { volume: p.master?.volume ?? 1, effects: p.master?.effects ?? [], automation: p.master?.automation ?? [] }
  }
}

// ─── Structural sharing ──────────────────────────────────────────────────────
// The store edits a structuredClone of the project, then `share` puts back every unchanged object so
// reference checks (React.memo, the engine's diffing) see only what really changed.

type Obj = Record<string, unknown>

export function share<T>(prev: T, next: T): T {
  if (prev === next) return prev
  if (typeof prev !== 'object' || typeof next !== 'object' || prev === null || next === null) return next
  if (Array.isArray(prev) !== Array.isArray(next)) return next
  if (Array.isArray(next)) {
    const a = prev as unknown as unknown[]
    const byId = new Map<unknown, unknown>()
    for (const x of a) if (x && typeof x === 'object' && 'id' in (x as Obj)) byId.set((x as Obj).id, x)
    let same = a.length === next.length
    const out = next.map((item, i) => {
      const old = item && typeof item === 'object' && 'id' in (item as Obj) ? byId.get((item as Obj).id) : a[i]
      const s = old === undefined ? item : share(old, item)
      if (s !== a[i]) same = false
      return s
    })
    return (same ? prev : out) as T
  }
  const p = prev as Obj
  const n = next as Obj
  const keys = Object.keys(n)
  let same = keys.length === Object.keys(p).length
  const out: Obj = {}
  for (const k of keys) {
    const s = share(p[k], n[k])
    out[k] = s
    if (s !== p[k] || !(k in p)) same = false
  }
  return (same ? prev : out) as T
}

/** Is the keyboard target a text field (shortcuts stay out of its way)? */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

export const SONG_DRAG = 'application/x-stitch-song'
export const ASSET_DRAG = 'application/x-stitch-asset'
/** A stem of a song: `<songId>|<assetId>|<label>|<song title>`. */
export const STEM_DRAG = 'application/x-stitch-stem'
/** A whole split (a stack of stems from the song lists): JSON `{ assetId, label, title }[]`, one track each. */
export const STEMS_DRAG = 'application/x-stitch-stems'
