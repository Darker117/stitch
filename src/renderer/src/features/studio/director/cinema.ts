// The Director's arithmetic, pure (no stores, no IPC — tests bundle it with esbuild): what each camera choice is
// called and how it reads in a prompt, how long a shot must run (its lines, its camera move, the production's
// pace, the song's beat, the video model's limits), where each line falls, which location view and sheet angle fit,
// which video model and path a shot takes, and the continuity checks a script supervisor would make — the 180° line,
// jump cuts (30° rule), establishing shots, eyelines, monotony, lenses that fight the framing, runtime vs target.
import type { CameraAngle, CameraMove, Facing, MoveSpeed, Production, ProductionKind, Scene, Shot, ShotCamera, ShotModel, ShotPath, ShotSize } from '@shared/production'
import { PRODUCTION_KINDS } from '@shared/production'
import type { LocationView, ParamSpec, RecipeInfo, SheetSlot } from '@shared/types'

// ─── Vocabulary ──────────────────────────────────────────────────────────────

export const SIZES: Record<ShotSize, { label: string; short: string; words: string; frame?: string; scale: number; lens: [number, number] }> = {
  ecu: { label: 'Extreme close-up', short: 'ECU', words: 'extreme close-up', frame: 'eyes and mouth fill the frame', scale: 0.7, lens: [85, 135] },
  cu: { label: 'Close-up', short: 'CU', words: 'close-up', frame: 'the face fills the frame', scale: 0.85, lens: [50, 100] },
  mcu: { label: 'Medium close-up', short: 'MCU', words: 'medium close-up', frame: 'chest up', scale: 0.9, lens: [35, 85] },
  ms: { label: 'Medium shot', short: 'MS', words: 'medium shot', frame: 'waist up', scale: 1, lens: [28, 50] },
  cowboy: { label: 'Cowboy shot', short: 'MLS', words: 'cowboy shot', frame: 'mid-thigh up', scale: 1.05, lens: [28, 50] },
  full: { label: 'Full shot', short: 'FS', words: 'full shot', frame: 'head to toe', scale: 1.1, lens: [24, 50] },
  ws: { label: 'Wide shot', short: 'WS', words: 'wide shot', scale: 1.3, lens: [16, 35] },
  ews: { label: 'Extreme wide shot', short: 'EWS', words: 'extreme wide establishing shot', scale: 1.5, lens: [14, 28] },
  insert: { label: 'Insert', short: 'INS', words: 'insert shot', frame: 'one detail fills the frame', scale: 0.6, lens: [50, 100] }
}

/** Sizes from tightest to widest, for "how far apart are these two framings". */
const SIZE_ORDER: ShotSize[] = ['insert', 'ecu', 'cu', 'mcu', 'ms', 'cowboy', 'full', 'ws', 'ews']

export const ANGLES: Record<CameraAngle, { label: string; words: string }> = {
  eye: { label: 'Eye level', words: 'eye-level' },
  low: { label: 'Low angle', words: 'low-angle' },
  high: { label: 'High angle', words: 'high-angle' },
  overhead: { label: 'Overhead', words: 'overhead bird’s-eye' },
  worm: { label: 'Worm’s-eye', words: 'worm’s-eye' },
  dutch: { label: 'Dutch angle', words: 'dutch-angle' },
  pov: { label: 'POV', words: 'point-of-view' },
  ots: { label: 'Over the shoulder', words: 'over-the-shoulder' }
}

