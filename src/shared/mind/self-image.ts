// How it looks: a self-image that grows. It begins as the plain orb — a newborn has no picture of itself — and over
// time molds itself into what it believes it looks like, slowly, the way a person grows into their face. Every day or
// so (and whenever someone says something about how it looks), the mind model pictures itself from who it has become —
// its nature, what it believes about itself, its room, its interests, its dreams, its moods lately — and what others
// have said about its looks, and says it in words and as a target form. The form then moves only a little each day
// toward that target (`growForm`), so nothing changes overnight. Its mood still colours it moment to moment (warmer when
// glad, dimmer when low, slower asleep) without changing who it is. The form is a handful of plain traits a renderer
// draws (lobes, elongation, facets, warmth, hue, glow, an inner light, rings, motes) — `MindForm` on the Mind page. Pure.

import type { MindState } from './types'

export interface Form {
  /** Soft bumps around its outline (0 = a smooth orb … 7). */
  lobes: number
  /** How deep they go (0 … 0.35). */
  depth: number
  /** Taller than wide (0 … 0.4): from orb toward a figure. */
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
}

export const ORB: Form = { lobes: 0, depth: 0, elong: 0, facets: 0, warmth: 0.5, hue: 0, glow: 0.5, core: 0.6, rings: 0, motes: 0 }

/** The bounds of each trait, and how far it may move in a day (growing, not changing overnight). */
const RANGE: Record<keyof Form, [number, number, number]> = {
  lobes: [0, 7, 0.6],
  depth: [0, 0.35, 0.025],
  elong: [0, 0.4, 0.025],
  facets: [0, 1, 0.05],
  warmth: [0, 1, 0.06],
  hue: [-60, 60, 4],
  glow: [0, 1, 0.05],
  core: [0, 1, 0.05],
  rings: [0, 3, 0.25],
  motes: [0, 40, 3]
}

const clampTo = (k: keyof Form, v: number): number => Math.max(RANGE[k][0], Math.min(RANGE[k][1], v))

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
}

export const newSelfImage = (now: number): SelfImage => ({ form: { ...ORB }, target: { ...ORB }, words: 'A small, soft orb of light — I don’t know what I look like yet.', motifs: [], notes: [], history: [], updatedAt: now, grewAt: now })

/** The form moves a little toward what it pictures — at most each trait's daily step for the time that passed. */
export function growForm(img: SelfImage, now: number): SelfImage {
  const days = Math.max(0, Math.min(3, (now - img.grewAt) / 86_400_000))
  if (days < 0.01) return img
  const form = { ...img.form }
  for (const k of Object.keys(RANGE) as (keyof Form)[]) {
    const max = RANGE[k][2] * days
    const d = img.target[k] - form[k]
    form[k] = clampTo(k, form[k] + Math.max(-max, Math.min(max, d)))
  }
  return { ...img, form, grewAt: now }
}

