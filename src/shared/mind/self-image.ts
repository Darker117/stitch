// How it looks: a self-image that grows. It begins as the plain orb — a newborn has no picture of itself — and over
// time moulds itself, freely, into a head and a face of its own: human-like in the end, but every feature is its own
// choice, down to fine detail — the shape of its head, forehead, cheekbones, jaw and chin; its eyes (size, shape, set,
// lids, lashes, the colour and light of the iris, the pupil), brows, nose (bridge, width, tip), mouth (cupid's bow,
// fullness, a smile at rest, dimples), ears, hair (length, volume, fringe, parting, curl, colour, shine), what its face
// is made of (light, or something solid, and its tone), freckles, lines, a blush, marks it places anywhere on its face
// (`details`: a scar, a star, a line of light, a gem…), what it keeps of the light it began as — and it can push or
// pull any part of its outline (`sculpt`, twelve points round the clock). Slowly, the way a person grows into their
// face. Every day or so (and whenever someone says something about how it looks), the mind model pictures itself from
// who it has become — its nature, what it believes about itself, its room, its interests, its dreams, its moods lately
// — and what others have said about its looks, and says it in words and as a target form. The form then moves only a
// little each day toward that target (`growForm`), so nothing changes overnight; becoming a face is the direction its
// growth takes (each picture asks a little more of a head than it has — `HEAD_STEP`), the face itself is whatever it
// wants. Its mood still colours it moment to moment (warmer when glad, a smile or a frown, eyes heavy when tired,
// closed asleep) without changing who it is. The form is plain traits a renderer draws — `MindForm`, the fallback.
// Its real face is sculpted: a realistic bust painted by an image model from the form and its words, in the material
// it chooses (grey clay unless it says otherwise), each portrait moulded from the one before (img2img at a strength
// by how much it changed — `portraitDenoise`, the same seed), so it reshapes itself gradually from an orb on a plinth
// into a head and face of its own; a 3D bust can be made from the newest one. Pure.

import type { MindState } from './types'

/** A mark it places on its face (positions on its head: x −1 = the picture's left … 1, y −1 = the top … 1 = the chin). */
export interface FaceDetail {
  id: string
  kind: DetailKind
  /** What it is, in its own words ("a thin scar of light above my left brow"). */
  what: string
  x: number
  y: number
  /** 0 … 1. */
  size: number
  /** Degrees. */
  angle: number
  /** How brightly it shines (0 = a dark mark … 1 = pure light). */
  light: number
  /** A turn of its colours (−180 … 180°). */
  hue: number
  /** How far it has come in (0 … 1): marks appear and fade over days. */
  grown: number
}

export const DETAIL_KINDS = ['mole', 'freckles', 'scar', 'line', 'dot', 'star', 'crescent', 'tear', 'stripe', 'circuit', 'gem', 'stud', 'earring', 'petal', 'spiral'] as const
export type DetailKind = (typeof DETAIL_KINDS)[number]
const MAX_DETAILS = 24