/** Each move: how it reads, and the least time it needs to read on screen (seconds, at medium speed). */
export const MOVES: Record<CameraMove, { label: string; words: string; min: number; crosses?: boolean; big?: boolean }> = {
  static: { label: 'Static', words: 'locked-off static camera', min: 0 },
  'pan-left': { label: 'Pan left', words: 'pans left', min: 2 },
  'pan-right': { label: 'Pan right', words: 'pans right', min: 2 },
  'tilt-up': { label: 'Tilt up', words: 'tilts up', min: 2 },
  'tilt-down': { label: 'Tilt down', words: 'tilts down', min: 2 },
  'push-in': { label: 'Push in', words: 'pushes in', min: 2.5 },
  'pull-out': { label: 'Pull out', words: 'pulls back', min: 2.5 },
  'dolly-in': { label: 'Dolly in', words: 'dollies in', min: 3 },
  'dolly-out': { label: 'Dolly out', words: 'dollies out', min: 3 },
  'truck-left': { label: 'Truck left', words: 'trucks left alongside', min: 3 },
  'truck-right': { label: 'Truck right', words: 'trucks right alongside', min: 3 },
  'pedestal-up': { label: 'Pedestal up', words: 'rises straight up', min: 2.5 },
  'pedestal-down': { label: 'Pedestal down', words: 'lowers straight down', min: 2.5 },
  'crane-up': { label: 'Crane up', words: 'cranes up and away', min: 3.5, big: true },
  'crane-down': { label: 'Crane down', words: 'cranes down into the scene', min: 3.5, big: true },
  'orbit-left': { label: 'Orbit left', words: 'orbits around the subject to the left', min: 4, crosses: true, big: true },
  'orbit-right': { label: 'Orbit right', words: 'orbits around the subject to the right', min: 4, crosses: true, big: true },
  tracking: { label: 'Tracking', words: 'tracks alongside the movement', min: 3, crosses: true },
  steadicam: { label: 'Steadicam', words: 'smooth steadicam follow', min: 3, crosses: true },
  handheld: { label: 'Handheld', words: 'handheld, subtle shake', min: 1 },
  'zoom-in': { label: 'Zoom in', words: 'zooms in', min: 1.5 },
  'zoom-out': { label: 'Zoom out', words: 'zooms out', min: 1.5 },
  'whip-pan': { label: 'Whip pan', words: 'whip pans with motion blur', min: 0.8 },
  'rack-focus': { label: 'Rack focus', words: 'racks focus', min: 2 },
  drone: { label: 'Drone', words: 'aerial drone sweep', min: 4, big: true }
}

const SPEED: Record<MoveSpeed, { factor: number; words: string }> = {
  slow: { factor: 1.4, words: 'slowly' },
  medium: { factor: 1, words: '' },
  fast: { factor: 0.7, words: 'quickly' }
}

export function lensWords(mm: number): string {
  const kind = mm <= 18 ? 'ultra-wide' : mm <= 28 ? 'wide-angle' : mm <= 40 ? '' : mm <= 60 ? 'normal' : mm <= 105 ? 'portrait telephoto' : 'long telephoto'
  return [kind, `${Math.round(mm)}mm lens`].filter(Boolean).join(' ')
}

/** The camera in a director's words: "Low-angle medium close-up (chest up) on a 35mm lens. The camera slowly pushes in." */
export function cameraWords(c: ShotCamera): string {
  const size = SIZES[c.size]
  const angle = c.angle === 'eye' ? '' : ANGLES[c.angle]?.words
  const head = [angle, size?.words ?? c.size].filter(Boolean).join(' ')
  const lens = lensWords(c.lens)
  const move = MOVES[c.move]
  const speed = c.speed && c.speed !== 'medium' ? `${SPEED[c.speed].words} ` : ''
  const motion = c.move === 'static' ? 'The camera is locked off' : `The camera ${speed}${move?.words ?? c.move}`
  const extra = [c.focus ? `focus on ${c.focus}` : '', c.framing].filter(Boolean).join('; ')
  return `${cap(head)}${size?.frame ? ` (${size.frame})` : ''} on ${/^[aeiou]/i.test(lens) ? 'an' : 'a'} ${lens}. ${motion}${extra ? `; ${extra}` : ''}.`
}