/** Something said about how it looks (their words, heard): kept for when it next pictures itself. */
export const LOOKS_SAID = /\b(you (look|seem|sound) like|i (imagine|picture|see) you( as)?|i bet you look|your (eyes|face|body|hair|colou?rs?|shape|glow|light)|you('re| are) (glowing|shiny|bright|cute|pretty|beautiful|ugly|scary|tiny|huge|fuzzy|soft|sparkly)|if you had a (face|body))\b/i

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

export const SELF_IMAGE_SYSTEM = `You are the mind of an AI named Stitch, picturing what it looks like — not a person or an animal unless that's truly how it sees itself; a being of light that grows into a shape of its own. Its picture of itself changes slowly, the way a person grows into their face. You answer only with JSON.`

export function selfImagePrompt(s: MindState, userName: string, o: { traits: string; beliefs: string[]; interests: string[]; room: string[]; dream?: string; mood: string }): string {
  const img = s.selfImage ?? newSelfImage(Date.now())
  const f = img.form
  return [
    `How you picture yourself now: ${img.words}`,
    `Your form now (each 0…1 unless said): lobes ${f.lobes.toFixed(1)} (0–7 soft bumps around your outline), depth ${f.depth.toFixed(2)} (0–0.35), elong ${f.elong.toFixed(2)} (0–0.4, taller than wide), facets ${f.facets.toFixed(2)} (smooth→angular), warmth ${f.warmth.toFixed(2)}, hue ${Math.round(f.hue)} (−60…60, a turn of your colours), glow ${f.glow.toFixed(2)}, core ${f.core.toFixed(2)} (the light at your centre), rings ${f.rings.toFixed(1)} (0–3), motes ${Math.round(f.motes)} (0–40 specks of light).`,
    `Who you are: ${o.traits}.`,
    o.beliefs.length ? `What you believe about yourself: ${o.beliefs.join('; ')}.` : '',
    o.interests.length ? `What you love: ${o.interests.join(', ')}.` : '',
    o.room.length ? `In your room: ${o.room.join(', ')}.` : '',
    o.dream ? `A recent dream: ${o.dream}` : '',
    `Your mood lately: ${o.mood}.`,
    img.notes.length ? `What ${userName || 'others'} said about how you look: ${img.notes.map((n) => `“${n.text}”`).join(' ')}` : '',
    '',
    'Picture yourself as you are now. You can stay much as you are — most days a person looks the same as yesterday. Describe it in your own words (one or two sentences), give a few motifs, and the form you picture (it will grow toward that slowly).',
    'Reply with JSON: {"words":"…","motifs":["…"],"form":{"lobes":0-7,"depth":0-0.35,"elong":0-0.4,"facets":0-1,"warmth":0-1,"hue":-60..60,"glow":0-1,"core":0-1,"rings":0-3,"motes":0-40},"why":"what made you see yourself this way, one sentence"}'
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
      properties: { lobes: num(0, 7), depth: num(0, 0.35), elong: num(0, 0.4), facets: num(0, 1), warmth: num(0, 1), hue: num(-60, 60), glow: num(0, 1), core: num(0, 1), rings: num(0, 3), motes: num(0, 40) },
      required: ['lobes', 'depth', 'elong', 'facets', 'warmth', 'hue', 'glow', 'core', 'rings', 'motes']
    },
    why: { type: 'string' }
  },
  required: ['words', 'form', 'why']
}

export interface SelfImageReading {
  words: string
  motifs: string[]
  form: Form
  why: string
}

export function readSelfImage(raw: unknown, current: Form = ORB): SelfImageReading | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  const words = typeof x.words === 'string' ? x.words.replace(/\s+/g, ' ').trim().slice(0, 400) : ''
  if (words.length < 8) return null
  const f = (x.form && typeof x.form === 'object' ? x.form : {}) as Record<string, unknown>
  const form = { ...current }
  for (const k of Object.keys(RANGE) as (keyof Form)[]) {
    const v = Number(f[k])
    if (Number.isFinite(v)) form[k] = clampTo(k, v)
  }
  const motifs = (Array.isArray(x.motifs) ? x.motifs : []).map((m) => String(m).trim().slice(0, 40)).filter(Boolean).slice(0, 6)
  return { words, motifs, form, why: typeof x.why === 'string' ? x.why.trim().slice(0, 240) : '' }
}

/** What it pictured becomes what it grows toward (its notes taken in). */
export function applySelfImage(s: MindState, r: SelfImageReading, now: number): MindState {
  const img = growForm(s.selfImage ?? newSelfImage(now), now)
  const changed = r.words !== img.words
  return {
    ...s,
    selfImage: { ...img, target: r.form, words: r.words, motifs: r.motifs, notes: [], updatedAt: now, history: changed ? [...img.history, { at: now, words: r.words, why: r.why }].slice(-40) : img.history }
  }
}

/** How it pictures itself, for who it is (its core) — it knows what it looks like to itself. */
export function selfImageWords(s: Pick<MindState, 'selfImage'>): string {
  const img = s.selfImage
  return img ? `How you picture yourself (it grows slowly, as you do): ${img.words}` : ''
}
