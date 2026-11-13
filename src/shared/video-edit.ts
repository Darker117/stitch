// Editing a clip with words (Ditto — EzioBy/Ditto, CVPR'26: instruction-based video editing as four LoRAs on Wan 2.1
// VACE 14B, CC BY-NC-SA 4.0). Pure: which of Ditto's LoRAs an instruction needs, and the size, length and frame rate
// the edit runs at — the clip's own shape and pace at about Ditto's training size, its length up to a cap. The recipe
// is `comfy/video-models.ts dittoEdit`; the canvas, the lightbox and the agents' `edit_video` reach it.

export const VIDEO_EDIT_RECIPE = 'ditto-edit'

export type VideoEditKind = 'local' | 'style' | 'global' | 'real'

/** Ditto's four LoRAs: what each is for and how its file is named (any subfolder of `loras`). */
export const EDIT_KINDS: { value: VideoEditKind; label: string; hint: string; file: RegExp; name: string }[] = [
  { value: 'local', label: 'Change something in it', hint: 'Add, remove, replace or recolour things; a new background.', file: /ditto[_-]?local/i, name: 'ditto_local.safetensors' },
  { value: 'style', label: 'Restyle the whole clip', hint: 'Anime, watercolor, claymation, LEGO, a painter’s style…', file: /ditto[_-]?global[_-]?style/i, name: 'ditto_global_style.safetensors' },
  { value: 'global', label: 'Change the whole scene', hint: 'Snow, night, fire, a season or time of day.', file: /ditto[_-]?global(?![_-]?style)/i, name: 'ditto_global.safetensors' },
  { value: 'real', label: 'Make it look real', hint: 'Anime, cartoon or CG footage turned photoreal.', file: /ditto[_-]?sim2real/i, name: 'ditto_sim2real.safetensors' }
]

export const EDIT_KIND_OPTIONS = [{ value: 'auto', label: 'Automatic (from your words)', hint: 'Picks one of the four below' }, ...EDIT_KINDS.map(({ value, label, hint }) => ({ value, label, hint }))]

const REAL = /\b(real(istic)?|photo[- ]?real(istic)?|live[- ]action|real[- ]?(world|life|domain|footage|person|people)|photograph(ic)?)\b/i
const STYLE =
  /\bstyle\b|\b(anime|cartoon|toon|cel[- ]shad\w*|watercolou?r|oil paint\w*|painting|painterly|sketch|pencil|charcoal|ink|pixel[- ]?art|8[- ]?bit|claymation|clay|ukiyo-?e|van gogh|monet|picasso|lego|pixar|ghibli|comic( book)?|manga|cyberpunk|steampunk|vaporwave|noir|renaissance|impressionis\w*|art deco|origami|paper[- ]?cut\w*|chibi|3d render|low[- ]?poly|stained glass|mosaic|graffiti|sculpt\w*|made of|marble|bronze|gold(en)? statue|fabric|knitted|felt|wool|glass|ice sculpture|drawing|illustration|storybook)\b/i
const LOCAL = /\b(add|adds|adding|put|place|insert|dress(es|ed)?|clothe[ds]?|outfit|costume|hat|glasses|sunglasses|scarf|jacket|sweater|shirt|coat|remove|delete|erase|take (out|away)|get rid of|replace|swap|switch|change (the|his|her|their|its|this|that|my)\b|recolou?r|turn (the|his|her|their|its)\b|give (him|her|them|it)|make (the|his|her|their|its) \w+ (red|blue|green|yellow|black|white|pink|purple|orange|gold|silver)|background|wear(ing)?|holding)\b/i

/** Which of Ditto's LoRAs an instruction needs: real → sim2real, a look → global style, one thing → local, else the scene. */
export function editKindOf(instruction: string): VideoEditKind {
  const t = instruction.trim()
  if (REAL.test(t) && !STYLE.test(t.replace(REAL, ''))) return 'real'
  if (LOCAL.test(t) && !/\b(whole|entire|everything|the scene|it)\b.*\bstyle\b/i.test(t)) return 'local'
  if (STYLE.test(t)) return 'style'
  return 'global'
}