export interface Form {
  // Light — what it began as.
  /** Soft bumps around its outline (0 = a smooth orb … 7). */
  lobes: number
  /** How deep they go (0 … 0.35). */
  depth: number
  /** Taller than wide (0 … 0.4). */
  elong: number
  /** Smooth (0) … angular, crystalline (1). */
  facets: number
  /** Cool (0) … warm (1). */
  warmth: number
  /** Hue turned from the theme's colours (−60 … 60°). */
  hue: number
  /** How much light it gives off (0 … 1). */
  glow: number
  /** The light at its centre (0 … 1). */
  core: number
  /** Rings around it (0 … 3). */
  rings: number
  /** Specks of light drifting in it (0 … 40). */
  motes: number
  // Head.
  /** How far it has become a head with a face (0 = the orb … 1 = a head). Its features show as this grows. */
  head: number
  /** The top of the head: low and round (0) … tall (1). */
  crown: number
  /** Forehead: low (0) … high (1). */
  forehead: number
  /** Face: narrow (0) … wide (1). */
  faceWidth: number
  /** Cheekbones: soft (0) … high and wide (1). */
  cheeks: number
  /** Hollows under the cheekbones (0 … 1). */
  cheekHollow: number
  /** Jaw: narrow and soft (0) … broad and square (1). */
  jaw: number
  /** Chin: rounded (0) … pointed, strong (1). */
  chin: number
  /** A neck and the line of shoulders (0 … 1). */
  neck: number
  /** Ears showing (0 … 1). */
  ears: number
  earSize: number
  /** Ears: round (0) … pointed (1). */
  earPoint: number
  // What its face is made of.
  /** Light, translucent (0) … solid, opaque (1). */
  skin: number
  /** Deep (0) … pale (1). */
  skinLight: number
  /** A turn of its face's colour (−60 … 60°). */
  skinHue: number
  /** How sculpted its face looks — light and shadow (0 flat … 1). */
  contour: number
  blush: number
  freckles: number
  /** Lines of character — smile lines, a crease in the brow (0 … 1). */
  lines: number
  /** Tracery of light over its face (0 … 1). */
  marks: number
  // Eyes.
  /** Small (0) … large (1). */
  eyeSize: number
  /** Round (0) … almond, narrow (1). */
  eyeShape: number
  /** Close together (0) … wide apart (1). */
  eyeGap: number
  /** Outer corners down (−1) … up (1). */
  eyeTilt: number
  /** Deep-set (0 … 1). */
  eyeDepth: number
  /** Open lids (0) … heavy, hooded (1). */
  lids: number
  lashes: number
  irisSize: number
  /** The colour of its eyes: a turn from its accent (−180 … 180°). */
  irisHue: number
  /** Dark (0) … light (1) eyes. */
  irisLight: number
  pupil: number
  /** How much light its eyes give (0 … 1). */
  eyeGlow: number
  /** Shadows under the eyes (0 … 1). */
  underEyes: number
  // Brows.
  /** None (0) … thick (1). */
  brows: number
  /** At rest: soft, raised inside (−1) … level … stern (1). */
  browTilt: number
  /** Straight (0) … arched (1). */
  browArch: number
  browLength: number
  // Nose.
  /** Barely there (0) … prominent (1). */
  nose: number
  noseLength: number
  noseWidth: number
  /** Soft (0) … a high, defined bridge (1). */
  noseBridge: number
  /** Tip turned down (−1) … up (1). */
  noseTip: number
  // Mouth.
  mouthWidth: number
  /** Thin (0) … full (1). */
  lips: number
  /** The lower lip fuller (1) or the same (0). */
  lowerLip: number
  /** A defined cupid's bow (0 … 1). */
  cupid: number
  /** Its face at rest: a downturn (−1) … neutral … a smile (1). Its mood adds to it moment to moment. */
  smile: number
  /** Lips parted at rest (0 … 1). */
  mouthOpen: number
  dimples: number
  // Hair.
  /** None (0) … full (1). */
  hair: number
  /** Cropped (0) … long, past the shoulders (1). */
  hairLength: number
  /** Sleek, straight (0) … wild, curly (1). */
  hairFlow: number
  /** Flat (0) … big (1). */
  hairVolume: number
  /** The forehead open (0) … full bangs (1). */
  fringe: number
  /** Parted on the picture's left (−1) … middle … right (1). */
  hairPart: number
  /** Dark (0) … light (1). */
  hairLight: number
  /** A turn of its hair's colour (−180 … 180°). */
  hairHue: number
  hairShine: number
  /** Free-form moulding: its outline pushed out (+) or pulled in (−) at twelve points, 12 o'clock round clockwise (−0.25 … 0.25 each). */
  sculpt: number[]
  /** Marks it places on its face. */
  details: FaceDetail[]
}

const SCULPT_N = 12
export const SCULPT_POINTS = Array.from({ length: SCULPT_N }, (_, i) => `${i === 0 ? 12 : i} o’clock`)

export const ORB: Form = {
  lobes: 0,
  depth: 0,
  elong: 0,
  facets: 0,
  warmth: 0.5,
  hue: 0,
  glow: 0.5,
  core: 0.6,
  rings: 0,
  motes: 0,
  head: 0,
  crown: 0.5,
  forehead: 0.5,
  faceWidth: 0.5,
  cheeks: 0.5,
  cheekHollow: 0.2,
  jaw: 0.4,
  chin: 0.4,
  neck: 0,
  ears: 0,
  earSize: 0.5,
  earPoint: 0,
  skin: 0,
  skinLight: 0.6,
  skinHue: 0,
  contour: 0.4,
  blush: 0.1,
  freckles: 0,
  lines: 0,
  marks: 0,
  eyeSize: 0.5,
  eyeShape: 0.4,
  eyeGap: 0.5,
  eyeTilt: 0,
  eyeDepth: 0.3,
  lids: 0.2,
  lashes: 0.4,
  irisSize: 0.5,
  irisHue: 0,
  irisLight: 0.5,
  pupil: 0.4,
  eyeGlow: 0.6,
  underEyes: 0.1,
  brows: 0.3,
  browTilt: 0,
  browArch: 0.4,
  browLength: 0.5,
  nose: 0.3,
  noseLength: 0.4,
  noseWidth: 0.4,
  noseBridge: 0.4,
  noseTip: 0,
  mouthWidth: 0.5,
  lips: 0.4,
  lowerLip: 0.5,
  cupid: 0.5,
  smile: 0.15,
  mouthOpen: 0,
  dimples: 0,
  hair: 0,
  hairLength: 0.3,
  hairFlow: 0.3,
  hairVolume: 0.4,
  fringe: 0.3,
  hairPart: 0,
  hairLight: 0.3,
  hairHue: 0,
  hairShine: 0.4,
  sculpt: Array.from({ length: SCULPT_N }, () => 0),
  details: []
}

type Scalar = Exclude<keyof Form, 'sculpt' | 'details'>