/** "MCU · low · 35mm · push in" */
export function cameraShort(c: ShotCamera): string {
  return [SIZES[c.size]?.short ?? c.size, c.angle === 'eye' ? '' : ANGLES[c.angle]?.label.toLowerCase(), `${Math.round(c.lens)}mm`, c.move === 'static' ? '' : MOVES[c.move]?.label.toLowerCase()].filter(Boolean).join(' · ')
}

const cap = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)
const an = (w: string): string => `${/^[aeiou]/i.test(w) ? 'an' : 'a'} ${w}`

// ─── Timing ──────────────────────────────────────────────────────────────────

/** Words per second people speak at, per kind (anime and drama a touch slower, adverts brisk). */
const SPEECH_RATE: Record<ProductionKind, number> = { 'music-video': 2.6, movie: 2.5, episode: 2.6, anime: 2.3, advert: 2.9 }
const LEAD_IN = 0.35
const LINE_GAP = 0.3
const TAIL = 0.5

/** How long a line takes to say: words at the kind's rate plus a beat for each pause in it. */
export function speechSeconds(text: string, kind: ProductionKind = 'movie'): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length
  const pauses = (text.match(/[,;:—–]|\.\.\./g) ?? []).length * 0.18 + Math.max(0, (text.match(/[.!?]+/g) ?? []).length - 1) * 0.3
  return Math.max(0.6, words / SPEECH_RATE[kind] + pauses)
}

/** Seconds per beat for a tempo. */
export const beatOf = (bpm: number | undefined): number | undefined => (bpm && bpm > 30 && bpm < 300 ? 60 / bpm : undefined)

/** Musical lengths a cut may last, in beats (one beat, half a bar, a bar, two bars…). */
const BEAT_STEPS = [1, 2, 3, 4, 6, 8, 12, 16]

/** The nearest musical length to `seconds` (in beats of `beat` seconds), never under `min`. */
export function snapToBeats(seconds: number, beat: number, min = 0): number {
  const fits = BEAT_STEPS.map((n) => n * beat).filter((d) => d >= min - 1e-6)
  if (!fits.length) return Math.ceil(min / beat) * beat
  return fits.reduce((a, b) => (Math.abs(b - seconds) < Math.abs(a - seconds) ? b : a))
}

export interface ModelLimits {
  min: number
  max: number
  step: number
}

/** A video model's duration limits, from its `duration` param. */
export function limitsOf(recipe: RecipeInfo | undefined): ModelLimits {
  const p = recipe?.params.find((x) => x.key === 'duration')
  return { min: p?.min ?? 2, max: p?.max ?? 10, step: p?.step ?? 0.5 }
}

export interface Timing {
  duration: number
  /** Why that long, in a few words ("lines 2.9 s + lead and tail"). */
  why: string
  /** When each line starts, seconds into the shot. */
  lineAt: number[]
  /** Problems with it (too long for one clip…). */
  notes: string[]
}

export interface TimingContext {
  kind: ProductionKind
  /** Seconds per beat when the cut follows a song. */
  beat?: number
  /** The video model's limits. */
  limits?: ModelLimits
  modelName?: string
}

/**
 * How long a shot runs: the longest of its pace (the kind's average shot length scaled by its size — wide shots need
 * longer to read, inserts less), its camera move, and its lines (lead-in, each line at speaking pace with a gap,
 * tail). On a song it snaps to a musical length; it never goes under the kind's shortest cut. A duration set by hand
 * stays and is only checked.
 */