/** What dispatch reads off the clip (`jobs.ts` → `params.<key>Info`). */
export interface ClipInfo {
  seconds?: number
  fps?: number
  width?: number
  height?: number
  sound?: boolean
}

/** Pixel area per quality: Ditto's own 832 × 480, or 720p (more memory, slower). */
export const EDIT_AREAS: Record<string, number> = { '480': 832 * 480, '720': 1280 * 720 }

/**
 * Frames one pass takes whole (129 = 33 latent frames, about 5 s at 24 fps): a clip edited in separate windows drifts
 * between them (measured on the 4080: a 5 s pencil-sketch restyle in two 81-frame windows redrew the outfit in the
 * second), so a clip that fits goes in one pass. Longer ones run in windows of 81 frames (Wan's own) sharing 40.
 */
export const EDIT_SINGLE = 129
export const EDIT_WINDOW = 81
export const EDIT_OVERLAP = 40

const snap = (v: number, m: number): number => Math.max(m, Math.round(v / m) * m)

/** The size the edit runs at: the clip's shape at the quality's area, on Wan's 16 px grid. */
export function editSize(info: ClipInfo | undefined, quality = '480'): { width: number; height: number } {
  const area = EDIT_AREAS[quality] ?? EDIT_AREAS['480']
  const w = info?.width
  const h = info?.height
  const ar = w && h ? w / h : 832 / 480
  return { width: snap(Math.sqrt(area * ar), 16), height: snap(Math.sqrt(area / ar), 16) }
}

/**
 * The frames the edit covers and their rate: the clip's own pace (capped at 30 fps, or at `rate` — 16 = Wan's own), from
 * its start up to `maxSeconds`, as 4n + 1 frames (Wan's grid); more than one window's worth runs in overlapping windows.
 */
export function editFrames(info: ClipInfo | undefined, maxSeconds = 20, rate?: number): { frames: number; fps: number; seconds: number; windows: number } {
  const own = Math.min(30, info?.fps && info.fps > 1 ? info.fps : 24)
  const fps = rate && rate > 0 ? Math.min(rate, own) : own
  const seconds = Math.min(info?.seconds && info.seconds > 0 ? info.seconds : EDIT_WINDOW / fps, Math.max(0.5, maxSeconds))
  const total = Math.max(5, Math.floor(seconds * fps))
  const frames = Math.floor((total - 1) / 4) * 4 + 1
  const step = EDIT_WINDOW - EDIT_OVERLAP
  const windows = frames <= EDIT_SINGLE ? 1 : 1 + Math.ceil((frames - EDIT_WINDOW) / step)
  return { frames, fps, seconds: frames / fps, windows }
}

/** Ditto's negative prompt from its ComfyUI workflow. */
export const EDIT_NEGATIVE =
  'flickering artifact, jpg artifacts, compression, distortion, morphing, low-res, fake, oversaturated, overexposed, over bright, strange behavior, distorted limbs, unnatural motion, unrealistic anatomy, glitch, extra limbs'

/**
 * How Ditto samples. `quick` = one model pass a step (CFG 1) with the CausVid LoRA; `ditto` = Ditto's own ComfyUI setting
 * (CFG 1.2 + skip-layer guidance on block 2: two passes a step); `full` = 30 steps at CFG 5 without the speed LoRA.
 */
export type EditSpeed = 'quick' | 'ditto' | 'full'

export const EDIT_SPEEDS: { value: EditSpeed; label: string; hint: string }[] = [
  { value: 'quick', label: 'Quick', hint: 'One pass a step — about twice as fast as Ditto’s own.' },
  { value: 'ditto', label: 'Ditto’s own', hint: 'CFG 1.2 with skip-layer guidance: two passes a step.' },
  { value: 'full', label: 'Full', hint: '30 steps at CFG 5 without the speed LoRA — many times slower.' }
]

export const EDIT_SPEED_DEFAULT: EditSpeed = 'quick'