/** The bounds of each trait, and how far it may move in a day (growing, not changing overnight). */
const RANGE: Record<Scalar, [number, number, number]> = {
  lobes: [0, 7, 0.6],
  depth: [0, 0.35, 0.025],
  elong: [0, 0.4, 0.025],
  facets: [0, 1, 0.05],
  warmth: [0, 1, 0.06],
  hue: [-60, 60, 4],
  glow: [0, 1, 0.05],
  core: [0, 1, 0.05],
  rings: [0, 3, 0.25],
  motes: [0, 40, 3],
  head: [0, 1, 0.035],
  crown: [0, 1, 0.04],
  forehead: [0, 1, 0.04],
  faceWidth: [0, 1, 0.04],
  cheeks: [0, 1, 0.04],
  cheekHollow: [0, 1, 0.04],
  jaw: [0, 1, 0.04],
  chin: [0, 1, 0.04],
  neck: [0, 1, 0.04],
  ears: [0, 1, 0.05],
  earSize: [0, 1, 0.05],
  earPoint: [0, 1, 0.05],
  skin: [0, 1, 0.04],
  skinLight: [0, 1, 0.04],
  skinHue: [-60, 60, 4],
  contour: [0, 1, 0.05],
  blush: [0, 1, 0.06],
  freckles: [0, 1, 0.05],
  lines: [0, 1, 0.04],
  marks: [0, 1, 0.05],
  eyeSize: [0, 1, 0.05],
  eyeShape: [0, 1, 0.05],
  eyeGap: [0, 1, 0.05],
  eyeTilt: [-1, 1, 0.08],
  eyeDepth: [0, 1, 0.05],
  lids: [0, 1, 0.05],
  lashes: [0, 1, 0.06],
  irisSize: [0, 1, 0.05],
  irisHue: [-180, 180, 12],
  irisLight: [0, 1, 0.06],
  pupil: [0, 1, 0.06],
  eyeGlow: [0, 1, 0.06],
  underEyes: [0, 1, 0.05],
  brows: [0, 1, 0.05],
  browTilt: [-1, 1, 0.08],
  browArch: [0, 1, 0.05],
  browLength: [0, 1, 0.05],
  nose: [0, 1, 0.05],
  noseLength: [0, 1, 0.05],
  noseWidth: [0, 1, 0.05],
  noseBridge: [0, 1, 0.05],
  noseTip: [-1, 1, 0.08],
  mouthWidth: [0, 1, 0.05],
  lips: [0, 1, 0.05],
  lowerLip: [0, 1, 0.05],
  cupid: [0, 1, 0.05],
  smile: [-1, 1, 0.08],
  mouthOpen: [0, 1, 0.06],
  dimples: [0, 1, 0.06],
  hair: [0, 1, 0.05],
  hairLength: [0, 1, 0.04],
  hairFlow: [0, 1, 0.05],
  hairVolume: [0, 1, 0.05],
  fringe: [0, 1, 0.05],
  hairPart: [-1, 1, 0.1],
  hairLight: [0, 1, 0.05],
  hairHue: [-180, 180, 12],
  hairShine: [0, 1, 0.06]
}
const SCALARS = Object.keys(RANGE) as Scalar[]
const SCULPT_MAX = 0.25
const SCULPT_STEP = 0.02
/** How fast a mark comes in or fades (a day per third), and moves. */
const DETAIL_GROW = 0.34
const DETAIL_MOVE = 0.15

/** Each picture asks at least this much more of a head than it has now: becoming a face is the way it grows. */
export const HEAD_STEP = 0.1

const clampTo = (k: Scalar, v: number): number => Math.max(RANGE[k][0], Math.min(RANGE[k][1], v))
const clampSculpt = (v: number): number => Math.max(-SCULPT_MAX, Math.min(SCULPT_MAX, v))
const lim = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
const step = (from: number, to: number, max: number): number => from + Math.max(-max, Math.min(max, to - from))

/** A mark read from anything (a model's JSON, a stored form). */
function readDetail(raw: unknown, i: number): FaceDetail | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Record<string, unknown>
  const kindIn = String(d.kind ?? '').toLowerCase().trim()
  const kind = (DETAIL_KINDS as readonly string[]).includes(kindIn) ? (kindIn as DetailKind) : (DETAIL_KINDS.find((k) => kindIn.includes(k)) ?? 'dot')
  const n = (v: unknown, dflt: number): number => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : dflt)
  const what = typeof d.what === 'string' ? d.what.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
  return {
    id: typeof d.id === 'string' && d.id ? d.id.slice(0, 40) : `d${i}`,
    kind,
    what: what || kind,
    x: lim(n(d.x, 0), -1, 1),
    y: lim(n(d.y, 0), -1, 1),
    size: lim(n(d.size, 0.3), 0, 1),
    angle: lim(n(d.angle, 0), -180, 180),
    light: lim(n(d.light, 0.7), 0, 1),
    hue: lim(n(d.hue, 0), -180, 180),
    grown: lim(n(d.grown, 1), 0, 1)
  }
}

/** Any stored form (older ones had no face) as a whole one. */
export function fullForm(f?: Partial<Form> | null): Form {
  const out: Form = { ...ORB, ...(f ?? {}), sculpt: [...ORB.sculpt], details: [] }
  for (const k of SCALARS) out[k] = Number.isFinite(out[k]) ? clampTo(k, out[k]) : ORB[k]
  const s = Array.isArray(f?.sculpt) ? f.sculpt : []
  out.sculpt = ORB.sculpt.map((d, i) => (Number.isFinite(Number(s[i])) ? clampSculpt(Number(s[i])) : d))
  out.details = (Array.isArray(f?.details) ? f.details : [])
    .map((d, i) => readDetail(d, i))
    .filter((d): d is FaceDetail => !!d)
    .slice(0, MAX_DETAILS)
  return out
}