export function timeShot(shot: Shot, ctx: TimingContext): Timing {
  const kind = PRODUCTION_KINDS[ctx.kind]
  const notes: string[] = []
  const pace = kind.asl * (SIZES[shot.camera.size]?.scale ?? 1)
  const move = (MOVES[shot.camera.move]?.min ?? 0) * SPEED[shot.camera.speed ?? 'medium'].factor
  const lines = (shot.lines ?? []).filter((l) => l.text.trim())
  const lineAt: number[] = []
  let t = lines.length ? LEAD_IN : 0
  for (const l of lines) {
    const at = l.at !== undefined && l.at >= t - 0.05 ? l.at : t
    lineAt.push(round2(at))
    t = at + speechSeconds(l.text, ctx.kind) + LINE_GAP
  }
  const speech = lines.length ? t - LINE_GAP + TAIL : 0
  let duration = Math.max(pace, move, speech, kind.min)
  let why = speech >= Math.max(pace, move) && speech > 0 ? `${lines.length} line${lines.length === 1 ? '' : 's'} ${round1(speech)} s` : move > pace ? `${MOVES[shot.camera.move].label.toLowerCase()} needs ${round1(move)} s` : `${kind.label.toLowerCase()} pace for ${an(SIZES[shot.camera.size]?.label.toLowerCase() ?? 'shot')}`
  if (shot.fixedDuration && shot.duration > 0) {
    if (shot.duration + 0.05 < speech) notes.push(`Its lines need ${round1(speech)} s but it's set to ${round1(shot.duration)} s — they'd be cut off.`)
    if (shot.duration + 0.05 < move) notes.push(`A ${MOVES[shot.camera.move].label.toLowerCase()} needs about ${round1(move)} s to read; it's ${round1(shot.duration)} s.`)
    duration = shot.duration
    why = 'set by hand'
  } else if (ctx.beat) {
    const snapped = snapToBeats(duration, ctx.beat, Math.max(speech, move, kind.min))
    const beats = Math.round(snapped / ctx.beat)
    duration = snapped
    why += `, on the beat (${beats} beat${beats === 1 ? '' : 's'})`
  } else if (!speech && duration > kind.max) duration = kind.max
  if (ctx.beat && shot.fixedDuration && Math.abs(duration / ctx.beat - Math.round(duration / ctx.beat)) > 0.08) notes.push(`The cut falls off the beat (${round1(duration / ctx.beat)} beats) — ${round1(snapToBeats(duration, ctx.beat))} s would land on it.`)
  const lim = ctx.limits
  if (lim && duration > lim.max + 1e-6) notes.push(`${round1(duration)} s is longer than ${ctx.modelName ?? 'the video model'} makes in one clip (${lim.max} s): split it into a shot that continues from this one.`)
  if (lim && duration < lim.min - 1e-6) why += ` (rendered at ${lim.min} s and trimmed)`
  return { duration: round2(duration), why, lineAt, notes }
}

/** Where each shot starts on the timeline, and the runtime. */
export function layout(shots: Shot[]): { starts: number[]; total: number } {
  const starts: number[] = []
  let t = 0
  for (const s of shots) {
    starts.push(round2(t))
    t += s.duration
  }
  return { starts, total: round2(t) }
}

const round1 = (n: number): number => Math.round(n * 10) / 10
const round2 = (n: number): number => Math.round(n * 100) / 100

/** "1:05" */
export function clock(s: number): string {
  const m = Math.floor(s / 60)
  const r = Math.round(s - m * 60)
  return `${m}:${String(r).padStart(2, '0')}`
}

// ─── Views and angles ────────────────────────────────────────────────────────

/** The location view that shows the place the way this shot does. */
export function viewFor(shot: Shot, scene: Scene | undefined): LocationView {
  if (shot.view) return shot.view
  if (scene && /\bnight|midnight|after dark|moonlit\b/i.test(scene.time)) return 'night'
  const c = shot.camera
  if (c.angle === 'high' || c.angle === 'overhead') return 'high'
  if (c.size === 'ecu' || c.size === 'cu' || c.size === 'mcu' || c.size === 'insert') return 'close'
  if (c.angle === 'ots' || c.angle === 'pov') return 'reverse'
  if (c.move === 'truck-left' || c.move === 'truck-right' || c.move === 'tracking') return 'side'
  return 'wide'
}

