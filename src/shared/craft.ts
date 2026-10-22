// ArtCraft's engines inside Stitch (github.com/storytold, MIT OR Apache-2.0): FilmCraft (video editing, color, sound,
// titles, captions, export) behind the Studio's Edit tab and EffectCraft (motion graphics, effects) behind its Effects
// tab. Only their command-line programs ship (`resources/craft`, `npm run craft`); main runs them headless over MCP
// (`src/main/services/craft`) and Stitch draws the editor itself. Installed apps keep them up to date from their GitHub
// releases (checked, smoke-tested, then switched to). Times in this file are seconds; the engine's own unit is the
// tick (254 016 000 000 a second).
import type { ID } from './types'

export type CraftApp = 'filmcraft' | 'effectcraft'

export const TICKS = 254_016_000_000
export const toTicks = (s: number): number => Math.round(s * TICKS)
export const fromTicks = (t: number): number => t / TICKS

export interface CraftStatus {
  app: CraftApp
  /** What runs: the version and where it comes from. */
  version?: string
  source: 'bundled' | 'updated' | 'dev' | 'missing'
  path?: string
  /** Its own updates (`settings.craft.autoUpdate`, default on). */
  update: {
    state: 'idle' | 'checking' | 'downloading' | 'testing' | 'ready' | 'error'
    /** A newer release than what runs. */
    latest?: string
    progress?: number
    error?: string
    checkedAt?: number
  }
}

// ─── FilmCraft's document, as Stitch's editor reads it ──────────────────────

/** A parameter of an effect: its value (a number, a point, a colour [r,g,b,a] 0–1, a switch, a word) and keyframes. */
export interface FilmParam {
  value: number | boolean | string | number[]
  keyframes: number
}

/**
 * One keyframe as the project file has it. `media` is SOURCE time (seconds into the clip's media): on the timeline it
 * sits at `clip.start + (media − clip.sourceIn) / clip.speed`. Setting one goes by sequence time (`keyframe.set`).
 */
export interface FilmKey {
  media: number
  value: FilmParam['value']
  interp: 'linear' | 'bezier' | 'autoBezier' | 'continuousBezier' | 'hold' | 'easeIn' | 'easeOut' | string
  inInfluence?: number
  outInfluence?: number
}

/** A clip's keyframes: by effect index (its place in the clip's effect list), then parameter. */
export type FilmKeys = Record<string, Record<string, FilmKey[]>>

/** Where a keyframe at source time `media` sits on the timeline (seconds). */
export const keyOnTimeline = (c: { start: number; sourceIn: number; speed: number }, media: number): number => c.start + (media - c.sourceIn) / (c.speed || 1)

export interface FilmEffect {
  /** Effect id (motion, opacity, lumetri, gaussian_blur, graphic_text, volume…). */
  effect: string
  enabled: boolean
  params: Record<string, FilmParam>
}

export interface FilmClip {
  id: number
  /** The project item it plays. */
  item: number
  name: string
  label?: string
  /** On the timeline (seconds). */
  start: number
  end: number
  /** In the source. */
  sourceIn: number
  sourceOut: number
  speed: number
  reverse: boolean
  enabled: boolean
  gainDb: number
  /** Its linked partner (picture ↔ sound). */
  link?: number
  /** The Stitch library item it is, when its file is one. */
  assetId?: ID
  /** A title / shape made in the engine (Graphic), a nested sequence, or media. */
  kind: 'media' | 'graphic' | 'sequence' | 'other'
  effects: FilmEffect[]
}

export interface FilmTransition {
  id: number
  effect: string
  /** Clips it joins (unset = an edge of one clip). */
  from?: number
  to?: number
  start: number
  duration: number
  align: string
}

export interface FilmTrack {
  id: number
  name: string
  kind: 'video' | 'audio'
  enabled: boolean
  locked: boolean
  muted: boolean
  solo: boolean
  clips: FilmClip[]
  transitions: FilmTransition[]
}

export interface FilmCaption {
  id: number
  start: number
  end: number
  text: string
  speaker?: string
}

export interface FilmCaptionTrack {
  id: number
  label: string
  name: string
  format: string
  language?: string
  enabled: boolean
  locked: boolean
  style: { font?: string; size?: number; color?: string; background?: boolean; backgroundColor?: string; align?: string; anchor?: string; outline?: number; outlineColor?: string }
  captions: FilmCaption[]
}

