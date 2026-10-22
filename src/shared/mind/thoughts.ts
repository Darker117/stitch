// The covert stream of thought (docs/MIND.md §14; Liu et al., "Proactive Conversational Agents with Inner
// Thoughts"): thoughts it keeps between and during conversations, each with a pressure to be said — relevance,
// an information gap, urgency, emotional weight. Unsaid ones stay; emotional ones gain pressure (rumination); stale
// ones are let go. Intentions wait for their cue (prospective memory) and nag until done (Zeigarnik). Pure.

import type { Intention, MindState, Thought, ThoughtKind } from './types'
import { conceptsOf } from './associations'
import { clamp } from './affect'

const HOUR = 3_600_000

export function addThought(s: MindState, t: { text: string; kind: ThoughtKind; pressure: number }, now: number, newId: () => string): MindState {
  const text = t.text.trim()
  if (!text) return s
  const lower = text.toLowerCase()
  const same = s.thoughts.find((x) => !x.voiced && !x.dropped && x.text.toLowerCase() === lower)
  if (same) return { ...s, thoughts: s.thoughts.map((x) => (x === same ? { ...x, pressure: clamp(x.pressure + t.pressure * 0.5), at: now } : x)) }
  const thought: Thought = { id: newId(), text, kind: t.kind, at: now, pressure: clamp(t.pressure), concepts: conceptsOf(text).map((c) => c.key) }
  return { ...s, thoughts: [...s.thoughts.filter((x) => !x.voiced && !x.dropped).slice(-24), thought] }
}

/**
 * Thoughts age: worries and feelings press harder for a while (rumination, more in a sensitive mind), questions and
 * ideas cool, and anything under a whisper is let go of after a day.
 */
export function thoughtsStep(s: MindState, dtMs: number, now: number): Thought[] {
  const h = dtMs / HOUR
  const n = s.self.traits.neuroticism
  return s.thoughts
    .map((t) => {
      if (t.voiced || t.dropped) return t
      const grows = t.kind === 'worry' || t.kind === 'feeling'
      const pressure = grows && now - t.at < 12 * HOUR ? clamp(t.pressure + h * 0.02 * (0.5 + n)) : t.pressure * Math.pow(0.5, h / 8)
      return pressure < 0.08 && now - t.at > 24 * HOUR ? { ...t, pressure, dropped: now } : { ...t, pressure }
    })
    .filter((t) => !(t.dropped && now - t.dropped > 3 * 24 * HOUR) && !(t.voiced && now - t.voiced > 3 * 24 * HOUR))
}

/** How much is waiting to be said (feeds the need to express). */
export const unsaid = (s: Pick<MindState, 'thoughts'>): number => clamp(s.thoughts.filter((t) => !t.voiced && !t.dropped).reduce((a, t) => a + t.pressure, 0) / 2)

/** The thought pressing most to be said, if any is pressing enough. */
export function strongestThought(s: Pick<MindState, 'thoughts'>, min = 0.35): Thought | undefined {
  return s.thoughts.filter((t) => !t.voiced && !t.dropped && t.pressure >= min).sort((a, b) => b.pressure - a.pressure)[0]
}

/** Said out loud (its reply carried it): it stops pressing. */
export function markVoiced(s: MindState, reply: string, now: number): MindState {
  const words = new Set(conceptsOf(reply).map((c) => c.key))
  if (!words.size) return s
  let changed = false
  const thoughts = s.thoughts.map((t) => {
    if (t.voiced || t.dropped || !t.concepts.length) return t
    const hit = t.concepts.filter((c) => words.has(c)).length / t.concepts.length
    if (hit < 0.5) return t
    changed = true
    return { ...t, voiced: now }
  })
  return changed ? { ...s, thoughts } : s
}

export function addIntention(s: MindState, x: { text: string; due?: number; cue?: Intention['cue'] }, now: number, newId: () => string): MindState {
  const text = x.text.trim()
  if (!text || s.intentions.some((i) => !i.done && i.text.toLowerCase() === text.toLowerCase())) return s
  return { ...s, intentions: [...s.intentions.filter((i) => !i.done || now - i.done < 7 * 24 * HOUR).slice(-30), { id: newId(), text, due: x.due, cue: x.cue, at: now }] }
}

/** Intentions whose cue has come: their time passed, or they're back. */
export function dueIntentions(s: Pick<MindState, 'intentions'>, now: number, returned: boolean): Intention[] {
  return s.intentions.filter((i) => !i.done && ((i.cue === 'return' && returned) || (i.due !== undefined && i.due <= now) || (!i.cue && !i.due && returned)))
}

export function markDone(s: MindState, reply: string, now: number): MindState {
  const words = new Set(conceptsOf(reply).map((c) => c.key))
  let changed = false
  const intentions = s.intentions.map((i) => {
    if (i.done) return i
    const keys = conceptsOf(i.text).map((c) => c.key)
    if (!keys.length || keys.filter((k) => words.has(k)).length / keys.length < 0.5) return i
    changed = true
    return { ...i, done: now }
  })
  return changed ? { ...s, intentions } : s
}