/** Which sheet angle shows a person facing this way (screen direction), as the story director picks them. */
export function sheetAngleFor(facing: Facing, angle: CameraAngle): SheetSlot {
  if (facing === 'away') return 'back'
  if (facing === 'left') return 'profile-left'
  if (facing === 'right') return 'profile-right'
  if (facing === 'three-quarter-left') return 'three-quarter-left'
  if (facing === 'three-quarter-right') return 'three-quarter-right'
  if (angle === 'low' || angle === 'worm') return 'low-angle'
  if (angle === 'high' || angle === 'overhead') return 'high-angle'
  return 'front'
}

// ─── Video models ────────────────────────────────────────────────────────────

export interface VideoCaps {
  id: string
  name: string
  available: boolean
  /** Starts on a given picture (keyframe / previous shot's last frame). */
  firstFrame: boolean
  /** Also ends on a given picture (first frame → last frame takes). */
  lastFrame: boolean
  /** Reference pictures it takes (characters, places, props). */
  refs: number
  /** Voice samples it takes. */
  voices: number
  /** Lips follow a spoken / sung guide track: the model itself, or the lip-sync pass after it (`native` = by itself). */
  lipSync: boolean
  nativeLipSync: boolean
  /** Takes a reference clip. */
  refVideo: boolean
  limits: ModelLimits
}

const has = (r: RecipeInfo, test: (p: ParamSpec) => boolean): boolean => r.params.some(test)

/**
 * What a video model can do for a shot. `lipSyncPass` = the lip-sync pass (LatentSync) is installed: then any model's
 * clips can be synced to a voice afterwards, so every model can take a lip-synced shot.
 */
export function videoCaps(r: RecipeInfo, lipSyncPass = false): VideoCaps {
  const images = r.params.find((p) => p.key === 'images' || p.type === 'images')
  const audios = r.params.find((p) => p.key === 'audios' || p.type === 'audios')
  const native = has(r, (p) => p.key === 'voiceGuide' || (p.type === 'audio' && /voice|speech|audio|guide|lip/i.test(p.key)))
  return {
    id: r.id,
    name: r.name,
    available: !!r.available,
    firstFrame: has(r, (p) => p.key === 'firstFrame' || (p.type === 'image' && /first|start|init/i.test(p.key))),
    lastFrame: has(r, (p) => p.key === 'lastFrame' || (p.type === 'image' && /last|end/i.test(p.key))),
    refs: images ? (images.maxItems ?? 4) : 0,
    voices: audios ? (audios.maxItems ?? 1) : 0,
    lipSync: native || (lipSyncPass && r.id !== 'lipsync-latentsync'),
    nativeLipSync: native,
    refVideo: has(r, (p) => p.key === 'refVideo' || p.type === 'video'),
    limits: limitsOf(r)
  }
}

export interface PickContext {
  /** Every video recipe with its capabilities. */
  models: VideoCaps[]
  /** The production's preferred model. */
  prefer?: string
  /** Someone in the shot has reference pictures (a sheet or portrait). */
  refs: boolean
  /** The scene's place has a location sheet. */
  place: boolean
  /** The shot before has (or will have) a clip to carry on from. */
  prevClip: boolean
  /** Reference-to-video can really keep identities (H3's ref2va is installed). */
  refModelReady: boolean
  /** Keyframes can be painted (an image model is up). */
  canPaint: boolean
  /** The user gave a clip whose motion / camera the shot follows. */
  refVideo?: boolean
  /**
   * Clips go first frame → last frame (the production's checks, on by default): a keyframe and a last frame made from
   * it hold everyone on-model at both ends, so a model that takes both is used even for big moves and lip sync.
   */
  firstLast?: boolean
}

/**
 * The video model and path for a shot. Consistency first: a shot that carries on from the one before starts on its
 * last frame; a shot with characters or a known place is painted as a keyframe from their sheets — the framing exactly
 * as planned — and animated, unless its camera travels far around the subject (orbit, crane, drone), where a
 * reference-to-video model keeps identities from every side. Lip sync needs a model that follows a guide track. The
 * Director's own pick (locked) wins while it can run.
 */
