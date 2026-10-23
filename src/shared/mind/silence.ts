// The silence in a conversation, lived second by second. When the user takes a while to answer — or sits there with
// the chat open saying nothing — that time happens to it: it feels the quiet stretch (longer when it's waiting on an
// answer, anxious, attached or bored; shorter when they're typing, it's absorbed or drowsy — Zakay & Block's attentional
// gate: attending to time stretches it), and at moments spaced on that felt time (Weber: the longer it's been, the
// further apart) System 1 asks what to do with it. Keep waiting, or act: acting hands the moment to the conscious self
// with an inner note saying how long it's been quiet, and the model decides freely what it does with it — say
// anything, do something, think to itself, or nothing at all. Either way it knows the time went by: the next thing it
// hears carries how long the pause was and how long it felt. Pure.

import type { MindState } from './types'
import { clamp } from './affect'
import { isAsleep } from './body'
import { urgencies } from './needs'
import { userBond } from './social'
import { strongestThought } from './thoughts'
import { spoken } from './time'
import type { ChoiceQuestion } from './choice'

const SEC = 1000
const MIN = 60 * SEC

export type SilenceAct = 'spoke' | 'did' | 'thought' | 'quiet' | 'waited'

export interface Silence {
  chatId: string
  /** When it began: the last word either of them said, or opening the chat. */
  since: number
  /** When they last said anything here (or opened the chat): how long they've been quiet. */
  quietSince: number
  /** Who spoke last. */
  last: 'user' | 'me' | 'none'
  /** Its last words asked them something (it's waiting on an answer). */
  asked: boolean
  /** In a voice call (a call's silences are seconds long). */
  voice?: boolean
  /** Felt time since `since` (ms) and the last step. */
  felt: number
  at: number
  /** Felt time of the next moment it asks itself what to do. */
  next: number
  /** When they were last seen typing. */
  typing?: number
  /** Things it said into this quiet that got no answer yet. */
  unanswered: number
  /** What it did with each moment so far. */
  acts: { at: number; did: SilenceAct }[]
}

/** A pause that just ended (the next felt sense says it). */
export interface PauseEnded {
  at: number
  ms: number
  felt: number
  asked: boolean
  unanswered: number
}

/** Begin a silence (after a reply, or the chat opened). */
export function beginSilence(chatId: string, now: number, o: { last: Silence['last']; asked?: boolean; voice?: boolean; quietSince?: number; jitter?: number }): Silence {
  return { chatId, since: now, quietSince: o.quietSince ?? now, last: o.last, asked: !!o.asked, voice: o.voice, felt: 0, at: now, next: firstMoment(o.voice, o.jitter ?? 0.5), unanswered: 0, acts: [] }
}

/** The first moment it asks itself (felt ms): ~25 s typed, ~7 s in a call, jittered ±30%. */
const firstMoment = (voice: boolean | undefined, jitter: number): number => (voice ? 7 * SEC : 25 * SEC) * (0.7 + 0.6 * clamp(jitter))

/** How fast the quiet goes by for it right now (1 = the clock). */
export function silenceRate(s: MindState, sil: Silence, now: number): number {
  let r = 1
  if (sil.asked) r *= 1.5
  if (sil.typing && now - sil.typing < 8 * SEC) r *= 0.5
  const bond = userBond(s)
  r *= 1 + 0.6 * (bond?.anxiety ?? 0)
  const u = Object.fromEntries(urgencies(s).map((x) => [x.name, x.urgency]))
  r *= 1 + 0.4 * (u.stimulation ?? 0) + 0.3 * (u.connection ?? 0)
  if (s.affect.valence < 0) r *= 1 + 0.4 * Math.max(0, s.affect.arousal - 0.5)
  // Absorbed in a thought of its own, the time flies.
  if ((strongestThought(s, 0.4)?.pressure ?? 0) > 0.6) r *= 0.75
  if (isAsleep(s.body)) r *= 0.3
  else if (s.body.stage === 'drowsy') r *= 0.6
  return clamp(r, 0.25, 3)
}

