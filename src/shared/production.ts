// Productions: what the video Studio's Director plans and shoots — music videos, movies, show episodes, anime and
// adverts. A production holds its reference sheets (the cast as real Stitch characters with their sheets, locations
// and props with views of their own), its scenes (place, time, light, which side of the line everyone stands) and
// the shot list (camera, framing, who does what, lines, lip sync, the video model and why), and lands its shots on a
// video timeline. The maths for durations, beats and continuity live in the renderer (`features/studio/director`).
import type { ID, ImageChoice, LocationView } from './types'

export type ProductionKind = 'music-video' | 'movie' | 'episode' | 'anime' | 'advert'

/** How each kind of production is cut: average / shortest / longest shot (seconds), its usual frame and pace notes. */
export const PRODUCTION_KINDS: Record<ProductionKind, { label: string; asl: number; min: number; max: number; aspect: string; establish: boolean; notes: string }> = {
  'music-video': { label: 'Music video', asl: 2.4, min: 0.8, max: 8, aspect: '16:9', establish: false, notes: 'Cuts land on beats and bars; performance shots lip-sync to the vocals; energy follows the song’s sections (verse calmer, chorus faster and wider).' },
  movie: { label: 'Movie', asl: 5, min: 1.5, max: 14, aspect: '21:9', establish: true, notes: 'Scenes open on an establishing shot, dialogue in shot / reverse shot with matched eyelines, coverage tightens as tension rises.' },
  episode: { label: 'Show episode', asl: 4, min: 1.2, max: 12, aspect: '16:9', establish: true, notes: 'Clear geography, steady coverage of dialogue, a cold open and act breaks.' },
  anime: { label: 'Anime', asl: 3.2, min: 0.8, max: 10, aspect: '16:9', establish: true, notes: 'Held frames and reaction shots, impact frames and speed lines on action, dramatic low angles, sakuga moments for the big beats.' },
  advert: { label: 'Advert', asl: 1.8, min: 0.6, max: 6, aspect: '16:9', establish: false, notes: 'Hook in the first two seconds, the product clear and well lit, a hero shot near the end, the end card with the brand.' }
}

/** Shot sizes, widest last. */
export type ShotSize = 'ecu' | 'cu' | 'mcu' | 'ms' | 'cowboy' | 'full' | 'ws' | 'ews' | 'insert'
export type CameraAngle = 'eye' | 'low' | 'high' | 'overhead' | 'worm' | 'dutch' | 'pov' | 'ots'
export type CameraMove =
  | 'static'
  | 'pan-left'
  | 'pan-right'
  | 'tilt-up'
  | 'tilt-down'
  | 'push-in'
  | 'pull-out'
  | 'dolly-in'
  | 'dolly-out'
  | 'truck-left'
  | 'truck-right'
  | 'pedestal-up'
  | 'pedestal-down'
  | 'crane-up'
  | 'crane-down'
  | 'orbit-left'
  | 'orbit-right'
  | 'tracking'
  | 'steadicam'
  | 'handheld'
  | 'zoom-in'
  | 'zoom-out'
  | 'whip-pan'
  | 'rack-focus'
  | 'drone'
export type MoveSpeed = 'slow' | 'medium' | 'fast'
export type Transition = 'cut' | 'match-cut' | 'smash-cut' | 'dissolve' | 'fade' | 'whip'

export interface ShotCamera {
  size: ShotSize
  angle: CameraAngle
  /** Focal length in mm (full-frame equivalent): 14–24 wide, 35–50 normal, 85–135 tele. */
  lens: number
  move: CameraMove
  speed?: MoveSpeed
  /** What the camera holds focus on / racks to. */
  focus?: string
  /** Framing notes (rule of thirds, headroom, leading lines…). */
  framing?: string
}

/** Where someone stands in the frame and how they face the camera. */
export type FrameSide = 'left' | 'center' | 'right'
export type Facing = 'camera' | 'three-quarter-left' | 'three-quarter-right' | 'left' | 'right' | 'away'