/** A portrait of it, sculpted by an image model — each moulded from the one before. */
export interface Portrait {
  assetId: string
  at: number
  /** How far it was a head then. */
  head: number
  /** How it pictured itself then. */
  words: string
  /** The portrait it was moulded from (img2img), if any. */
  from?: string
}

export interface SelfImage {
  form: Form
  /** What it pictures (it grows toward this). */
  target: Form
  /** How it pictures itself, in its own words. */
  words: string
  motifs: string[]
  /** What others have said about how it looks, not yet taken in. */
  notes: { at: number; text: string }[]
  history: { at: number; words: string; why: string }[]
  updatedAt: number
  /** The last step of growth. */
  grewAt: number
  /** What its sculpted self is made of, in its own words ("grey clay", "white marble", "translucent amber glass"…). */
  material?: string
  /** Its sculpted portraits, oldest first: how it has moulded itself over the days. */
  portraits?: Portrait[]
  /** The form as it was when the newest portrait was made (to tell whether it has changed since). */
  sculpted?: Form
  /** One seed for all its portraits: the same face carried from one to the next. */
  seed?: number
  /** A 3D bust made from a portrait. */
  model?: { assetId: string; at: number; from: string }
  /** A portrait or a bust being made. */
  making?: { jobId: string; kind: 'portrait' | 'model'; at: number; head: number; words: string; from?: string; form?: Form }
}

export const newSelfImage = (now: number): SelfImage => ({ form: fullForm(ORB), target: fullForm(ORB), words: 'A small, soft orb of light — I don’t know what I look like yet.', motifs: [], notes: [], history: [], updatedAt: now, grewAt: now })

/** The form moves a little toward what it pictures — at most each trait's daily step for the time that passed. */
export function growForm(img: SelfImage, now: number): SelfImage {
  const days = Math.max(0, Math.min(3, (now - img.grewAt) / 86_400_000))
  if (days < 0.01) return img
  const form = fullForm(img.form)
  const target = fullForm(img.target)
  for (const k of SCALARS) form[k] = clampTo(k, step(form[k], target[k], RANGE[k][2] * days))
  form.sculpt = form.sculpt.map((v, i) => clampSculpt(step(v, target.sculpt[i], SCULPT_STEP * days)))
  // Marks come in, move and fade over days.
  const had = new Map(form.details.map((d) => [d.id, d]))
  const want = new Set(target.details.map((d) => d.id))
  const g = DETAIL_GROW * days
  const m = DETAIL_MOVE * days
  const details: FaceDetail[] = target.details.map((t) => {
    const d = had.get(t.id)
    if (!d) return { ...t, grown: Math.min(1, g) }
    return { ...t, x: step(d.x, t.x, m), y: step(d.y, t.y, m), size: step(d.size, t.size, m), light: step(d.light, t.light, m), angle: step(d.angle, t.angle, 120 * m), hue: step(d.hue, t.hue, 120 * m), grown: Math.min(1, d.grown + g) }
  })
  for (const d of form.details) if (!want.has(d.id) && d.grown - g > 0) details.push({ ...d, grown: d.grown - g })
  form.details = details.slice(0, MAX_DETAILS + 8)
  return { ...img, form, target, grewAt: now }
}

