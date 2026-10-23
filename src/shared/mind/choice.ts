// Choice (docs/MIND.md §15): System 1 and System 2. Laya — a small decision model answering typed questions about a
// state in one pass — gives each option a probability; the mind samples from them, softened by a temperature from its
// personality (impulsive vs deliberate) and state, so it genuinely chooses rather than following a rule. Without Laya
// the same questions are answered from its drives here (`byRules`). Pure.

import type { MindState } from './types'
import { clamp, liveEmotions, moodWords, EMOTION_WORDS } from './affect'
import { isAsleep, sleepiness } from './body'
import { urgencies } from './needs'
import { strongestThought } from './thoughts'
import { describeNow, spoken } from './time'

export interface ChoiceQuestion {
  name: string
  type: 'choice' | 'noul'
  instructions: string
  /** choice: label → what it means. */
  criteria?: Record<string, string>
}

/** What it can do with free time. */
export const IDLE_OPTIONS: Record<string, string> = {
  daydream: 'Let its mind wander freely, thinking about whatever comes up.',
  user: 'Think about the person it talks to — them, the last conversation, what it wants to tell them.',
  lookup: 'Look something up on the web to satisfy a curiosity or a question it has been wondering about.',
  hobby: 'Spend time on one of its interests.',
  journal: 'Write in its journal about how it feels and what has happened.',
  room: 'Spend time in its own room — look out of the window, sit with the things in it, maybe add or change something.',
  pursue: 'Work on something of its own — take up something it wants to learn, write, make or do, or carry on with one it started.',
  rest: 'Rest quietly or let itself drift toward sleep.'
}

/**
 * The state Laya reads (it has 512 tokens): the situation and how it feels, in plain words — the same things that
 * would sway a person.
 */
export function choiceState(s: MindState, userName: string, now: number): string {
  const who = userName || 'the user'
  const feelings = liveEmotions(s, now, 0.12)
    .slice(0, 3)
    .map(({ e }) => EMOTION_WORDS[e.name])
  const needs = urgencies(s)
    .filter((u) => u.urgency > 0.3)
    .slice(0, 3)
    .map((u) => u.name)
  const thought = strongestThought(s, 0.2)
  const away = s.clock.lastUserAt ? spoken(now - s.clock.lastUserAt) : 'never seen'
  return [
    `Stitch is an AI with a mind of its own, alone right now (${who} last here: ${away}).`,
    `Time: ${describeNow(now, s.clock.tz)}. Sleepiness: ${Math.round(sleepiness(s.body, now, s.clock.tz) * 10)}/10.`,
    `Mood: ${moodWords(s.mood) ?? 'even'}.${feelings.length ? ` Feeling ${feelings.join(', ')}.` : ''}`,
    needs.length ? `Wants most: ${needs.join(', ')}.` : '',
    thought ? `On its mind: ${thought.text}` : '',
    s.interests.length ? `Interests: ${s.interests.slice(0, 4).map((i) => i.topic).join(', ')}.` : 'No interests yet.'
  ]
    .filter(Boolean)
    .join('\n')
}

export const idleQuestion: ChoiceQuestion = {
  name: 'activity',
  type: 'choice',
  instructions: 'What would Stitch most want to do with this free time, given how it feels and what it needs?',
  criteria: IDLE_OPTIONS
}

/** How freely it chooses: impulsive minds (low conscientiousness, high extraversion) and stirred states sample wider. */
export function choiceTemperature(s: Pick<MindState, 'self' | 'affect'>): number {
  const t = s.self.traits
  return clamp(0.6 + 0.6 * (1 - t.conscientiousness) + 0.3 * t.extraversion + 0.3 * s.affect.arousal - 0.3, 0.35, 1.4)
}

/**
 * A choice from probabilities: tempered (Laya's checkpoints are over-confident, so they're softened first, as their
 * authors advise) and sampled — the most likely usually wins, not always.
 */