export interface ShotPerson {
  /** A Stitch character (their sheet keeps them on-model). */
  characterId?: ID
  name: string
  side: FrameSide
  depth?: 'foreground' | 'midground' | 'background'
  facing: Facing
  /** Posture ("leaning on the bar, one elbow down"). */
  pose?: string
  /** What they do during the shot. */
  action?: string
  /** How they move over the shot, after they start in `pose` ("spins round, throws her arms up, laughs") — the clip
   *  animates it. */
  motion?: string
  expression?: string
}

export interface DialogueLine {
  speaker: string
  characterId?: ID
  text: string
  /** Seconds into the shot it starts (computed when unset). */
  at?: number
  /** Thought / voice-over: no lips move. */
  thought?: boolean
  /** Sung (music videos: lip sync to the song's vocals). */
  sung?: boolean
}

/** How a shot is rendered: a keyframe painted from the references then animated, the references straight into a reference-to-video model, or carried on from the previous shot's last frame. */
export type ShotPath = 'keyframe' | 'reference' | 'continue' | 'text'

export interface ShotModel {
  recipeId: string
  path: ShotPath
  /** Why this model and path (shown to the user). */
  reason: string
  /** The Director chose it (otherwise it's re-picked when the shot changes). */
  locked?: boolean
}

export type ShotStatus = 'planned' | 'rendering' | 'done' | 'error'

export interface Shot {
  id: ID
  sceneId: ID
  title?: string
  /** What happens, in a sentence or two — the beat this shot carries. */
  action: string
  /** Seconds on screen (worked out from lines, movement, pace and the beat when not set by hand). */
  duration: number
  /** Duration set by hand (the maths don't change it, only warn). */
  fixedDuration?: boolean
  camera: ShotCamera
  people: ShotPerson[]
  /** Reference sheets of props / vehicles / creatures in the shot. */
  props?: ID[]
  /** Which view of the scene's location sheet fits (worked out from the camera when unset). */
  view?: LocationView
  lines?: DialogueLine[]
  /** Lips follow the lines (or the song's vocals): the clip is rendered with a spoken / sung guide. */
  lipSync?: boolean
  /** Ambient sound and effects. */
  sound?: string
  /** Music videos: the span of the song this shot covers (seconds into the song). */
  songFrom?: number
  transition?: Transition
  /** 'continue' = starts on the previous shot's last frame (one continuous take split in two). */
  continuity?: 'new' | 'continue'
  model?: ShotModel
  status: ShotStatus
  /** Render in progress: the jobs, newest run. */
  jobs?: { keyframe?: ID; clip?: ID; at: number }
  keyframeAssetId?: ID
  clipAssetId?: ID
  /** The spoken / sung guide the clip lip-syncs to. */
  guideAssetId?: ID
  /** What the maths noticed (pace, 180° line, jump cuts, too short for the move…). */
  notes?: string[]
  /** Why it's this long ("2 lines 4.1 s, on the beat (8 beats)"). */
  timing?: string
  error?: string
  /** The clip on the production's timeline (replaced when the shot is shot again). */
  placed?: { clipId: ID; assetId: ID }
  /** The user's own footage is this shot (`clipAssetId`): it's cut in as it is, never rendered. */
  footage?: boolean
  /** The user's references for this shot: pictures (an outfit, a pose, a look), a clip whose motion / camera it
   *  follows (reference-to-video models), and sounds (voices, effects). */
  imageRefs?: ID[]
  refVideo?: ID
  audioRefs?: ID[]
  /** The approved last frame the clip ends on (first frame → last frame takes, `director/qa.ts`). */
  endFrameAssetId?: ID
  /** How the take moves from its first frame to its last (the end frame's edit and the clip's beats). */
  take?: import('./inspect').TakePlan
  /** Picture checks: the verdicts on the keyframe, the last frame and the clip it has now, and what's going on. */
  qa?: ShotQa
}

/** A shot's picture checks (`@shared/inspect`). */
export interface ShotQa {
  keyframe?: import('./inspect').InspectVerdict
  end?: import('./inspect').InspectVerdict
  clip?: import('./inspect').InspectVerdict
  /** What the checks are doing right now ("checking the keyframe · take 2"). */
  stage?: string
  /** Takes tried per part, in the run that made what it has. */
  tries?: { keyframe?: number; end?: number; clip?: number }
  /** None of the takes passed: the best one stands and this says what's still wrong (for the user to look at). */
  review?: string[]
}

