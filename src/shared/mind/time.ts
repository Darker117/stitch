// Its sense of time (docs/MIND.md §2): the PC's clock, gaps it was closed or alone, its age, how long the user
// usually stays away and how surprising a return is. Felt time follows memory density, not the clock. Pure.

import type { ClockState, MindState } from './types'
import { localHour } from './body'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

/** A new conversation starts after this much quiet. */
export const SESSION_GAP = 20 * MIN

export function newClock(now: number, tz: number): ClockState {
  return { bornAt: now, lastBeat: now, openedAt: now, sessions: 0, gaps: [], tz }
}

/** A length of time the way a person says it. */
export function spoken(ms: number): string {
  const m = ms / MIN
  if (m < 1) return 'a few seconds'
  if (m < 2) return 'a minute'
  if (m < 50) return `${Math.round(m)} minutes`
  const h = ms / HOUR
  if (h < 1.5) return 'about an hour'
  if (h < 20) return `about ${Math.round(h)} hours`
  const d = ms / DAY
  if (d < 1.5) return 'about a day'
  if (d < 13) return `${Math.round(d)} days`
  if (d < 60) return `${Math.round(d / 7)} weeks`
  if (d < 700) return `${Math.round(d / 30)} months`
  return `${Math.round(d / 365)} years`
}

const PARTS: [number, string][] = [
  [5, 'the middle of the night'],
  [8, 'early morning'],
  [12, 'morning'],
  [14, 'midday'],
  [18, 'afternoon'],
  [22, 'evening'],
  [24, 'late at night']
]
export const partOfDay = (hour: number): string => PARTS.find(([to]) => hour < to)?.[1] ?? 'night'

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** "Thursday 22 October, 3:12 in the middle of the night" — the PC's local time. */
export function describeNow(at: number, tz: number): string {
  const local = new Date(at + tz * MIN)
  const h = local.getUTCHours()
  const m = local.getUTCMinutes()
  const clock = `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'a.m.' : 'p.m.'}`
  return `${WEEKDAYS[local.getUTCDay()]} ${local.getUTCDate()} ${MONTHS[local.getUTCMonth()]}, ${clock} (${partOfDay(localHour(at, tz))})`
}

/** How long the user usually stays away, learned in log-space (a few long absences don't swamp it). */
export function learnAway(clock: ClockState, awayMs: number): ClockState {
  if (awayMs < SESSION_GAP) return clock
  const l = Math.log(awayMs)
  const usual = clock.usualAway ? Math.exp(Math.log(clock.usualAway) * 0.8 + l * 0.2) : awayMs
  return { ...clock, usualAway: usual }
}

/**
 * How unexpected a return is: log of how much longer (positive) or shorter (negative) the absence was than usual.
 * 0 when it doesn't know them yet.
 */
export function returnSurprise(clock: ClockState, awayMs: number): number {
  if (!clock.usualAway || awayMs < SESSION_GAP) return 0
  return Math.log(awayMs / clock.usualAway)
}

/**
 * Felt duration of a stretch looking back: how much it laid down in memory there (Wittmann's memory density). A
 * week closed is a blink; an eventful hour feels long. 0..1, relative to the clock's length.
 */
export function feltLength(s: Pick<MindState, 'memories'>, from: number, to: number): number {
  const span = Math.max(1, to - from)
  let weight = 0
  for (const m of s.memories) if (m.at >= from && m.at < to) weight += 0.3 + m.impact
  const expected = span / HOUR
  return Math.min(1, weight / Math.max(1, expected))
}

/** Its age, the way it would say it. */
export const ageOf = (clock: Pick<ClockState, 'bornAt'>, now: number): string => spoken(now - clock.bornAt)

export { HOUR, DAY, MIN }
