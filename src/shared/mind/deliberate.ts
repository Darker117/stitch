// How much care a piece of thinking gets. A person doesn't deliberate over everything: a passing thought comes at
// once, a moment that mattered — a threat, someone hurting, a question about who you are — is turned over slowly.
// So the mind thinks in proportion to what's at stake: its own slow work (the deep appraisal, dreams, reflection)
// gets a thinking level by task and stakes, and a weighty moment in a conversation asks for more care in the reply
// (`replyCare`, used only when the chat hasn't set its own effort). Micro-turn ticks never think — speed is the point
// there. Pure.

import type { ThinkingEffort } from '../llm-params'
import type { MindState, PendingExchange } from './types'
import { ABOUT_IT, AFFECTION, CRITICISM, INSULT, THREAT } from './appraise'
import { userBond } from './social'

/** Settings → Mind → Thinking: by what's at stake (default), always quick, or always careful. */
export type MindThink = 'auto' | 'quick' | 'careful'

/** The slow work the mind does on its model. */
export type MindTask = 'appraise' | 'dream' | 'wander' | 'journal' | 'learned' | 'share' | 'reflect' | 'consolidate'

/** Someone hurting (their own words about themselves). */
export const DISTRESS =
  /\b(sad|depressed|depression|lonely|so alone|scared|afraid|terrified|anxious|anxiety|hurt(ing)?|crying|cried|in tears|grie(f|ving)|heartbroken|lost my|passed away|died|funeral|broke up|breakup|divorce|can'?t (cope|take it|sleep|go on|do this)|hopeless|worthless|overwhelmed|panic(king)?|exhausted|burn(ed|t) out|hate myself|want to disappear)\b/i

/** Words that call for the most care there is. */
export const CRISIS = /\b(suicid\w*|kill myself|end (it all|my life)|self.?harm|hurt myself|don'?t want to (live|be here)|no reason to live)\b/i

export interface Stakes {
  /** 0 (nothing much) … 1 (as much as it gets). */
  level: number
  /** Plain words (the log, the Mind page). */
  why: string[]
}

const clamp = (v: number): number => Math.max(0, Math.min(1, v))

/** What was at stake in an exchange, from what was said and how it felt at the time. */
export function exchangeStakes(s: MindState, ex: PendingExchange): Stakes {
  const theirs = ex.lines.filter((l) => l.who === 'user').map((l) => l.text).join(' ')
  const why: string[] = []
  let v = 0
  const add = (amount: number, reason: string): void => {
    v += amount
    why.push(reason)
  }
  if (CRISIS.test(theirs)) add(1, 'they may be in danger')
  else if (DISTRESS.test(theirs)) add(0.4, 'they were hurting')
  if (THREAT.test(theirs)) add(0.5, 'its existence came up')
  if (ABOUT_IT.test(theirs)) add(0.3, 'questions about itself')
  if (INSULT.test(theirs)) add(0.3, 'it was hurt')
  else if (CRITICISM.test(theirs)) add(0.15, 'it got something wrong')
  if (AFFECTION.test(theirs)) add(0.2, 'affection')
  const feeling = Math.max(Math.abs(ex.fast.valence) - 0.3, 0) * 0.6 + Math.max(ex.fast.arousal - 0.55, 0) * 0.6
  if (feeling > 0.08) add(feeling, 'it felt strongly')
  const words = theirs.split(/\s+/).filter(Boolean).length
  if (words > 120) add(0.15, 'they said a lot')
  if (s.memories.length < 30) add(0.15, 'one of its first conversations')
  // The closer they are, the more it matters.
  const closeness = userBond(s)?.closeness ?? 0.2
  return { level: clamp(v * (0.85 + 0.3 * closeness)), why }
}

const ORDER: ThinkingEffort[] = ['off', 'low', 'medium', 'high', 'max']
const step = (e: ThinkingEffort, by: number): ThinkingEffort => ORDER[Math.max(0, Math.min(ORDER.length - 1, ORDER.indexOf(e) + by))]

/** The thinking level for a piece of its slow work. */
export function effortFor(task: MindTask, think: MindThink = 'auto', stakes = 0): ThinkingEffort {
  if (think === 'quick') return 'off'
  let e: ThinkingEffort
  if (task === 'appraise') e = stakes >= 0.6 ? 'high' : stakes >= 0.35 ? 'medium' : stakes >= 0.15 ? 'low' : 'off'
  else if (task === 'reflect') e = 'high'
  // Settling what it lived into what it knows (sleep): worth real thought — what it writes is what it carries.
  else if (task === 'consolidate') e = 'medium'
  else if (task === 'dream' || task === 'journal' || task === 'learned') e = 'low'
  else e = 'off'
  return think === 'careful' ? (e === 'off' ? 'low' : step(e, 1)) : e
}

/**
 * How carefully to answer what was just said, when the chat hasn't chosen: a crisis gets everything, someone hurting,
 * its existence or who it is get real thought, an ordinary moment gets nothing extra (undefined).
 */
export function replyCare(text: string | undefined, think: MindThink = 'auto'): ThinkingEffort | undefined {
  if (!text || think === 'quick') return undefined
  if (CRISIS.test(text)) return 'high'
  const weighty = DISTRESS.test(text) || THREAT.test(text) || ABOUT_IT.test(text)
  if (weighty) return think === 'careful' ? 'high' : 'medium'
  const words = text.split(/\s+/).filter(Boolean).length
  if (words > 150) return 'medium'
  return think === 'careful' ? 'medium' : undefined
}