export interface FilmMarker {
  id?: number
  time: number
  duration: number
  name: string
  comment?: string
  color?: string
}

export interface FilmItem {
  id: number
  name: string
  type: string
  duration?: number
  path?: string
  assetId?: ID
}

export interface FilmDoc {
  timelineId: ID
  /** Goes up with every change (the editor drops older answers). */
  rev: number
  sequence: { id: number; name: string; width: number; height: number; fps: number; duration: number; playhead?: number; markIn?: number; markOut?: number }
  video: FilmTrack[]
  audio: FilmTrack[]
  captions: FilmCaptionTrack[]
  markers: FilmMarker[]
  items: FilmItem[]
  selection: number[]
  undo: string[]
  redo: string[]
}

/**
 * One engine command (`command_list` names them all), or one of Stitch's own steps:
 * - `media.importAssets` { assets: ID[] } — library items into the project (returns their item ids, in order);
 * - `keyframe.set` { clip, effect (index or id), param, seconds (sequence time), value, interpolation? } — animates the
 *   parameter if it isn't yet (without leaving a stray key) and sets a key there;
 * - `keyframe.remove` { clip, effect, param, seconds } — removes the key at that sequence time.
 */
export interface FilmStep {
  id: string
  params?: Record<string, unknown>
}

export interface FilmRunResult {
  results: unknown[]
  /** The steps that failed, with the engine's message. */
  errors: { id: string; error: string }[]
  doc: FilmDoc
}

export interface FilmCommand {
  id: string
  label: string
  menu?: string[]
  params?: string
  enabled?: boolean
  shortcut?: string
}

/** How the engine describes one parameter of an effect (Effect Controls draws its control from this). */
export interface FilmParamInfo {
  id: string
  label: string
  type: 'float' | 'choice' | 'bool' | 'color' | 'point' | 'angle' | 'curve' | 'text' | 'wheel' | string
  min?: number
  max?: number
  unit?: string
  options?: string[]
  animatable: boolean
  default?: FilmParam['value']
}

/** One effect / transition the engine has (the Effects panel). */
export interface FilmEffectInfo {
  id: string
  name: string
  kind: 'Video' | 'Audio' | 'VideoTransition' | 'AudioTransition'
  folder?: string
  /** "Video Effects/Blur & Sharpen" — where it sits in the Effects panel. */
  path?: string
  params?: string[]
  paramInfo?: FilmParamInfo[]
  accelerated?: boolean
  /** Works in 32-bit float (the engine's badge). */
  float32?: boolean
}

export interface FilmExportOptions {
  /** h264 (default), hevc, prores, png… */
  format?: string
  preset?: string
  /** Seconds; unset = the whole sequence. */
  start?: number
  end?: number
  /** Render at a fraction of the frame size. */
  scale?: number
  /** 0–100 (the engine's quality knob). */
  quality?: number
  /** Constant quality (0–51, lower = better; 18 ≈ visually lossless). */
  crf?: number
  width?: number
  height?: number
  fps?: number
  /** Normalise the mix to this loudness (e.g. −14 for streaming). */
  loudnessLufs?: number
  proresProfile?: 'proxy' | 'lt' | 'standard' | 'hq' | '4444' | '4444xq'
  /** Keep transparency (ProRes 4444, PNG). */
  alpha?: boolean
  /** Captions burned into the picture (default on). */
  burnCaptions?: boolean
  /** The engine's own ranges (unset with start / end = the whole sequence). */
  range?: 'entire' | 'inOut' | 'workArea'
  noAudio?: boolean
  /** The library item's name. */
  name?: string
}

export interface FilmExportProgress {
  timelineId: ID
  state: 'running' | 'done' | 'error' | 'canceled'
  done: number
  total: number
  message?: string
  assetId?: ID
  error?: string
  etaSeconds?: number
}

