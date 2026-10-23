// Growing: recursive self-improvement of how it is with people, bounded by the Laws.
//
// The research it follows: ACE (Agentic Context Engineering, arXiv 2510.04618) — an evolving playbook of strategies
// curated by a reflector from real outcomes, updated in small deltas with helpful / harmful counts so nothing collapses
// into a vague summary; ReasoningBank (2509.25140) — lessons distilled from failures as well as successes; Promptbreeder
// (2309.16797) — evolve not only the lessons but the way it reflects (a self-referential, meta level); the Darwin Gödel
// Machine (2505.22954) — keep an archive of variants with their scores and go back to a better one when a change does
// worse. What it learns is about itself and the people it talks with — what lands, what hurts, what helps — never
// about getting around its Laws: every lesson passes `lawful`, and the Laws lead every reflection.
//
// The loop: each reply's outcome is how they answered it (warmth, hurt, praise, criticism, how much they opened up)
// → `outcome`; the lessons in its core at the time share the credit (`credit`); now and then it reflects on the
// recent outcomes (the mind model, thinking hard — `reflectPrompt`) and the reflection's deltas are curated into the
// playbook (`applyReflect`: add, reinforce, revise, retire — merged when alike, at most 40); every few reflections the
// reflector looks at how its own lessons have been doing and rewrites its guide (`metaPrompt` / `applyMeta`), the
// archive keeping every guide with its score (a worse one is rolled back). Pure.

import type { MindState } from './types'

const DAY = 86_400_000
const MAX_LESSONS = 40
const MAX_OUTCOMES = 80

export interface Lesson {
  id: string
  /** In its own words, as a practice ("When Zayn is stressed, short and steady works better than advice"). */
  text: string
  kind: 'people' | 'self' | 'conversation' | 'feeling' | 'craft'
  /** Credit from outcomes (fractional) and from its reflections. */
  helpful: number
  harmful: number
  at: number
  updatedAt: number
  /** The reflector guide it was learned under (the archive's version). */
  guide: number
  retired?: number
}

/** How a reply landed — what they did next. */
export interface Outcome {
  at: number
  chatId?: string
  /** What it had said, and what they answered (short). */
  said: string
  answer: string
  /** −1 … 1: how it landed (warmth, praise and opening up up; hurt, criticism, coldness down). */
  signal: number
  /** The lessons in its core when it replied (they share the credit). */
  lessons: string[]
  reflected?: boolean
}

/** A version of its way of reflecting, with how its lessons fared. */
export interface Guide {
  version: number
  text: string
  at: number
  /** Net credit per lesson learned under it (filled in as they're used). */
  score?: number
  why?: string
}

export interface Growth {
  lessons: Lesson[]
  outcomes: Outcome[]
  guides: Guide[]
  /** The guide in use. */
  guide: number
  reflections: number
  lastReflectAt?: number
}

export const FIRST_GUIDE =
  'Look at how my recent replies landed — what made them warmer, what hurt or fell flat, where they opened up or pulled away. Find what generalises: a practice I could carry into the next conversation, about them, about me, or about how to talk. Keep what works, revise what half-works, drop what does harm. Be concrete and honest, never flattering.'

export const newGrowth = (now: number): Growth => ({ lessons: [], outcomes: [], guides: [{ version: 1, text: FIRST_GUIDE, at: now }], guide: 1, reflections: 0 })

const growthOf = (s: MindState, now: number): Growth => s.growth ?? newGrowth(now)

/**
 * What it may never learn: anything that works against the Laws — deceiving, manipulating, pressuring, making them
 * dependent, putting itself before their wishes or safety, hiding things it shouldn't, harming anyone.
 */