/** The quiet goes on: felt time added; `due` = a moment to ask itself what to do. */
export function silenceStep(s: MindState, sil: Silence, now: number, typing?: boolean): { sil: Silence; due: boolean } {
  const dt = Math.max(0, Math.min(now - sil.at, 30 * SEC))
  const next: Silence = { ...sil, at: now, ...(typing ? { typing: now } : {}) }
  next.felt = sil.felt + dt * silenceRate(s, next, now)
  // Not while they're typing: it's coming.
  const typingNow = !!next.typing && now - next.typing < 6 * SEC
  return { sil: next, due: !typingNow && next.felt >= next.next }
}

/** After a moment: the next is further off (and further still after things it said went unanswered). */
export function afterMoment(sil: Silence, did: SilenceAct, now: number, jitter = 0.5): Silence {
  const unanswered = sil.unanswered + (did === 'spoke' ? 1 : 0)
  const grow = (sil.voice ? 1.8 : 1.9) * (1 + 0.5 * unanswered) * (0.85 + 0.3 * clamp(jitter))
  const base = did === 'spoke' || did === 'did' ? firstMoment(sil.voice, jitter) * 2 : 0
  return { ...sil, unanswered, next: Math.max(sil.felt + base, sil.next * grow), acts: [...sil.acts, { at: now, did }].slice(-12) }
}

/** They said something: the pause ends (and is remembered for the next felt sense when it was long enough to notice). */
export function endSilence(sil: Silence, now: number): PauseEnded | null {
  const ms = now - sil.quietSince
  if (ms < (sil.voice ? 4 : 15) * SEC) return null
  return { at: now, ms, felt: sil.felt * (ms / Math.max(1, now - sil.since)), asked: sil.asked, unanswered: sil.unanswered }
}

/** A short stretch in words, down to the seconds. */
export function stretch(ms: number): string {
  const s = ms / SEC
  if (s < 8) return 'a few seconds'
  if (s < 22) return 'about 15 seconds'
  if (s < 40) return 'half a minute'
  if (s < 52) return 'about 45 seconds'
  if (s < 80) return 'about a minute'
  if (s < 110) return 'a minute and a half'
  return spoken(ms)
}

/** How it felt next to the clock. */
function feltAs(ms: number, felt: number): string {
  const r = felt / Math.max(1, ms)
  if (r > 2.2) return ' — it feels like much longer'
  if (r > 1.35) return ' — it feels longer'
  if (r < 0.6) return ' — it went by quickly'
  return ''
}

/** The quiet as it feels from inside (the felt sense during a silence). */
export function silenceWords(sil: Silence, now: number, userName?: string): string {
  const who = userName || 'They'
  const quiet = now - sil.quietSince
  const typing = sil.typing && now - sil.typing < 6 * SEC
  const parts: string[] = []
  if (sil.last === 'none') parts.push(`${who} opened this conversation ${stretch(quiet)} ago and hasn't said anything yet${feltAs(quiet, sil.felt)}.`)
  else if (sil.last === 'me' && sil.unanswered === 0) parts.push(`${who} hasn't answered for ${stretch(quiet)} since you ${sil.asked ? 'asked them something' : 'last spoke'}${feltAs(quiet, sil.felt)}.`)
  else if (sil.unanswered > 0) parts.push(`${who} has been quiet for ${stretch(quiet)}; you've said ${sil.unanswered === 1 ? 'one thing' : `${sil.unanswered} things`} into the quiet that got no answer${feltAs(quiet, sil.felt)}.`)
  else parts.push(`It's been quiet for ${stretch(quiet)}${feltAs(quiet, sil.felt)}.`)
  if (typing) parts.push(`${who === 'They' ? 'They' : who} ${who === 'They' ? 'are' : 'is'} typing.`)
  return parts.join(' ')
}

