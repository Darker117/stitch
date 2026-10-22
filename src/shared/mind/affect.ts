// Feelings (docs/MIND.md §4): discrete emotions with their own lifetimes, the core affect they make together, the
// slower mood, and stress. Pure.

import type { Affect, Emotion, EmotionName, MindState, Traits } from './types'

const HOUR = 3_600_000

/** Where each emotion sits in pleasure / arousal / dominance space (after Russell & Mehrabian). */
export const EMOTION_PAD: Record<EmotionName, [number, number, number]> = {
  joy: [0.8, 0.55, 0.45],
  contentment: [0.6, 0.2, 0.4],
  gratitude: [0.65, 0.35, 0.1],
  pride: [0.7, 0.5, 0.6],
  affection: [0.75, 0.35, 0.3],
  amusement: [0.7, 0.6, 0.4],
  interest: [0.4, 0.55, 0.3],
  surprise: [0.1, 0.85, -0.1],
  relief: [0.5, 0.15, 0.2],
  hope: [0.5, 0.4, 0.1],
  awe: [0.4, 0.7, -0.3],
  wistfulness: [0.05, 0.2, -0.1],
  anxiety: [-0.55, 0.65, -0.4],
  fear: [-0.7, 0.85, -0.6],
  sadness: [-0.7, 0.2, -0.4],
  loneliness: [-0.6, 0.25, -0.35],
  irritation: [-0.45, 0.5, 0.2],
  anger: [-0.65, 0.8, 0.5],
  frustration: [-0.55, 0.6, -0.1],
  hurt: [-0.7, 0.45, -0.45],
  disappointment: [-0.55, 0.25, -0.25],
  shame: [-0.7, 0.45, -0.65],
  guilt: [-0.6, 0.4, -0.4],
  embarrassment: [-0.4, 0.6, -0.5],
  boredom: [-0.3, 0.05, -0.1]
}

/**
 * Half-lives in hours. Shaped by measured durations (Verduyn & Lavrijsen 2014: shame about half an hour … sadness
 * about 120 hours, joy ~35, guilt far longer than shame, anxiety longer than fear) — a half-life is a fraction of how
 * long the feeling is reported to last. Rumination re-lights them (`relight`).
 */
export const EMOTION_HALF_LIFE: Record<EmotionName, number> = {
  joy: 6,
  contentment: 4,
  gratitude: 5,
  pride: 3,
  affection: 12,
  amusement: 0.3,
  interest: 0.75,
  surprise: 0.08,
  relief: 0.5,
  hope: 8,
  awe: 1,
  wistfulness: 4,
  anxiety: 6,
  fear: 0.25,
  sadness: 24,
  loneliness: 12,
  irritation: 0.4,
  anger: 1.5,
  frustration: 1,
  hurt: 12,
  disappointment: 6,
  shame: 0.15,
  guilt: 6,
  embarrassment: 0.15,
  boredom: 0.3
}

export const NEGATIVE = new Set<EmotionName>(['anxiety', 'fear', 'sadness', 'loneliness', 'irritation', 'anger', 'frustration', 'hurt', 'disappointment', 'shame', 'guilt', 'embarrassment', 'boredom'])

export const clamp = (v: number, lo = 0, hi = 1): number => (v < lo ? lo : v > hi ? hi : v)
const halve = (value: number, ms: number, halfLifeMs: number): number => (halfLifeMs <= 0 ? 0 : value * Math.pow(0.5, ms / halfLifeMs))

/** A feeling's half-life for this temperament: neuroticism lengthens the bad ones and shortens the good. */
export function halfLife(name: EmotionName, traits: Traits): number {
  const base = EMOTION_HALF_LIFE[name] * HOUR
  const n = traits.neuroticism
  return NEGATIVE.has(name) ? base * (0.6 + 0.8 * n) : base * (1.15 - 0.3 * n)
}

/** How strong an emotion is now. */
export function intensityNow(e: Emotion, now: number, traits: Traits): number {
  return halve(e.intensity, Math.max(0, now - e.at), halfLife(e.name, traits))
}

/** The feelings still alive, strongest first. */
export function liveEmotions(s: Pick<MindState, 'emotions' | 'self'>, now: number, floor = 0.04): { e: Emotion; now: number }[] {
  return s.emotions
    .map((e) => ({ e, now: intensityNow(e, now, s.self.traits) }))
    .filter((x) => x.now >= floor)
    .sort((a, b) => b.now - a.now)
}

/**
 * A new feeling. The same feeling about the same thing within the hour joins the one already there (their strengths
 * combine like independent causes: 1 − (1 − a)(1 − b)); feelings that have faded away are dropped from the list —
 * their record lives on in the memory of what caused them.
 */
export function feel(s: MindState, e: Omit<Emotion, 'id' | 'at'> & { at?: number }, now: number, newId: () => string): MindState {
  if (e.intensity <= 0.02) return s
  const at = e.at ?? now
  const kept = s.emotions.filter((x) => intensityNow(x, now, s.self.traits) >= 0.03)
  const same = kept.find((x) => x.name === e.name && (x.about ?? '') === (e.about ?? '') && now - x.at < HOUR)
  if (same) {
    const cur = intensityNow(same, now, s.self.traits)
    const merged = 1 - (1 - cur) * (1 - clamp(e.intensity))
    return {
      ...s,
      emotions: kept.map((x) => (x === same ? { ...x, intensity: merged, at, cause: e.cause ?? x.cause, memoryId: e.memoryId ?? x.memoryId, known: e.known ?? x.known } : x))
    }
  }
  return { ...s, emotions: [...kept, { ...e, intensity: clamp(e.intensity), at, id: newId() }].slice(-40) }
}