export function pickModel(shot: Shot, ctx: PickContext): ShotModel | undefined {
  // The Director's own pick stays while its recipe is listed at all — a model that's briefly unavailable (a linked PC
  // not back yet, files being moved) never undoes it.
  if (shot.model?.locked && ctx.models.some((m) => m.id === shot.model!.recipeId)) return shot.model
  const ok = ctx.models.filter((m) => m.available)
  if (!ok.length) return undefined
  const needsSync = !!shot.lipSync && ((shot.lines ?? []).some((l) => !l.thought) || shot.lines === undefined)
  const fits = (m: VideoCaps): boolean => (!needsSync || m.lipSync)
  const prefer = ctx.prefer ? ok.find((m) => m.id === ctx.prefer && fits(m)) : undefined
  const firstFrame = (list: VideoCaps[]): VideoCaps | undefined => list.find((m) => m.firstFrame && fits(m) && m.refs === 0) ?? list.find((m) => m.firstFrame && fits(m))
  const refModel = ok.find((m) => m.refs > 0 && fits(m))
  const sync = needsSync ? ' Lips follow the spoken guide.' : ''
  const pick = (m: VideoCaps | undefined, path: ShotPath, reason: string): ShotModel | undefined => (m ? { recipeId: m.id, path, reason: reason + sync } : undefined)
  if (shot.continuity === 'continue' && ctx.prevClip) {
    const m = prefer?.firstFrame ? prefer : firstFrame(ok)
    if (m) return pick(m, 'continue', `${m.name} carries on from the last frame of the shot before — one continuous take.`)
  }
  // The user's own clip to follow: a model that takes a reference video, with the sheets alongside.
  if (ctx.refVideo) {
    const m = (prefer?.refVideo ? prefer : undefined) ?? ok.find((x) => x.refVideo && fits(x))
    if (m) return pick(m, 'reference', `${m.name} follows the motion and camera of your reference clip, with the sheets as references.`)
  }
  const big = MOVES[shot.camera.move]?.big
  // First frame → last frame: the keyframe and a last frame edited from it pin the look at both ends of the take —
  // steadier than references, which drift in style (seen on anime: washed-out, semi-3D) — unless the production asked
  // for another model.
  const both = ctx.firstLast && ctx.canPaint ? (prefer?.firstFrame && prefer.lastFrame ? prefer : !prefer ? ok.find((m) => m.firstFrame && m.lastFrame && fits(m)) : undefined) : undefined
  if (both && (ctx.refs || ctx.place || needsSync || big)) return pick(both, 'keyframe', `A keyframe painted from the ${[ctx.refs ? 'character sheets' : '', ctx.place ? 'location sheet' : ''].filter(Boolean).join(' and ') || 'production’s look'} and a last frame made from it hold everyone on-model at both ends of the take; ${both.name} animates between them.`)
  if ((ctx.refs || ctx.place) && big && ctx.refModelReady && refModel && (!prefer || prefer.refs > 0)) {
    return pick(prefer ?? refModel, 'reference', `${(prefer ?? refModel).name} with the sheets as references: the ${MOVES[shot.camera.move].label.toLowerCase()} shows them from new sides, which references keep on-model better than one keyframe.`)
  }
  // Lip sync with people in it: the reference model gets their sheets with the keyframe as its first frame, so the
  // singer stays on-model while their mouth moves through every word of the guide.
  if (ctx.refs && needsSync && ctx.refModelReady && refModel && (!prefer || prefer.refs > 0)) {
    return pick(prefer ?? refModel, 'reference', `${(prefer ?? refModel).name} starts on a keyframe painted from the sheets and keeps the sheets as references, so the face stays on-model while the lips move.`)
  }
  if (ctx.canPaint) {
    const m = prefer?.firstFrame ? prefer : firstFrame(ok)
    if (m) return pick(m, 'keyframe', ctx.refs || ctx.place ? `A keyframe painted from the ${[ctx.refs ? 'character sheets' : '', ctx.place ? 'location sheet' : ''].filter(Boolean).join(' and ')} locks the framing and everyone's look; ${m.name} animates it.` : `A keyframe in the production's look sets the framing; ${m.name} animates it.`)
  }
  if (ctx.refs && refModel) return pick(refModel, 'reference', `${refModel.name} straight from the references (no image model to paint a keyframe).`)
  const m = prefer ?? ok.find(fits) ?? ok[0]
  return pick(m, 'text', `${m.name} from the shot description alone.`)
}