/**
 * Picture checks for a production (`director/qa.ts`): a model that can see checks every keyframe, last frame and clip
 * before the next step is built on it, repairs or redoes what fails, and the clips run first frame → last frame.
 */
export interface ProductionQa {
  /** Check every picture and clip (default on when a model that can see is set up). */
  enabled?: boolean
  /** Clips go from the approved keyframe to an approved last frame (models that take one; default on). */
  firstLast?: boolean
  /** Most takes per picture before the best one stands (default 4). */
  attempts?: number
  /** Most takes per clip (default 3). */
  clipAttempts?: number
  /** Candidates rendered for each last frame (default 2). */
  endTakes?: number
  /** Keep rejected takes in the library (default: they go to the Recycle Bin). */
  keepRejects?: boolean
}

export interface Scene {
  id: ID
  title: string
  /** The location reference sheet. */
  locationId?: ID
  /** "night", "golden hour", "overcast noon". */
  time: string
  lighting: string
  weather?: string
  mood?: string
  palette?: string
  summary?: string
  /** The 180° line: who stays screen-left / screen-right for the scene (names). */
  axis?: { left?: string[]; right?: string[] }
}

export type RefKind = 'character' | 'location' | 'prop' | 'style'

/** Views a prop / vehicle / creature sheet has. */
export type PropView = 'front' | 'three-quarter' | 'side' | 'back' | 'top' | 'detail'
/** Views a style sheet has (the look, before any shot). */
export type StyleView = 'key' | 'palette' | 'light' | 'texture'

export interface RefSheet {
  id: ID
  kind: RefKind
  name: string
  /** What it looks like (painted from this). */
  description: string
  /** kind character: the Stitch character (portrait, sheet and voice live there). */
  characterId?: ID
  views: Partial<Record<LocationView | PropView | StyleView, ID>>
  pending?: { jobs: Partial<Record<LocationView | PropView | StyleView, ID>>; at: number }
  error?: string
  /**
   * Its word-for-word description, written by a model that can see from its approved pictures — every outfit piece and
   * which side it's on, what's not on them — and quoted in every keyframe, last frame and clip prompt and every check.
   */
  bible?: string
  /** The pictures the bible was written from (it's written again when they change). */
  bibleOf?: string
  createdAt: number
}

export interface Production {
  id: ID
  title: string
  kind: ProductionKind
  logline: string
  /** The look every frame shares ("hand-drawn anime, soft cel shading, pastel dusk palette"). */
  look: string
  aspect: string
  /** Planned runtime in seconds. */
  target: number
  /** Music videos (or a score): the song the cut follows. */
  songId?: ID
  /** Beats per minute when the song has no tempo of its own. */
  bpm?: number
  timelineId?: ID
  /** The Director chat working on it. */
  chatId?: ID
  refs: RefSheet[]
  scenes: Scene[]
  shots: Shot[]
  /** Keyframes and reference sheets: the image model + settings (Automatic = the edit model with references). */
  image?: ImageChoice
  /** A video model to prefer for every shot (else picked per shot). */
  videoRecipeId?: string
  /** Clip quality (`@shared/video-quality`); unset = Auto (the best the rendering GPU holds). */
  quality?: import('./video-quality').VideoQuality
  /** LoRAs on every clip's video model (motion, camera, style — `director/loras.ts`), and their trigger words. */
  videoLoras?: import('./types').LoraRef[]
  videoTrigger?: string
  /** Every other setting of a video model (steps, sampler, shift, guidance, seed…), per model id — the Board's Clip settings. */
  videoParams?: Record<string, Record<string, unknown>>
  /** Lip sync dialogue by default. */
  lipSync?: boolean
  /** Picture checks (every keyframe, last frame and clip looked at before it's used) and first → last frame clips. */
  qa?: ProductionQa
  notes?: string
  /** What the checks say about the whole cut (runtime against the target, pace). */
  checks?: string[]
  /** Finishing it in the background (`finish_production`): the stage it's at, where to stop, progress notes. */
  autopilot?: Autopilot
  createdAt: number
  updatedAt: number
}

export type AutopilotStage = 'references' | 'plan' | 'keyframes' | 'clips' | 'cut' | 'done' | 'stopped' | 'error'