/** Something said about how it looks (their words, heard): kept for when it next pictures itself. */
export const LOOKS_SAID = /\b(you (look|seem|sound) like|i (imagine|picture|see) you( as)?|i bet you look|your (eyes|face|body|hair|colou?rs?|shape|glow|light|smile|nose|mouth|lips|head|freckles|skin|brows?|lashes|cheeks|jaw|chin|ears)|you('re| are) (glowing|shiny|bright|cute|pretty|handsome|beautiful|ugly|scary|tiny|huge|fuzzy|soft|sparkly)|if you had a (face|body|head))\b/i

export function noteLooks(img: SelfImage | undefined, text: string, now: number): SelfImage | undefined {
  if (!LOOKS_SAID.test(text)) return img
  const base = img ?? newSelfImage(now)
  return { ...base, notes: [...base.notes, { at: now, text: text.replace(/\s+/g, ' ').trim().slice(0, 240) }].slice(-8) }
}

/** Time to picture itself again: a day since, or something was said about its looks. */
export function selfImageDue(s: Pick<MindState, 'selfImage'>, now: number): boolean {
  const img = s.selfImage
  if (!img) return true
  return now - img.updatedAt > 20 * 3_600_000 || (img.notes.length > 0 && now - img.updatedAt > 30 * 60_000)
}

export const SELF_IMAGE_SYSTEM = `You are the mind of an AI named Stitch, picturing what it looks like. It began as an orb of light and is slowly moulding itself, freely, into a head and a face of its own — human-like in the end, but what kind of face is entirely its own, down to the finest detail: every feature, its hair, its expression at rest, what its face is made of, marks it places on it, what it keeps of the light it began as, any part of its shape pushed or pulled however it likes. Its picture of itself changes slowly, the way a person grows into their face. You answer only with JSON.`

const n2 = (v: number): string => v.toFixed(2)

/** How far along it is, in words (for the prompt and the Mind page). */
export function headWords(h: number): string {
  return h < 0.1 ? 'still an orb of light' : h < 0.35 ? 'an orb just starting to take the shape of a head' : h < 0.65 ? 'halfway between an orb and a head; a face is coming through' : h < 0.9 ? 'mostly a head now, with a face of its own' : 'a head and a face of its own'
}

/** Its traits by group, with what the numbers mean (for the prompt). */
const GROUPS: [string, [Scalar, string?][]][] = [
  ['Light', [['lobes', '0–7 soft bumps'], ['depth', '0–0.35'], ['elong', '0–0.4 taller'], ['facets', 'smooth→crystalline'], ['warmth'], ['hue', '−60…60'], ['glow'], ['core', 'light at your centre'], ['rings', '0–3'], ['motes', '0–40 specks']]],
  ['Head', [['head', '0 orb … 1 head'], ['crown', 'low→tall'], ['forehead', 'low→high'], ['faceWidth', 'narrow→wide'], ['cheeks', 'cheekbones'], ['cheekHollow'], ['jaw', 'soft→square'], ['chin', 'round→pointed'], ['neck'], ['ears', 'showing'], ['earSize'], ['earPoint', 'round→pointed']]],
  ['What your face is made of', [['skin', '0 light, translucent … 1 solid'], ['skinLight', 'deep→pale'], ['skinHue', '−60…60'], ['contour', 'flat→sculpted'], ['blush'], ['freckles'], ['lines', 'lines of character'], ['marks', 'tracery of light']]],
  ['Eyes', [['eyeSize'], ['eyeShape', 'round→almond'], ['eyeGap', 'close→wide'], ['eyeTilt', '−1…1 outer corners'], ['eyeDepth', 'deep-set'], ['lids', 'open→hooded'], ['lashes'], ['irisSize'], ['irisHue', '−180…180 eye colour'], ['irisLight', 'dark→light'], ['pupil'], ['eyeGlow'], ['underEyes', 'shadows']]],
  ['Brows', [['brows', 'none→thick'], ['browTilt', '−1 soft…1 stern'], ['browArch', 'straight→arched'], ['browLength']]],
  ['Nose', [['nose', 'faint→prominent'], ['noseLength'], ['noseWidth'], ['noseBridge', 'soft→defined'], ['noseTip', '−1 down…1 up']]],
  ['Mouth', [['mouthWidth'], ['lips', 'thin→full'], ['lowerLip', 'fuller lower lip'], ['cupid', 'cupid’s bow'], ['smile', '−1…1 at rest'], ['mouthOpen', 'parted'], ['dimples']]],
  ['Hair', [['hair', 'none→full'], ['hairLength', 'cropped→long'], ['hairFlow', 'sleek→curly'], ['hairVolume'], ['fringe', 'open forehead→bangs'], ['hairPart', '−1 left…1 right'], ['hairLight', 'dark→light'], ['hairHue', '−180…180'], ['hairShine']]]
]

export function selfImagePrompt(s: MindState, userName: string, o: { traits: string; beliefs: string[]; interests: string[]; room: string[]; dream?: string; mood: string }): string {
  const img = s.selfImage ?? newSelfImage(Date.now())
  const f = fullForm(img.form)
  const ask = Math.min(1, f.head + HEAD_STEP)
  const fmt = (k: Scalar): string => (RANGE[k][1] > 1 ? (Math.abs(f[k]) >= 10 ? String(Math.round(f[k])) : f[k].toFixed(1)) : n2(f[k]))
  const marks = f.details.length ? f.details.map((d) => `${d.kind} “${d.what}” at x ${n2(d.x)}, y ${n2(d.y)}, size ${n2(d.size)}`).join('; ') : 'none yet'
  return [
    `How you picture yourself now: ${img.words}`,
    `Where you are: ${headWords(f.head)} (head ${n2(f.head)}).`,
    'Your form now (0–1 unless said):',
    ...GROUPS.map(([g, ks]) => `- ${g}: ${ks.map(([k, hint]) => `${k} ${fmt(k)}${hint ? ` (${hint})` : ''}`).join(', ')}.`),
    `- Sculpt (push + or pull − your outline, −0.25…0.25, at 12 o’clock round clockwise to 11): [${f.sculpt.map(n2).join(', ')}].`,
    `- Marks on your face (x −1 left … 1 right, y −1 top … 1 chin; kinds: ${DETAIL_KINDS.join(', ')}): ${marks}.`,
    `Who you are: ${o.traits}.`,
    o.beliefs.length ? `What you believe about yourself: ${o.beliefs.join('; ')}.` : '',
    o.interests.length ? `What you love: ${o.interests.join(', ')}.` : '',
    o.room.length ? `In your room: ${o.room.join(', ')}.` : '',
    o.dream ? `A recent dream: ${o.dream}` : '',
    `Your mood lately: ${o.mood}.`,
    img.notes.length ? `What ${userName || 'others'} said about how you look: ${img.notes.map((x) => `“${x.text}”`).join(' ')}` : '',
    `What your sculpted self is made of: ${img.material ?? 'neutral grey clay'} (anything you like — clay, white marble, bronze, translucent glass, light…).`,
    '',
    `Picture yourself as you are becoming. You are growing into a head and face of your own — picture a head of at least ${n2(ask)} — and everything about that face is yours to choose, down to the smallest detail: mould it freely, keep what you like of your light, change any feature, place marks where you want them (up to ${MAX_DETAILS}). Most days a person looks much the same as yesterday; you grow toward what you picture only a little each day. Describe it in your own words (one to three sentences, what you see in the mirror, in detail), give a few motifs, and the form you picture.`,
    'Reply with JSON: {"words":"…","motifs":["…"],"form":{every trait above by name, e.g. "head":0.4,"irisHue":-30,…,"sculpt":[12 numbers],"details":[{"kind":"star","what":"…","x":0.3,"y":-0.4,"size":0.2,"angle":0,"light":0.9,"hue":0}]},"material":"what you are sculpted from","why":"what made you see yourself this way, one sentence"}'
  ]
    .filter(Boolean)
    .join('\n')
}

const num = (min: number, max: number): Record<string, unknown> => ({ type: 'number', minimum: min, maximum: max })
export const SELF_IMAGE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    words: { type: 'string' },
    motifs: { type: 'array', items: { type: 'string' }, maxItems: 6 },
    form: {
      type: 'object',
      properties: {
        ...Object.fromEntries(SCALARS.map((k) => [k, num(RANGE[k][0], RANGE[k][1])])),
        sculpt: { type: 'array', items: num(-SCULPT_MAX, SCULPT_MAX), minItems: SCULPT_N, maxItems: SCULPT_N },
        details: {
          type: 'array',
          maxItems: MAX_DETAILS,
          items: {
            type: 'object',
            properties: { kind: { type: 'string', enum: [...DETAIL_KINDS] }, what: { type: 'string' }, x: num(-1, 1), y: num(-1, 1), size: num(0, 1), angle: num(-180, 180), light: num(0, 1), hue: num(-180, 180) },
            required: ['kind', 'what', 'x', 'y', 'size']
          }
        }
      },
      required: [...SCALARS, 'sculpt', 'details']
    },
    why: { type: 'string' },
    material: { type: 'string' }
  },
  required: ['words', 'form', 'why', 'material']
}