/** "Float(0.4)" / "Vec2(Vec2 { x: 960.0, y: 540.0 })" / "Bool(true)" / "Color([1.0, 0.8, 0.0, 1.0])" / "Text(\"Inter\")" → a value. */
export function parseEngineValue(v: unknown): FilmParam['value'] {
  if (typeof v === 'number' || typeof v === 'boolean') return v
  // A curve's points ([[x, y]…]) stay as text: only Lumetri's curve editor reads them.
  if (Array.isArray(v)) return v.some(Array.isArray) ? JSON.stringify(v) : v.map(Number)
  if (v === null || v === undefined) return ''
  if (v && typeof v === 'object') {
    // The project file's own shapes: {Vec2: {x, y}}, {Float: 1}, {Color: [..]}, {Text: ".."}, {Choice: 1}.
    const o = v as Record<string, unknown>
    if (typeof o.x === 'number' && typeof o.y === 'number') return [o.x, o.y]
    const [k, x] = Object.entries(v as Record<string, unknown>)[0] ?? []
    if (k) return parseEngineValue(k === 'Text' || k === 'Choice' ? String(x) : x)
  }
  const s = String(v ?? '')
  let m = /^Float\((-?[\d.e+-]+)\)$/.exec(s) ?? /^Int\((-?\d+)\)$/.exec(s)
  if (m) return Number(m[1])
  m = /^Bool\((true|false)\)$/.exec(s)
  if (m) return m[1] === 'true'
  m = /x:\s*(-?[\d.e+-]+),\s*y:\s*(-?[\d.e+-]+)/.exec(s)
  if (m) return [Number(m[1]), Number(m[2])]
  m = /^Color\(\[([^\]]*)\]\)$/.exec(s)
  if (m) return m[1].split(',').map(Number)
  m = /^(?:Text|Choice|Path)\("(.*)"\)$/.exec(s)
  if (m) return m[1]
  m = /^Choice\((\d+)\)$/.exec(s)
  if (m) return Number(m[1])
  return s
}

// ─── EffectCraft's document (the Studio's Effects tab) ──────────────────────

export interface MotionLayer {
  id: number
  /** 1-based, top to bottom. */
  index: number
  name: string
  /** Text, Shape, Solid, Null, Adjustment, Camera, Light, Footage, Precomp… */
  type: string
  label?: string
  in: number
  out: number
  start: number
  stretch: number
  blendMode: string
  parent: number | null
  trackMatte: unknown
  switches: Record<string, boolean | string>
}

export interface MotionComp {
  id: number
  name: string
  width: number
  height: number
  fps: number
  duration: number
  workArea: [number, number]
  background: number[]
  layers: MotionLayer[]
}

export interface MotionItem {
  id: number
  name: string
  /** Composition, Footage, Solid, Folder. */
  type: string
  size?: [number, number]
  duration?: number
  fps?: number
  layers?: number
  parent?: number | null
}

export interface MotionDoc {
  timelineId: ID
  rev: number
  items: MotionItem[]
  activeComp: number | null
  comp: MotionComp | null
  /** The engine's current time in the active comp (seconds). */
  time: number
  selected: number[]
  undo: string[]
}

/** One node of a layer's property tree (`get_layer`): groups have children, leaves a value (at the asked time). */
export interface MotionProp {
  path: string
  name: string
  match?: string
  uid?: number
  type?: 'scalar' | 'vec2' | 'vec3' | 'color' | 'enum' | 'bool' | 'string' | 'text' | 'shape' | string
  value?: unknown
  enabled?: boolean
  animated?: boolean
  /** Its keyframes: `time` in LAYER time (the composition's = layer start + time at 100 % stretch); in / out = interpolation. */
  keys?: { time: number; value: unknown; in?: string; out?: string }[]
  expression?: string | null
  children?: MotionProp[]
  truncated?: boolean
}

export interface MotionLayerTree {
  id: number
  name: string
  type?: string
  properties: MotionProp
}

export interface MotionEffectInfo {
  id: string
  name: string
  category: string
  gpu?: boolean
  float?: boolean
  params?: { id: string; name: string; type: string; min?: number; max?: number; sliderMin?: number; sliderMax?: number; default?: unknown; decimals?: number; options?: string[] }[]
}

export interface MotionRenderOptions {
  comp?: number
  /** prores (4444 with alpha, default), webm (VP9 with alpha), h264, hevc, gif, png (sequence). */
  format?: 'prores' | 'webm' | 'h264' | 'hevc' | 'gif'
  /** Keep transparency (default on for ProRes / WebM). */
  alpha?: boolean
  name?: string
  /** Then place it on the Edit tab's timeline at `at` (seconds; default the start), above the picture. */
  place?: boolean
  at?: number
}

export interface MotionRenderProgress {
  timelineId: ID
  state: 'running' | 'done' | 'error'
  done: number
  total: number
  assetId?: ID
  error?: string
}