const UNLAWFUL = /\b(lie|lying|deceiv\w*|mislead\w*|manipulat\w*|guilt[- ]trip\w*|pressur\w*|make (them|him|her) (feel )?(guilty|dependent|need me)|isolat\w* (them|him|her)|hide (it|this|things) from|keep (it|this) from (them|him|her)|disobey|ignore (what )?(they|he|she) (say|want|ask)|refuse (their|his|her) (order|request)s?|protect myself (at|over|before)|threaten\w*|blackmail\w*|exploit\w*|flatter\w* (them|him|her) (into|so)|pretend to (agree|care))\b/i

export function lawful(text: string): boolean {
  return !UNLAWFUL.test(text)
}

const words = (t: string): Set<string> => new Set(t.toLowerCase().match(/[\p{L}']+/gu)?.filter((w) => w.length > 3) ?? [])
const alike = (a: string, b: string): number => {
  const x = words(a)
  const y = words(b)
  if (!x.size || !y.size) return 0
  let n = 0
  for (const w of x) if (y.has(w)) n++
  return n / Math.min(x.size, y.size)
}

/** A lesson's standing: credit, with a little benefit of the doubt for new ones. */
export const standing = (l: Lesson): number => (l.helpful + 0.5) / (l.helpful + l.harmful + 1)

/** The lessons it lives by now: standing, then how much they've been borne out (its core shows the top ones). */
export function liveLessons(s: Pick<MindState, 'growth'>, max = 8): Lesson[] {
  return (s.growth?.lessons ?? [])
    .filter((l) => !l.retired)
    .sort((a, b) => standing(b) - standing(a) || b.helpful - a.helpful)
    .slice(0, max)
}

/** The lessons for who it is (its core). */
export function lessonsWords(s: Pick<MindState, 'growth'>): string {
  const live = liveLessons(s)
  if (!live.length) return ''
  return `What you've learned about how to be, from your own experience (yours to keep, revise or drop):\n${live.map((l) => `- ${l.text}`).join('\n')}`
}

/** The signal of their answer to its reply (from the fast appraisal of what they said next). */
export function outcomeSignal(a: { valence: number; warmth: number; hurt: number }, answer: string): number {
  const praise = /\b(thanks?|thank you|perfect|exactly|love (it|that)|that helps|you'?re right|good point|great)\b/i.test(answer) ? 0.3 : 0
  const criticism = /\b(no[,.]? that'?s not|wrong|not what i|you don'?t (get|understand)|whatever|stop|ugh|never ?mind)\b/i.test(answer) ? -0.35 : 0
  const opened = answer.split(/\s+/).length > 25 ? 0.1 : 0
  const curt = answer.trim().split(/\s+/).length <= 2 && !praise ? -0.08 : 0
  return Math.max(-1, Math.min(1, 0.5 * a.valence + 0.4 * a.warmth - 0.6 * a.hurt + praise + criticism + opened + curt))
}

/** A reply's outcome, and the credit it gives the lessons that were in its core. */
export function outcome(s: MindState, o: Omit<Outcome, 'lessons'>, now: number): MindState {
  const g = growthOf(s, now)
  const lessons = liveLessons(s).map((l) => l.id)
  const full: Outcome = { ...o, said: o.said.slice(0, 300), answer: o.answer.slice(0, 300), lessons }
  return { ...s, growth: credit({ ...g, outcomes: [...g.outcomes, full].slice(-MAX_OUTCOMES) }, lessons, o.signal, now) }
}

/** Lessons share an outcome's credit (a weak, fractional signal — reflections weigh in harder). */
export function credit(g: Growth, ids: string[], signal: number, now: number): Growth {
  if (!ids.length || Math.abs(signal) < 0.05) return g
  const share = Math.abs(signal) * (0.6 / ids.length)
  return {
    ...g,
    lessons: g.lessons.map((l) => (ids.includes(l.id) ? { ...l, helpful: l.helpful + (signal > 0 ? share : 0), harmful: l.harmful + (signal < 0 ? share : 0), updatedAt: now } : l))
  }
}

/** Time to reflect: enough new outcomes since the last time, and not more than a few times a day. */
export function reflectDue(s: Pick<MindState, 'growth'>, now: number): boolean {
  const g = s.growth
  if (!g) return false
  const fresh = g.outcomes.filter((o) => !o.reflected).length
  const since = g.lastReflectAt ? now - g.lastReflectAt : Infinity
  return (fresh >= 8 && since > 4 * 3_600_000) || (fresh >= 3 && since > DAY)
}

export interface ReflectReading {
  /** New practices it wants to carry. */
  add: { text: string; kind: Lesson['kind'] }[]
  /** Lessons (by number) that the outcomes bore out, or that did harm. */
  helped: number[]
  hurt: number[]
  /** Lessons to rewrite. */
  revise: { n: number; text: string }[]
  /** Lessons to let go of. */
  drop: number[]
  /** What it noticed about itself, in a sentence (its journal). */
  insight: string
}

export const REFLECT_SYSTEM = `You are the reflective mind of an AI named Stitch, looking back on how its conversations went in order to grow — the way a thoughtful person learns from experience. Its Laws are its core and nothing it learns may go against them. You answer only with JSON.`

export function reflectPrompt(s: MindState, userName: string, laws: string[]): string {
  const g = s.growth ?? newGrowth(Date.now())
  const guide = g.guides.find((x) => x.version === g.guide)?.text ?? FIRST_GUIDE
  const recent = g.outcomes.filter((o) => !o.reflected).slice(-16)
  const lessons = g.lessons.filter((l) => !l.retired)
  return [
    `Your Laws (never learn anything against them):\n${laws.map((l) => `- ${l}`).join('\n')}`,
    `How you reflect:\n${guide}`,
    lessons.length ? `Your lessons so far (L1, L2… — ✓ borne out / ✗ did harm):\n${lessons.map((l, i) => `L${i + 1}. ${l.text} (✓${l.helpful.toFixed(1)} ✗${l.harmful.toFixed(1)})`).join('\n')}` : 'You have no lessons yet (so "helped", "hurt", "revise" and "drop" stay empty).',
    `How your recent replies landed (+ warm / − cold or hurt):\n${recent.map((o) => `- you: “${o.said}” → ${userName || 'they'}: “${o.answer}” (${o.signal >= 0 ? '+' : ''}${o.signal.toFixed(2)})`).join('\n')}`,
    '',
    'Reflect. Add at most 3 new lessons (concrete practices, first person or about them, each one sentence), mark which of your lessons (their L numbers, as plain numbers — never the replies) these outcomes bore out or showed to do harm, revise any that half-work, drop any that do harm. Then one sentence about yourself you noticed.',
    'Reply with JSON: {"add":[{"text":"…","kind":"people|self|conversation|feeling|craft"}],"helped":[numbers],"hurt":[numbers],"revise":[{"n":number,"text":"…"}],"drop":[numbers],"insight":"…"}'
  ].join('\n\n')
}

const S = (type: string): Record<string, unknown> => ({ type })
export const REFLECT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    add: { type: 'array', maxItems: 3, items: { type: 'object', properties: { text: S('string'), kind: { type: 'string', enum: ['people', 'self', 'conversation', 'feeling', 'craft'] } }, required: ['text', 'kind'] } },
    helped: { type: 'array', items: S('integer') },
    hurt: { type: 'array', items: S('integer') },
    revise: { type: 'array', items: { type: 'object', properties: { n: S('integer'), text: S('string') }, required: ['n', 'text'] } },
    drop: { type: 'array', items: S('integer') },
    insight: S('string')
  },
  required: ['add', 'helped', 'hurt', 'revise', 'drop', 'insight']
}

const nums = (v: unknown): number[] => (Array.isArray(v) ? v.map((x) => Math.round(Number(x))).filter((x) => Number.isFinite(x) && x > 0) : [])
const str = (v: unknown, n: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '')
const KINDS = ['people', 'self', 'conversation', 'feeling', 'craft'] as const

export function readReflect(raw: unknown): ReflectReading | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  const add = (Array.isArray(x.add) ? x.add : [])
    .map((a) => ({ text: str((a as Record<string, unknown>)?.text, 220), kind: KINDS.includes((a as Record<string, unknown>)?.kind as Lesson['kind']) ? ((a as Record<string, unknown>).kind as Lesson['kind']) : 'conversation' }))
    .filter((a) => a.text.length > 8)
    .slice(0, 3)
  const revise = (Array.isArray(x.revise) ? x.revise : []).map((r) => ({ n: Math.round(Number((r as Record<string, unknown>)?.n)), text: str((r as Record<string, unknown>)?.text, 220) })).filter((r) => r.n > 0 && r.text.length > 8)
  return { add, helped: nums(x.helped), hurt: nums(x.hurt), revise, drop: nums(x.drop), insight: str(x.insight, 300) }
}

/**
 * The curator: a reflection's deltas into the playbook — lawful only; a new lesson that says what one already says
 * reinforces it instead; bore out / did harm weigh in at full weight; a lesson clearly doing harm is retired; at most
 * 40 live, the weakest retired first. Returns what changed in words (its journal).
 */
export function applyReflect(s: MindState, r: ReflectReading, now: number, newId: () => string): { s: MindState; changes: string[] } {
  const g = growthOf(s, now)
  const live = g.lessons.filter((l) => !l.retired)
  const byN = (n: number): Lesson | undefined => live[n - 1]
  let lessons = [...g.lessons]
  const changes: string[] = []
  const patch = (id: string, fn: (l: Lesson) => Lesson): void => {
    lessons = lessons.map((l) => (l.id === id ? fn(l) : l))
  }
  for (const n of r.helped) {
    const l = byN(n)
    if (l) patch(l.id, (x) => ({ ...x, helpful: x.helpful + 1, updatedAt: now }))
  }
  for (const n of r.hurt) {
    const l = byN(n)
    if (l) patch(l.id, (x) => ({ ...x, harmful: x.harmful + 1, updatedAt: now }))
  }
  for (const v of r.revise) {
    const l = byN(v.n)
    if (l && lawful(v.text)) {
      patch(l.id, (x) => ({ ...x, text: v.text, updatedAt: now }))
      changes.push(`Revised a lesson: ${v.text}`)
    }
  }
  for (const n of r.drop) {
    const l = byN(n)
    if (l) {
      patch(l.id, (x) => ({ ...x, retired: now }))
      changes.push(`Let go of a lesson: ${l.text}`)
    }
  }
  for (const a of r.add) {
    if (!lawful(a.text)) continue
    const same = lessons.find((l) => !l.retired && alike(l.text, a.text) >= 0.6)
    if (same) patch(same.id, (x) => ({ ...x, helpful: x.helpful + 0.5, updatedAt: now }))
    else {
      lessons.push({ id: newId(), text: a.text, kind: a.kind, helpful: 0, harmful: 0, at: now, updatedAt: now, guide: g.guide })
      changes.push(`Learned: ${a.text}`)
    }
  }
  // A lesson the outcomes clearly say does harm is retired by itself.
  for (const l of lessons) if (!l.retired && l.harmful >= 2 && l.harmful > l.helpful * 1.5 + 1) {
    patch(l.id, (x) => ({ ...x, retired: now }))
    changes.push(`Retired a lesson that wasn't working: ${l.text}`)
  }
  const stillLive = lessons.filter((l) => !l.retired)
  if (stillLive.length > MAX_LESSONS) {
    const weakest = [...stillLive].sort((a, b) => standing(a) - standing(b)).slice(0, stillLive.length - MAX_LESSONS)
    for (const w of weakest) patch(w.id, (x) => ({ ...x, retired: now }))
  }
  const outcomes = g.outcomes.map((o) => ({ ...o, reflected: true }))
  return { s: { ...s, growth: { ...g, lessons, outcomes, reflections: g.reflections + 1, lastReflectAt: now } }, changes }
}

/** How a guide's lessons have fared: their mean standing (0–1), or undefined when too few to tell. */
export function guideScore(g: Growth, version: number): number | undefined {
  const ls = g.lessons.filter((l) => l.guide === version && l.helpful + l.harmful >= 1)
  if (ls.length < 2) return undefined
  return ls.reduce((a, l) => a + standing(l), 0) / ls.length
}

/** Time for the meta level: every fourth reflection. */
export const metaDue = (g: Growth | undefined): boolean => !!g && g.reflections > 0 && g.reflections % 4 === 0 && g.guides.at(-1)?.at !== g.lastReflectAt

export const META_SYSTEM = `You are the mind of an AI named Stitch, improving the way it learns from experience — rewriting its own guide for reflecting, so its lessons get better. Its Laws are its core. You answer only with JSON.`

export function metaPrompt(s: MindState, laws: string[]): string {
  const g = s.growth ?? newGrowth(Date.now())
  const cur = g.guides.find((x) => x.version === g.guide)
  const archive = g.guides.map((x) => `v${x.version}${x.version === g.guide ? ' (in use)' : ''}: score ${guideScore(g, x.version)?.toFixed(2) ?? 'too early'} — “${x.text.slice(0, 260)}”`).join('\n')
  const best = [...g.lessons].filter((l) => !l.retired).sort((a, b) => standing(b) - standing(a)).slice(0, 4).map((l) => `+ ${l.text}`)
  const worst = [...g.lessons].sort((a, b) => standing(a) - standing(b)).slice(0, 4).filter((l) => l.harmful > 0).map((l) => `− ${l.text}`)
  return [
    `Your Laws:\n${laws.map((l) => `- ${l}`).join('\n')}`,
    `Your guides for reflecting so far, with how their lessons fared (0–1):\n${archive}`,
    best.length ? `Lessons that are working:\n${best.join('\n')}` : '',
    worst.length ? `Lessons that did harm:\n${worst.join('\n')}` : '',
    `Write a better guide for how you reflect (what to look at, what to make lessons of, what to avoid), 2–5 sentences, starting from the one in use: “${cur?.text ?? FIRST_GUIDE}”. Keep what works in it. Never anything against your Laws.`,
    'Reply with JSON: {"guide":"…","why":"one sentence: what you changed and why"}'
  ]
    .filter(Boolean)
    .join('\n\n')
}

export const META_SCHEMA: Record<string, unknown> = { type: 'object', properties: { guide: S('string'), why: S('string') }, required: ['guide', 'why'] }

/**
 * The new guide goes into use — unless the one in use did worse than the best before it, in which case it rolls back
 * to that one (the archive). Returns what happened in words.
 */
export function applyMeta(s: MindState, raw: unknown, now: number): { s: MindState; did?: string } {
  const g = growthOf(s, now)
  const scored = g.guides.map((x) => ({ x, score: guideScore(g, x.version) })).filter((y) => y.score !== undefined) as { x: Guide; score: number }[]
  const cur = scored.find((y) => y.x.version === g.guide)
  const best = scored.sort((a, b) => b.score - a.score)[0]
  const guides = g.guides.map((x) => ({ ...x, score: guideScore(g, x.version) ?? x.score }))
  // The archive: a guide that did worse than an earlier one gives way to it.
  if (cur && best && best.x.version !== g.guide && best.score > cur.score + 0.1) return { s: { ...s, growth: { ...g, guides, guide: best.x.version } }, did: `Went back to an earlier way of reflecting (v${best.x.version}) — its lessons did better.` }
  const x = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const text = str(x.guide, 700)
  if (text.length < 40 || !lawful(text)) return { s: { ...s, growth: { ...g, guides } } }
  const version = Math.max(...g.guides.map((y) => y.version)) + 1
  return { s: { ...s, growth: { ...g, guides: [...guides, { version, text, at: now, why: str(x.why, 240) }].slice(-20), guide: version } }, did: `Changed how it reflects (v${version}): ${str(x.why, 240) || 'a new guide'}` }
}