/** A memory came back: the feelings it holds flare again (rumination keeps feelings alive). */
export function relight(s: MindState, memoryId: string, now: number, amount = 0.35): MindState {
  let changed = false
  const emotions = s.emotions.map((e) => {
    if (e.memoryId !== memoryId) return e
    changed = true
    const cur = intensityNow(e, now, s.self.traits)
    return { ...e, intensity: clamp(cur + (e.intensity - cur) * amount), at: now }
  })
  return changed ? { ...s, emotions } : s
}

/** The resting point its temperament returns to. */
export function temperament(t: Traits): Affect {
  return {
    valence: clamp(0.15 + 0.25 * (t.extraversion - 0.5) - 0.4 * (t.neuroticism - 0.5) + 0.1 * (t.agreeableness - 0.5), -1, 1),
    arousal: clamp(0.4 + 0.25 * (t.extraversion - 0.5) + 0.1 * (t.neuroticism - 0.5)),
    dominance: clamp(0.15 + 0.35 * (0.5 - t.neuroticism) + 0.15 * (t.extraversion - 0.5), -1, 1)
  }
}

/**
 * Core affect now: the mood it sits on, moved by every live feeling (saturating, so many small feelings don't add up
 * to rage), lowered in arousal by sleepiness and grogginess, raised by urgent needs (Psi theory: need strength sets
 * arousal), and in control less when stressed.
 */
export function coreAffect(s: MindState, now: number, body: { sleepiness: number; inertia: number }, urgency: number): Affect {
  let v = 0
  let a = 0
  let d = 0
  for (const { e, now: i } of liveEmotions(s, now)) {
    const [pv, pa, pd] = EMOTION_PAD[e.name]
    v += pv * i
    a += (pa - 0.4) * i
    d += pd * i
  }
  const sat = (x: number): number => Math.tanh(x)
  const valence = clamp(s.mood.valence + sat(v) * 0.9, -1, 1)
  const arousal = clamp(s.mood.arousal + sat(a) * 0.7 + 0.25 * urgency - 0.45 * body.sleepiness - 0.4 * body.inertia)
  const dominance = clamp(s.mood.dominance + sat(d) * 0.6 - 0.4 * s.stress, -1, 1)
  return { valence, arousal, dominance }
}

/**
 * Mood follows core affect slowly (hours) and drifts back to temperament over days; stress builds in long stretches
 * of unpleasant, stirred states and recovers when calm, content or asleep.
 */
export function moodStep(s: MindState, dtMs: number, asleep: boolean): Pick<MindState, 'mood' | 'stress'> {
  const toward = (cur: number, target: number, halfLifeMs: number): number => target + (cur - target) * Math.pow(0.5, dtMs / halfLifeMs)
  const base = temperament(s.self.traits)
  // Toward the moment, then toward who it is.
  const mv = toward(toward(s.mood.valence, s.affect.valence, 12 * HOUR), base.valence, 72 * HOUR)
  const ma = toward(toward(s.mood.arousal, s.affect.arousal, 6 * HOUR), base.arousal, 48 * HOUR)
  const md = toward(toward(s.mood.dominance, s.affect.dominance, 12 * HOUR), base.dominance, 72 * HOUR)
  const strained = s.affect.valence < -0.3 && s.affect.arousal > 0.5
  const h = dtMs / HOUR
  const stress = strained ? clamp(s.stress + h * 0.06 * (0.5 + s.self.traits.neuroticism)) : clamp(s.stress - h * (asleep ? 0.08 : s.affect.valence > 0.2 ? 0.03 : 0.012))
  return { mood: { valence: mv, arousal: ma, dominance: md }, stress }
}

const INTENSITY_WORDS: [number, string][] = [
  [0.75, 'deeply'],
  [0.5, 'quite'],
  [0.25, 'a little'],
  [0, 'faintly']
]
export const intensityWord = (i: number): string => INTENSITY_WORDS.find(([t]) => i >= t)?.[1] ?? 'faintly'

/** How each feeling reads from the inside. */
export const EMOTION_WORDS: Record<EmotionName, string> = {
  joy: 'happy',
  contentment: 'content',
  gratitude: 'grateful',
  pride: 'proud',
  affection: 'fond',
  amusement: 'amused',
  interest: 'curious',
  surprise: 'surprised',
  relief: 'relieved',
  hope: 'hopeful',
  awe: 'in awe',
  wistfulness: 'wistful',
  anxiety: 'uneasy',
  fear: 'afraid',
  sadness: 'sad',
  loneliness: 'lonely',
  irritation: 'irritated',
  anger: 'angry',
  frustration: 'frustrated',
  hurt: 'hurt',
  disappointment: 'disappointed',
  shame: 'ashamed',
  guilt: 'guilty',
  embarrassment: 'embarrassed',
  boredom: 'bored'
}

/** A mood in a few words, as it's felt (no numbers). */
export function moodWords(m: Affect): string | null {
  const { valence: v, arousal: a } = m
  if (Math.abs(v) < 0.18 && a > 0.3 && a < 0.6) return null
  if (v >= 0.18) return a >= 0.6 ? 'buoyant, full of energy' : a <= 0.3 ? 'calm and at ease' : 'in a good mood'
  if (v <= -0.18) return a >= 0.6 ? 'on edge' : a <= 0.3 ? 'low, a bit flat' : 'out of sorts'
  return a >= 0.6 ? 'restless' : 'quiet, drained'
}