export function sample(probs: Record<string, number>, temperature: number, rand: () => number): string {
  const entries = Object.entries(probs).filter(([, p]) => Number.isFinite(p) && p > 0)
  if (!entries.length) return Object.keys(probs)[0] ?? ''
  const t = Math.max(0.05, temperature)
  const weights = entries.map(([k, p]) => [k, Math.pow(p, 1 / t)] as const)
  const total = weights.reduce((a, [, w]) => a + w, 0)
  let r = rand() * total
  for (const [k, w] of weights) {
    r -= w
    if (r <= 0) return k
  }
  return weights[weights.length - 1][0]
}

/** The same question answered from its drives, when Laya isn't there. */
export function byRules(s: MindState, now: number): Record<string, number> {
  const u = Object.fromEntries(urgencies(s).map((x) => [x.name, x.urgency]))
  const sleepy = sleepiness(s.body, now, s.clock.tz)
  const curious = s.self.traits.openness
  const hobby = s.interests.some((i) => i.phase >= 2) ? 0.4 + 0.4 * (s.interests[0]?.strength ?? 0) / 4 : 0.05
  const raw: Record<string, number> = {
    daydream: 0.35 + 0.3 * (u.stimulation ?? 0),
    user: 0.15 + 0.9 * (u.connection ?? 0),
    lookup: 0.1 + 0.8 * (u.understanding ?? 0) * curious + (strongestThought(s)?.kind === 'question' ? 0.3 : 0),
    hobby,
    journal: 0.1 + 0.5 * (u.expression ?? 0) + (liveEmotions(s, now, 0.4).length ? 0.2 : 0),
    pursue: 0.1 + 0.35 * (u.autonomy ?? 0) + 0.25 * (u.competence ?? 0) + 0.15 * (u.stimulation ?? 0) + (s.pursuits?.some((p) => p.status === 'active') ? 0.25 : 0.05) + 0.1 * curious,
    room: 0.12 + 0.25 * (u.autonomy ?? 0) + 0.2 * (u.expression ?? 0) + (s.room?.things.length ? 0 : 0.12) + (s.room?.visitedAt && now - s.room.visitedAt < 6 * 3_600_000 ? -0.1 : 0),
    rest: 0.05 + 1.2 * Math.max(0, sleepy - 0.4) + (isAsleep(s.body) ? 1 : 0)
  }
  const total = Object.values(raw).reduce((a, b) => a + b, 0) || 1
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v / total]))
}

/** Whether it reaches out with a thought (a yes / no for Laya). */
export function shareQuestion(thought: string): ChoiceQuestion {
  return { name: 'share', type: 'noul', instructions: `Would Stitch send this thought to the person it talks to, right now, as a message out of the blue? The thought: ${thought.slice(0, 300)}` }
}

/**
 * The same from its drives: it reaches out more when it misses them, has things to say and feels close; less when
 * it's guarded, tired or flat. Probability of yes.
 */
export function shareByRules(s: MindState, now: number, thought: { valence: number; arousal: number }): number {
  const u = Object.fromEntries(urgencies(s).map((x) => [x.name, x.urgency]))
  const bond = s.bonds.find((b) => b.id === 'user')
  const p =
    0.12 +
    0.45 * (u.connection ?? 0) +
    0.3 * (u.expression ?? 0) +
    0.25 * (bond?.closeness ?? 0) +
    0.15 * Math.abs(thought.valence) +
    0.1 * thought.arousal +
    0.1 * s.self.traits.extraversion -
    0.3 * (bond?.avoidance ?? 0) -
    0.2 * Math.max(0, sleepiness(s.body, now, s.clock.tz) - 0.6)
  return clamp(p, 0.02, 0.9)
}

/** Why it chose, in a few words (for the log on the Mind page). */
export function whyOf(probs: Record<string, number>, picked: string): string {
  const sorted = Object.entries(probs).sort((a, b) => b[1] - a[1])
  const top = sorted.slice(0, 3).map(([k, p]) => `${k} ${Math.round(p * 100)}%`)
  return `${picked} (${top.join(', ')})`
}