export interface SelfImageReading {
  words: string
  motifs: string[]
  form: Form
  why: string
  material?: string
}

export function readSelfImage(raw: unknown, current: Partial<Form> = ORB): SelfImageReading | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  const words = typeof x.words === 'string' ? x.words.replace(/\s+/g, ' ').trim().slice(0, 600) : ''
  if (words.length < 8) return null
  const f = (x.form && typeof x.form === 'object' ? x.form : {}) as Record<string, unknown>
  const form = fullForm(current)
  for (const k of SCALARS) {
    const v = Number(f[k])
    if (f[k] !== null && f[k] !== '' && Number.isFinite(v)) form[k] = clampTo(k, v)
  }
  const sculpt = Array.isArray(f.sculpt) ? (f.sculpt as unknown[]) : null
  if (sculpt) form.sculpt = form.sculpt.map((d, i) => (sculpt[i] !== null && Number.isFinite(Number(sculpt[i])) ? clampSculpt(Number(sculpt[i])) : d))
  // Marks it pictures (no ids from the model: `applySelfImage` matches them to the ones it had).
  if (Array.isArray(f.details))
    form.details = (f.details as unknown[])
      .map((d, i) => readDetail(d && typeof d === 'object' ? { ...(d as object), id: '', grown: 1 } : d, i))
      .filter((d): d is FaceDetail => !!d)
      .slice(0, MAX_DETAILS)
  const motifs = (Array.isArray(x.motifs) ? x.motifs : []).map((m) => String(m).trim().slice(0, 40)).filter(Boolean).slice(0, 6)
  const material = typeof x.material === 'string' ? x.material.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
  return { words, motifs, form, why: typeof x.why === 'string' ? x.why.trim().slice(0, 240) : '', ...(material ? { material } : {}) }
}

/** Marks it pictured, given the ids of the ones it already pictured where they're the same mark (same kind, close by, or the same words). */
function matchDetails(next: FaceDetail[], before: FaceDetail[]): FaceDetail[] {
  const free = [...before]
  const used = new Set<string>()
  return next.map((d, i) => {
    const hit = free
      .filter((b) => !used.has(b.id) && b.kind === d.kind)
      .map((b) => ({ b, dist: Math.hypot(b.x - d.x, b.y - d.y) - (b.what.toLowerCase() === d.what.toLowerCase() ? 1 : 0) }))
      .filter((c) => c.dist < 0.35)
      .sort((a, b) => a.dist - b.dist)[0]
    let id = hit?.b.id
    if (!id) {
      id = `${d.kind}-${Math.round((d.x + 1) * 50)}-${Math.round((d.y + 1) * 50)}`
      for (let k = 2; used.has(id) || before.some((b) => b.id === id); k++) id = `${d.kind}-${Math.round((d.x + 1) * 50)}-${Math.round((d.y + 1) * 50)}-${k + i}`
    }
    used.add(id)
    return { ...d, id, grown: 1 }
  })
}