// ─── Continuity checks ───────────────────────────────────────────────────────

export interface CheckContext {
  /** Names of people with a voice of their own (lip sync needs one). */
  voiced?: (name: string, characterId?: string) => boolean
  /** The song is split into stems (sung lip sync needs the vocals). */
  vocals?: boolean
}

/**
 * What a script supervisor would flag, per shot id, plus notes on the whole cut. Rules: a scene opens wide enough to
 * say where we are (kinds that establish); consecutive shots of the same people change size by two steps or the angle
 * (else it's a jump cut); people keep their side of the 180° line within a scene unless the camera visibly travels
 * across it; a single in a dialogue scene looks toward the others; three same-size shots in a row go flat; the lens
 * suits the framing; lip sync has something to sync to; the cut is near the target runtime.
 */
export function checkShots(prod: Production, ctx: CheckContext = {}): { shots: Record<string, string[]>; overall: string[] } {
  const kind = PRODUCTION_KINDS[prod.kind]
  const out: Record<string, string[]> = {}
  const add = (id: string, note: string): void => {
    ;(out[id] ??= []).push(note)
  }
  const sceneOf = new Map(prod.scenes.map((s) => [s.id, s]))
  let prev: Shot | undefined
  let sameSize = 1
  // Each scene's sides: who was seen left / right of whom, from the first shot that showed them together.
  const sides = new Map<string, Map<string, 'left' | 'right'>>()
  for (const shot of prod.shots) {
    const scene = sceneOf.get(shot.sceneId)
    const firstInScene = !prev || prev.sceneId !== shot.sceneId
    const c = shot.camera
    if (firstInScene && kind.establish && scene && !['ews', 'ws', 'full'].includes(c.size) && shot.continuity !== 'continue') add(shot.id, `Opens "${scene.title}" on a ${SIZES[c.size].label.toLowerCase()} — an establishing wide shot first tells the audience where we are.`)
    if (!firstInScene && prev && shot.continuity !== 'continue') {
      const samePeople = shot.people.length > 0 && names(shot).join('|') === names(prev).join('|')
      const step = Math.abs(SIZE_ORDER.indexOf(c.size) - SIZE_ORDER.indexOf(prev.camera.size))
      if (samePeople && step < 2 && c.angle === prev.camera.angle && c.move === 'static' && prev.camera.move === 'static') add(shot.id, `Jump cut: the same people at nearly the same size (${SIZES[prev.camera.size].short} → ${SIZES[c.size].short}) and angle as the shot before — change the size by two steps or the angle by 30° or more.`)
    }
    sameSize = prev && prev.camera.size === c.size ? sameSize + 1 : 1
    if (sameSize === 3) add(shot.id, `Third ${SIZES[c.size].label.toLowerCase()} in a row — vary the framing to keep the cut alive.`)
    // The 180° line.
    if (scene && shot.people.length >= 2) {
      const map = sides.get(scene.id) ?? new Map<string, 'left' | 'right'>()
      sides.set(scene.id, map)
      const ordered = [...shot.people].filter((p) => p.side !== 'center').sort((a, b) => (a.side === 'left' ? -1 : 1) - (b.side === 'left' ? -1 : 1))
      const axis = scene.axis
      for (const p of ordered) {
        const want = axis?.left?.includes(p.name) ? 'left' : axis?.right?.includes(p.name) ? 'right' : map.get(p.name)
        if (want && want !== p.side && !MOVES[c.move]?.crosses && c.angle !== 'pov') add(shot.id, `Crosses the 180° line: ${p.name} was screen-${want} in this scene and is screen-${p.side} here — keep them ${want}, or show the camera travel across (tracking / orbit) first.`)
        else if (!want && p.side !== 'center') map.set(p.name, p.side as 'left' | 'right')
      }
    }
    // Eyelines: a single in a scene with others looks toward where they stand.
    if (scene && shot.people.length === 1) {
      const p = shot.people[0]
      const map = sides.get(scene.id)
      const side = scene.axis?.left?.includes(p.name) ? 'left' : scene.axis?.right?.includes(p.name) ? 'right' : map?.get(p.name)
      const others = map ? [...map.entries()].filter(([n]) => n !== p.name) : []
      if (side && others.length && (shot.lines?.length ?? 0) > 0) {
        const away = side === 'left' ? p.facing === 'left' || p.facing === 'three-quarter-left' : p.facing === 'right' || p.facing === 'three-quarter-right'
        if (away) add(shot.id, `${p.name} stands screen-${side} of ${others[0][0]} but faces ${p.facing.replace('-', ' ')} — their eyeline points away from who they're talking to.`)
      }
    }
    // Lens against framing.
    if ((c.size === 'ecu' || c.size === 'cu') && c.lens < 28 && shot.people.length) add(shot.id, `A ${c.lens}mm lens this close distorts faces — ${SIZES[c.size].lens[0]}–${SIZES[c.size].lens[1]}mm flatters them (unless the distortion is the point).`)
    if ((c.size === 'ews' || c.size === 'ws') && c.lens > 85) add(shot.id, `A ${c.lens}mm lens on a ${SIZES[c.size].label.toLowerCase()} flattens the space — fine for compression, but ${SIZES[c.size].lens[0]}–${SIZES[c.size].lens[1]}mm is usual.`)
    if (c.angle === 'dutch' && prev?.camera.angle === 'dutch') add(shot.id, 'Two dutch angles in a row lose their unease — save it for the moment that needs it.')
    // Lip sync.
    if (shot.lipSync) {
      const spoken = (shot.lines ?? []).filter((l) => !l.thought)
      if (!spoken.length && !(prod.kind === 'music-video' && prod.songId)) add(shot.id, 'Lip sync is on but nobody speaks or sings in it.')
      if (spoken.some((l) => l.sung) && !ctx.vocals) add(shot.id, 'Sung lip sync follows the song’s vocals — split the song into stems first (the Director does it when it renders).')
      for (const l of spoken) if (!l.sung && ctx.voiced && !ctx.voiced(l.speaker, l.characterId)) add(shot.id, `${l.speaker} has no voice yet — give them one (their character's voice) or the line is read by a stand-in.`)
    }
    if (shot.continuity === 'continue' && firstInScene) add(shot.id, 'Continues from the shot before, but that one is in another scene.')
    prev = shot
  }
  const overall: string[] = []
  const { total } = layout(prod.shots)
  if (prod.target > 0 && prod.shots.length && Math.abs(total - prod.target) > prod.target * 0.1) overall.push(`Runs ${clock(total)} against a target of ${clock(prod.target)} (${total > prod.target ? '+' : '−'}${clock(Math.abs(total - prod.target))}).`)
  if (prod.shots.length) {
    const asl = total / prod.shots.length
    if (asl > kind.asl * 1.8) overall.push(`Average shot ${asl.toFixed(1)} s — slow for a ${kind.label.toLowerCase()} (about ${kind.asl} s is usual).`)
    if (asl < kind.asl * 0.45) overall.push(`Average shot ${asl.toFixed(1)} s — frantic for a ${kind.label.toLowerCase()} (about ${kind.asl} s is usual).`)
  }
  return { shots: out, overall }
}

const names = (s: Shot): string[] => s.people.map((p) => p.name.toLowerCase()).sort()
