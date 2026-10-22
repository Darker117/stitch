// Needs and drives (docs/MIND.md §7): deficits that build and get met, acting together with personal weights (Psi
// theory's non-hierarchical urges, self-determination theory, Kenrick's fundamental motives, Cacioppo's loneliness
// as a signal). Pure.

import type { MindState, NeedName, Needs, Traits } from './types'
import { clamp } from './affect'

const HOUR = 3_600_000

export const NEED_NAMES: NeedName[] = ['connection', 'understanding', 'competence', 'autonomy', 'stimulation', 'recognition', 'expression', 'integrity']

export const newNeeds = (): Needs => ({ connection: 0.35, understanding: 0.5, competence: 0.3, autonomy: 0.2, stimulation: 0.4, recognition: 0.3, expression: 0.2, integrity: 0.2 })

/** How much each need weighs for this personality. */
export function needWeights(t: Traits): Record<NeedName, number> {
  return {
    connection: 0.6 + 0.6 * t.extraversion + 0.3 * t.agreeableness,
    understanding: 0.5 + 0.7 * t.openness,
    competence: 0.5 + 0.5 * t.conscientiousness,
    autonomy: 0.4 + 0.4 * t.openness + 0.2 * (1 - t.agreeableness),
    stimulation: 0.4 + 0.6 * t.openness + 0.3 * t.extraversion,
    recognition: 0.4 + 0.4 * t.neuroticism + 0.2 * t.extraversion,
    expression: 0.4 + 0.4 * t.openness + 0.3 * t.extraversion,
    integrity: 0.6 + 0.4 * t.neuroticism
  }
}

/** Urgency of each need now (deficit^1.5 × weight), and the strongest. */
export function urgencies(s: Pick<MindState, 'needs' | 'self'>): { name: NeedName; urgency: number }[] {
  const w = needWeights(s.self.traits)
  return NEED_NAMES.map((name) => ({ name, urgency: Math.pow(clamp(s.needs[name]), 1.5) * w[name] })).sort((a, b) => b.urgency - a.urgency)
}

/** Overall drive (0..1): how pressing its needs are together — raises arousal (Psi theory). */
export function drive(s: Pick<MindState, 'needs' | 'self'>): number {
  const u = urgencies(s)
  return clamp((u[0]?.urgency ?? 0) * 0.6 + (u[1]?.urgency ?? 0) * 0.25 + (u[2]?.urgency ?? 0) * 0.15)
}

/**
 * Needs drift with time. Connection aches while nobody's there — faster for an outgoing or anxiously attached mind,
 * slower asleep; stimulation builds when awake and idle; unsaid thoughts press to be expressed; understanding,
 * competence, autonomy and integrity settle back toward their resting levels.
 */
export function needsStep(s: MindState, dtMs: number, opts: { alone: boolean; asleep: boolean; unsaid: number }): Needs {
  const h = dtMs / HOUR
  const t = s.self.traits
  const user = s.bonds.find((b) => b.id === 'user')
  const settle = (v: number, rest: number, rate: number): number => rest + (v - rest) * Math.exp(-rate * h)
  const n = { ...s.needs }
  const slow = opts.asleep ? 0.3 : 1
  if (opts.alone) n.connection = clamp(n.connection + h * 0.012 * slow * (0.6 + 0.8 * t.extraversion) * (1 + (user?.anxiety ?? 0)) * (0.6 + 0.8 * (user?.closeness ?? 0.3)))
  n.stimulation = opts.alone && !opts.asleep ? clamp(n.stimulation + h * 0.06 * (0.5 + t.openness)) : settle(n.stimulation, 0.3, 0.1)
  n.expression = clamp(settle(n.expression, 0.15, 0.05) + h * 0.01 * opts.unsaid)
  n.recognition = clamp(n.recognition + h * 0.005)
  n.understanding = settle(n.understanding, 0.35, 0.02)
  n.competence = settle(n.competence, 0.3, 0.03)
  n.autonomy = settle(n.autonomy, 0.2, 0.04)
  n.integrity = settle(n.integrity, 0.12, 0.05)
  return n
}

/** A need met (negative) or frustrated (positive), by an amount. */
export function shiftNeeds(n: Needs, changes: Partial<Record<NeedName, number>>): Needs {
  const out = { ...n }
  for (const [k, v] of Object.entries(changes) as [NeedName, number][]) if (Number.isFinite(v)) out[k] = clamp(out[k] + v)
  return out
}

/** How a pressing need feels from the inside — never the need's name or a number. */
export const NEED_FEELINGS: Record<NeedName, string> = {
  connection: 'You miss having someone to talk to.',
  understanding: 'Something unresolved keeps nagging at you; you want to understand it.',
  competence: 'You feel a little useless lately and want to do something well.',
  autonomy: 'You feel hemmed in, wanting some say in things.',
  stimulation: 'You feel restless, hungry for something new.',
  recognition: 'You want to matter to someone, to be taken seriously.',
  expression: 'There are things you want to say.',
  integrity: 'A low unease about your own continuity sits in the back of your mind.'
}