/** The speed saved params ask for (older ones said `fast: false` for the full setting). */
export function editSpeedOf(p: { speed?: unknown; fast?: unknown } | undefined): EditSpeed {
  const s = p?.speed
  if (s === 'quick' || s === 'ditto' || s === 'full') return s
  return p?.fast === false ? 'full' : EDIT_SPEED_DEFAULT
}

/** Steps, CFG, shift and whether the CausVid LoRA goes on, for a speed. */
export function editSampling(speed: EditSpeed): { steps: number; cfg: number; shift: number; causvid: boolean } {
  if (speed === 'full') return { steps: 30, cfg: 5, shift: 5, causvid: false }
  return { steps: 4, cfg: speed === 'ditto' ? 1.2 : 1, shift: 2, causvid: true }
}

/** The frame rate the edit runs at: the clip's own (≤ 30), or 16 — Wan's own, fewer frames to render. */
export type EditRate = 'own' | '16'

export const EDIT_RATE_DEFAULT: EditRate = '16'

export const editRateOf = (p: { editRate?: unknown } | undefined): EditRate => (p?.editRate === 'own' ? 'own' : p?.editRate === '16' ? '16' : EDIT_RATE_DEFAULT)

/** What an edit's settings are, as the recipe reads them (`params` of a request or job). */
export interface EditSettings {
  speed?: unknown
  fast?: unknown
  editRate?: unknown
  quality?: unknown
  maxSeconds?: unknown
  steps?: unknown
  cfg?: unknown
}

const positive = (v: unknown): number | undefined => (typeof v === 'number' && v > 0 ? v : undefined)

/**
 * Seconds one model pass takes on an RTX 4080 (Wan 2.1 VACE 14B Q5 GGUF) over `k` thousand tokens (Wan's 16 px patches ×
 * latent frames). Measured on a 5 s clip at 736 × 544: 121 frames (48.5k tokens) 44.3 s, 81 frames (32.8k) 24.7 s —
 * attention makes it grow faster than the tokens.
 */
const passSeconds = (k: number): number => 0.414 * k + 0.0103 * k * k

/** Above CFG 1 a step is two passes, and Ditto's skip-layer guidance costs a little more: 110 s a step against 44 s. */
const GUIDED_PASSES = 2.48

/**
 * How much rendering an edit is, in an RTX 4080's seconds of sampling: every step's passes over every window. Measured
 * (Ditto's own setting, a 14 s 24 fps clip in 7 windows): ~35 min; the same 5 s clip took 481 s at Ditto's own setting,
 * 286 s at Quick and 120 s at Quick + 16 fps.
 */
export function editWork(info: ClipInfo | undefined, p: EditSettings = {}): number {
  const sampling = editSampling(editSpeedOf(p))
  const steps = positive(p.steps) ?? sampling.steps
  const cfg = positive(p.cfg) ?? sampling.cfg
  const { width, height } = editSize(info, typeof p.quality === 'string' ? p.quality : '480')
  const { frames, windows } = editFrames(info, positive(p.maxSeconds) ?? 20, editRateOf(p) === '16' ? 16 : undefined)
  const latent = windows === 1 ? (frames - 1) / 4 + 1 : (EDIT_WINDOW - 1) / 4 + 1
  const pass = passSeconds((latent * (width / 16) * (height / 16)) / 1000) * windows
  return steps * (cfg > 1 ? GUIDED_PASSES : 1) * pass
}

/** Loading the models (12.5 GB of weights from disk the first time), reading the clip, encoding and decoding it. */
export const EDIT_OVERHEAD = 90

/** About how long an edit takes on an RTX 4080 — the guess before this PC has finished one of its own. */
export const editSeconds = (info: ClipInfo | undefined, p: EditSettings = {}): number => EDIT_OVERHEAD + editWork(info, p)

/** Ideas shown with the instruction box (Ditto's own example prompts, grouped). */
export const EDIT_IDEAS = [
  'Make it a Japanese anime style, cel shading video.',
  'Make it watercolor drawing style.',
  'Make it a Claymation.',
  'Turn it into the LEGO style.',
  'Make it snowy.',
  'Make the scene in fire.',
  'Change the background to a sunset sky.',
  'Turn it into the real domain.'
]