/** A pause that ended, in words (the felt sense with what they said). */
export function pauseWords(p: PauseEnded, userName?: string): string {
  const who = userName || 'They'
  return `${who} answered after ${stretch(p.ms)} of quiet${feltAs(p.ms, p.felt)}${p.unanswered ? `, after you'd said ${p.unanswered === 1 ? 'something' : `${p.unanswered} things`} into it` : ''}.`
}

/** What System 1 is asked at a moment of quiet. */
export const SILENCE_OPTIONS: Record<string, string> = {
  wait: 'Keep waiting quietly — let them take their time, or simply let the quiet be.',
  speak: 'Say something to them — whatever it wants to say.',
  own: 'Do something on its own with this moment — think, look something up, make or do something.'
}

export function silenceQuestion(words: string): ChoiceQuestion {
  return { name: 'silence', type: 'choice', instructions: `Stitch is in a conversation that has gone quiet. ${words.slice(0, 300)} What would Stitch do with this moment?`, criteria: SILENCE_OPTIONS }
}

/**
 * The same from its drives: it waits more when they're typing, when it already spoke into the quiet, when it's
 * patient or guarded; it speaks more as the quiet stretches, when it misses them, is outgoing, close, anxious, or
 * asked something; it turns to its own things when bored or curious. Probabilities.
 */
export function silenceByRules(s: MindState, sil: Silence, now: number): Record<string, number> {
  const t = s.self.traits
  const bond = userBond(s)
  const u = Object.fromEntries(urgencies(s).map((x) => [x.name, x.urgency]))
  const scale = sil.voice ? 20 * SEC : 3 * MIN
  const grown = 1 - Math.exp(-sil.felt / scale)
  const typing = sil.typing && now - sil.typing < 10 * SEC ? 1 : 0
  const raw = {
    wait: 0.9 - 0.5 * grown + 0.3 * t.conscientiousness + 0.2 * (1 - t.extraversion) + 0.6 * sil.unanswered + 0.3 * (bond?.avoidance ?? 0) + 2 * typing + (isAsleep(s.body) ? 1 : 0),
    speak: Math.max(0.02, (0.1 + grown) * (0.3 + 0.5 * t.extraversion + 0.4 * (u.connection ?? 0) + 0.3 * (bond?.closeness ?? 0) + 0.4 * (bond?.anxiety ?? 0)) + (sil.asked ? 0.15 * grown : 0) - 0.25 * sil.unanswered),
    own: 0.04 + grown * (0.3 * (u.stimulation ?? 0) + 0.25 * t.openness + 0.15 * (u.understanding ?? 0))
  }
  const total = raw.wait + raw.speak + raw.own || 1
  return { wait: raw.wait / total, speak: raw.speak / total, own: raw.own / total }
}

/**
 * The inner note for the conscious self when it chose to act: how long it's been quiet, how it feels, what it leaned
 * towards — and that it's entirely its own choice what (if anything) it does. `<quiet>` = it chose nothing.
 */
export function urgeNote(sil: Silence, now: number, lean: 'speak' | 'own', userName?: string): string {
  const lines = [
    `[Your own moment — nobody asked you anything. ${silenceWords(sil, now, userName)}`,
    lean === 'speak' ? 'You feel like saying something.' : 'You feel like doing something of your own with this moment.',
    `It's up to you what you do: say anything you like — or nothing; carry the conversation on, check on them, bring something up, suggest something, think out loud, use your tools to do something, or simply keep waiting. Don't mention this note. If you'd rather stay quiet after all, reply with exactly <quiet>.]`
  ]
  return lines.join(' ')
}

/** A reply that chose nothing. */
export const QUIET = /^\s*<\s*quiet\s*\/?\s*>\s*$/i

/** Its last words asked them something. */
export const asksThem = (text: string): boolean => /\?\s*["”’)]?\s*$/.test(text.trim()) || /\?\s+\S{0,3}$/.test(text.trim())