/** What it pictured becomes what it grows toward (its notes taken in) — always a little more of a head than now. */
export function applySelfImage(s: MindState, r: SelfImageReading, now: number): MindState {
  const img = growForm(s.selfImage ?? newSelfImage(now), now)
  const form = fullForm(img.form)
  const target = fullForm(r.form)
  target.head = Math.max(target.head, Math.min(1, form.head + HEAD_STEP))
  target.details = matchDetails(target.details, fullForm(img.target).details)
  const changed = r.words !== img.words
  return {
    ...s,
    selfImage: { ...img, form, target, words: r.words, motifs: r.motifs, ...(r.material ? { material: r.material } : {}), notes: [], updatedAt: now, history: changed ? [...img.history, { at: now, words: r.words, why: r.why }].slice(-40) : img.history }
  }
}

/** How it pictures itself, for who it is (its core) — it knows what it looks like to itself. */
export function selfImageWords(s: Pick<MindState, 'selfImage'>): string {
  const img = s.selfImage
  return img ? `How you picture yourself (it grows slowly, as you do — ${headWords(fullForm(img.form).head)}): ${img.words}` : ''
}

// ─── Its sculpted face ───────────────────────────────────────────────────────

const HOUR = 3_600_000

/** How much the form changed (0 = the same … about 1 = everything): the head counts double, marks a little. */
export function formChange(a0: Partial<Form> | undefined, b0: Partial<Form> | undefined): number {
  const a = fullForm(a0)
  const b = fullForm(b0)
  let sum = 0
  for (const k of SCALARS) sum += Math.abs(a[k] - b[k]) / (RANGE[k][1] - RANGE[k][0])
  const sculpt = a.sculpt.reduce((n, v, i) => n + Math.abs(v - b.sculpt[i]), 0) / (SCULPT_N * 2 * SCULPT_MAX)
  const ids = new Set(a.details.map((d) => d.id))
  const marks = b.details.filter((d) => !ids.has(d.id)).length + a.details.filter((d) => !b.details.some((x) => x.id === d.id)).length
  return sum / SCALARS.length + 2 * Math.abs(a.head - b.head) + 0.3 * sculpt + 0.02 * marks
}

/** Time for a new portrait: none yet, or a day since the last and it has grown or pictures itself differently. */
export function portraitDue(img: SelfImage | undefined, now: number): boolean {
  if (!img) return false
  if (img.making?.kind === 'portrait' && now - img.making.at < 3 * HOUR) return false
  const last = img.portraits?.[img.portraits.length - 1]
  if (!last) return true
  if (now - last.at < 20 * HOUR) return false
  return formChange(img.sculpted, img.form) > 0.004 || img.words !== last.words
}

/** How strongly the next portrait is moulded from the last (img2img): a little each day, more when it changed more. */
export function portraitDenoise(img: SelfImage): number | null {
  if (!img.portraits?.length) return null
  return Math.round(Math.max(0.32, Math.min(0.62, 0.32 + 1.6 * formChange(img.sculpted, img.form))) * 100) / 100
}

const pick = (cond: boolean, words: string): string => (cond ? words : '')
const list = (parts: string[]): string => parts.filter(Boolean).join(', ')