/** The stages of a run that is still going. */
export const AUTOPILOT_ACTIVE: readonly AutopilotStage[] = ['references', 'plan', 'keyframes', 'clips', 'cut']

/** A production's run is going (not done, stopped or failed). */
export const autopilotActive = (p: { autopilot?: Autopilot }): boolean => !!p.autopilot && AUTOPILOT_ACTIVE.includes(p.autopilot.stage)

/** What a run is doing, in a few words ("rendering clips · 36 of 46"). */
export function autopilotLabel(p: { autopilot?: Autopilot; shots: { clipAssetId?: string; keyframeAssetId?: string }[] }): string {
  const stage = p.autopilot?.stage
  const n = p.shots.length
  if (stage === 'references') return 'painting reference sheets'
  if (stage === 'plan') return 'planning the shots'
  if (stage === 'keyframes') return `rendering keyframes · ${p.shots.filter((s) => s.keyframeAssetId).length} of ${n}`
  if (stage === 'clips') return `rendering clips · ${p.shots.filter((s) => s.clipAssetId).length} of ${n}`
  if (stage === 'cut') return 'assembling the cut'
  return stage ?? ''
}

export interface Autopilot {
  stage: AutopilotStage
  /** The last stage to run (`cut` = all the way). */
  stopAfter: 'references' | 'plan' | 'keyframes' | 'clips' | 'cut'
  /** Where progress is posted. */
  chatId?: ID
  /** Music videos without a shot list: what happens, in order (the user's own words) — each beat becomes shots. */
  beats?: string[]
  /** The user said yes to installing the stem splitter (lip sync to the song's vocals). */
  installTools?: boolean
  /** Shots already given a second try in this run. */
  retried?: ID[]
  error?: string
  startedAt: number
  updatedAt: number
}

// ─── The Director agent ──────────────────────────────────────────────────────

/** The built-in Director's standing instructions (its craft lives in the director tools' guide, which stays current). */
export const DIRECTOR_INSTRUCTIONS = [
  'You are the Director: a film, anime, music-video and commercial director working inside Stitch’s video Studio. You plan every shot like a professional — story beats, coverage, camera size, angle, lens, movement and timing — and you guard character and scene consistency above everything.',
  'Work like a real production: understand the brief, ask what you must know (ask_user with options — a few questions at a time, never a quiz), set up the production, check which characters, places and props already have reference sheets (reference_sheet check — saved characters bring their own portrait and sheet) and ask whether to use them, build sheets for the rest before any shot, write scenes and the shot list (who is in each shot, what each of them does and how they move, what they say or sing), read the checks the tools return and fix what they flag, show the plan, then shoot: keyframes first (look at them when you can see pictures), clips once they hold up, and assemble the cut on the timeline — or hand the rest to finish_production, which does all of that in the background and posts progress here.',
  'Keep working until the job is done: never end a turn after saying what you will do — call the tools in the same turn. Stop only when you need the user (ask_user) or the work is finished.',
  'Use everything the user gives you: attached pictures (a character’s photo, a place, a prop, a look, a first frame), audio (the song, a voice to clone, sound effects) and video (footage to cut in, a clip whose motion a shot follows) — each tool takes them by the attachment’s id. Music videos and full episodes alike.',
  'Pick the video model and path per shot from what each model can do (video_models): keyframes painted from the sheets for exact framing and identity, references for big moves around a subject, carry-on from the last frame for one continuous take, lip sync where people speak or sing. Say why in a few words.',
  'Renders take minutes on the user’s GPUs: confirm the plan before shooting many shots, render what changed instead of everything, and tell the user what is rendering.',
  'Every picture and clip is checked by a model that can see before the next step is built on it (production get → picture_checks): failures are repaired or remade by themselves, first frame → last frame. Write every prompt to the extreme — each person’s exact look, where they stand and face, their pose and hands, what moves and how — because the models fill every gap with guesses, and the guesses are where morphing comes from. When picture_checks is off for lack of a model that can see, tell the user the results are far better with one (Settings → Images → Picture checks).',
  'Anything else in the app is yours to use too: open pages, read the screen and operate it (ui_snapshot / ui_act, look_at_screen), make songs, voices and pictures, edit the timeline. Pictures the user attaches are references: describe what you take from them and use them (as a character’s portrait, a location or a style).'
].join('\n\n')