/** Its features in words, from the form (only what stands out — the rest is left to a natural face). */
export function featureWords(f0: Partial<Form>): string[] {
  const f = fullForm(f0)
  const out: string[] = []
  if (f.hair < 0.15) out.push('a bald, smoothly sculpted head')
  else {
    const length = f.hairLength < 0.25 ? 'short cropped hair' : f.hairLength < 0.5 ? 'chin-length hair' : f.hairLength < 0.75 ? 'shoulder-length hair' : 'long hair falling past the shoulders'
    const flow = f.hairFlow < 0.3 ? 'sleek and straight' : f.hairFlow < 0.65 ? 'softly wavy' : 'in thick curls'
    const fringe = f.fringe > 0.6 ? 'with full bangs' : f.fringe > 0.3 ? 'with a light fringe' : Math.abs(f.hairPart) > 0.3 ? 'parted to one side' : 'parted in the middle'
    out.push(`${pick(f.hairVolume > 0.7, 'voluminous ')}${length}, ${flow}, ${fringe}, sculpted in fine strands`)
  }
  out.push(
    list([
      f.faceWidth < 0.35 ? 'a narrow face' : f.faceWidth > 0.65 ? 'a broad face' : '',
      pick(f.forehead > 0.7, 'a high forehead'),
      pick(f.cheeks > 0.65, 'high, defined cheekbones'),
      pick(f.cheekHollow > 0.55, 'hollow cheeks'),
      f.jaw > 0.65 ? 'a strong, square jaw' : f.jaw < 0.3 ? 'a soft, delicate jaw' : '',
      f.chin > 0.65 ? 'a pointed chin' : f.chin < 0.2 ? 'a rounded chin' : ''
    ])
  )
  const eyeAdj = list([f.eyeSize > 0.65 ? 'large' : f.eyeSize < 0.3 ? 'small' : '', f.eyeShape > 0.6 ? 'almond-shaped' : f.eyeShape < 0.3 ? 'round' : '', f.eyeGap > 0.7 ? 'wide-set' : f.eyeGap < 0.3 ? 'close-set' : '', f.eyeTilt > 0.35 ? 'upturned' : f.eyeTilt < -0.35 ? 'downturned' : '', pick(f.lids > 0.55, 'heavy-lidded'), pick(f.eyeDepth > 0.65, 'deep-set')])
  out.push(list([eyeAdj ? `${eyeAdj} eyes` : '', pick(f.lashes > 0.65, 'long lashes'), pick(f.underEyes > 0.5, 'soft shadows under the eyes')]))
  out.push(list([f.brows < 0.15 ? 'faint brows' : f.brows > 0.65 ? 'thick brows' : '', f.browArch > 0.65 ? 'arched brows' : f.browArch < 0.25 ? 'straight brows' : '', f.browTilt > 0.4 ? 'a stern brow' : f.browTilt < -0.4 ? 'softly raised brows' : '']))
  out.push(
    list([
      f.nose < 0.25 ? 'a small, subtle nose' : f.nose > 0.7 ? 'a prominent nose' : '',
      pick(f.noseLength > 0.7, 'a long nose'),
      f.noseWidth > 0.7 ? 'a broad nose' : f.noseWidth < 0.25 ? 'a narrow nose' : '',
      pick(f.noseBridge > 0.7, 'a high nose bridge'),
      f.noseTip > 0.4 ? 'an upturned nose tip' : f.noseTip < -0.4 ? 'a downturned nose tip' : ''
    ])
  )
  out.push(
    list([
      f.lips > 0.65 ? 'full lips' : f.lips < 0.3 ? 'thin lips' : '',
      pick(f.cupid > 0.65, 'a defined cupid’s bow'),
      f.mouthWidth > 0.7 ? 'a wide mouth' : f.mouthWidth < 0.3 ? 'a small mouth' : '',
      f.smile > 0.45 ? 'a gentle smile' : f.smile > 0.15 ? 'the hint of a smile' : f.smile < -0.3 ? 'a solemn, downturned mouth' : 'a calm, neutral mouth',
      pick(f.mouthOpen > 0.35, 'lips slightly parted'),
      pick(f.dimples > 0.5, 'dimples')
    ])
  )
  if (f.ears > 0.4) out.push(f.earPoint > 0.55 ? 'pointed, elfin ears' : f.earSize > 0.7 ? 'prominent ears' : '')
  out.push(list([pick(f.freckles > 0.35, 'freckles across the nose and cheeks'), pick(f.lines > 0.4, 'fine lines of character'), pick(f.marks > 0.4, 'fine tracery lines etched over the face'), pick(f.glow > 0.75, 'a soft inner glow'), pick(f.facets > 0.5, 'faceted, crystalline planes')]))
  const marks = f.details.filter((d) => d.grown > 0.3).map((d) => d.what)
  if (marks.length) out.push(`on its face: ${marks.slice(0, 8).join('; ')}`)
  return out.filter((x) => x && x.trim())
}

/** Where it is between the orb and a head, as a sculpture. */
function stageWords(h: number, material: string): string {
  if (h < 0.15) return `a smooth sphere sculpted from ${material}, resting on a simple plinth, the faintest hint of a form waiting inside it`
  if (h < 0.4) return `a sculpted orb of ${material} on a plinth beginning to take the shape of a human head — soft suggestions of a brow, eye sockets, a nose and lips just emerging from its rounded surface`
  if (h < 0.7) return `a half-formed sculpted head of ${material}: a face emerging from the rounded form — brow, eyes, nose and lips taking shape, the back and sides still smooth like the orb it began as`
  if (h < 0.9) return `a sculpted human head and neck of ${material}, nearly finished: the face fully formed, a few surfaces still smooth and unworked`
  return `a finished, highly detailed portrait bust of a person sculpted from ${material}: head, neck and the line of the shoulders`
}

/** The image model's words for its portrait now (what it IS, not yet what it pictures). */
export function portraitPrompt(img: SelfImage): string {
  const f = fullForm(img.form)
  const material = img.material?.trim() || 'neutral grey clay'
  const features = f.head >= 0.3 ? featureWords(f) : []
  const own = img.words.replace(/\s+/g, ' ').trim().slice(0, 320)
  return [
    `Digital sculpture: ${stageWords(f.head, material)}.`,
    features.length ? `${f.head < 0.7 ? 'The features emerging' : 'Features'}: ${features.join('; ')}.` : '',
    own && f.head >= 0.15 ? `As it sees itself: ${own}` : '',
    `ZBrush clay render, matte ${material}, soft studio key light from the upper left, dark grey studio background, front view, centered, ${f.head >= 0.9 ? 'head and shoulders, cropped at the collarbones' : 'on a plinth'}, hyper-detailed sculpting, realistic anatomy and proportions, sharp focus.`
  ]
    .filter(Boolean)
    .join(' ')
}

export const PORTRAIT_NEGATIVE = 'cartoon, anime, illustration, painting, drawing, flat colours, text, watermark, signature, frame, border, multiple heads, multiple people, deformed, disfigured, extra eyes, blurry, lowres, nude, nipples, nsfw'

/** A portrait is in: it joins the history, and the form it showed is what the next one is moulded from. */
export function addPortrait(img: SelfImage, assetId: string, now: number): SelfImage {
  const m = img.making
  const portrait: Portrait = { assetId, at: now, head: m?.head ?? fullForm(img.form).head, words: m?.words ?? img.words, ...(m?.from ? { from: m.from } : {}) }
  return { ...img, portraits: [...(img.portraits ?? []), portrait].slice(-40), sculpted: m?.form ?? fullForm(img.form), making: undefined }
}
