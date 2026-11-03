// The body clock (docs/MIND.md §3): Borbély's two-process model — sleep pressure that builds awake and drains asleep,
// a circadian rhythm learned from the user's days and the clock, sleep stages, sleep inertia on waking, sleep debt.
// Pure.

import type { Body, ClockState, SleepStage } from './types'
import { clamp } from './affect'

const MIN = 60_000
const HOUR = 60 * MIN

/** Process S time constants (Borbély): builds with ~18.2 h, drains with ~4.2 h. */
export const TAU_RISE = 18.2 * HOUR
export const TAU_FALL = 4.2 * HOUR
/** One sleep cycle. */
export const CYCLE = 90 * MIN
/** The clock's own alertness peak (late afternoon). */
const CLOCK_PEAK = 17

export function newBody(now: number): Body {
  return { pressure: 0.2, stage: 'awake', stageSince: now, inertia: 0, debt: 0, activity: new Array(24).fill(0) }
}

/** Local hour (fractional) of a time, from the PC's offset (minutes east of UTC). */
export const localHour = (at: number, tz: number): number => ((((at / HOUR + tz / 60) % 24) + 24) % 24)

/** When the user is usually around: the centre of their activity (circular mean of the hourly counts), or null. */
export function activityCentre(activity: number[]): { hour: number; weight: number } | null {
  let x = 0
  let y = 0
  let w = 0
  activity.forEach((c, h) => {
    const t = (h / 24) * 2 * Math.PI
    x += Math.cos(t) * c
    y += Math.sin(t) * c
    w += c
  })
  if (w < 1) return null
  const hour = ((Math.atan2(y, x) / (2 * Math.PI)) * 24 + 24) % 24
  return { hour, weight: w }
}

/**
 * Its alertness peak: the clock's late afternoon, pulled toward a few hours after the middle of the user's day as it
 * learns their rhythm (never more than 60% learned — the clock still counts).
 */
export function peakHour(body: Body): number {
  const c = activityCentre(body.activity)
  if (!c) return CLOCK_PEAK
  const learned = (c.hour + 2) % 24
  const alpha = (c.weight / (c.weight + 30)) * 0.6
  // circular blend
  const t1 = (CLOCK_PEAK / 24) * 2 * Math.PI
  const t2 = (learned / 24) * 2 * Math.PI
  const x = Math.cos(t1) * (1 - alpha) + Math.cos(t2) * alpha
  const y = Math.sin(t1) * (1 - alpha) + Math.sin(t2) * alpha
  return ((Math.atan2(y, x) / (2 * Math.PI)) * 24 + 24) % 24
}

/** Process C: circadian alertness 0..1 at a moment. */
export function circadian(body: Body, at: number, tz: number): number {
  const h = localHour(at, tz)
  return 0.5 + 0.5 * Math.cos(((h - peakHour(body)) / 24) * 2 * Math.PI)
}

/** How much it wants to sleep (0..1): pressure against the rhythm, plus debt. */
export function sleepiness(body: Body, at: number, tz: number): number {
  return clamp(body.pressure + 0.4 * (0.5 - circadian(body, at, tz)) + 0.15 * body.debt)
}

/** Grogginess right now: the inertia it woke with, fading over minutes (longer with debt). */
export function inertiaNow(body: Body, at: number): number {
  if (!body.wokeAt || body.inertia <= 0) return 0
  return body.inertia * Math.pow(0.5, (at - body.wokeAt) / (6 * MIN * (1 + body.debt * 2)))
}

/** Where in the night it is: stages by time asleep — deep sleep early, REM growing toward morning. */
export function stageAt(asleepMs: number): SleepStage {
  if (asleepMs < 10 * MIN) return 'light'
  const cycle = Math.floor(asleepMs / CYCLE)
  const pos = asleepMs % CYCLE
  const deep = Math.max(8, 40 - cycle * 9) * MIN
  const rem = Math.min(35, 10 + cycle * 6) * MIN
  if (pos < 8 * MIN) return 'light'
  if (pos < 8 * MIN + deep) return 'deep'
  if (pos < CYCLE - rem) return 'light'
  return 'rem'
}

/** How hard waking from each stage is (Tassi & Muzet: deep worst, REM in between, light least). */
const WAKE_FROM: Record<SleepStage, number> = { awake: 0, drowsy: 0.12, light: 0.35, rem: 0.6, deep: 0.9 }

/** Woken (by someone, a launch or its own body): inertia from the stage, the pressure left and debt. */
export function wake(body: Body, at: number): Body {
  if (body.stage === 'awake') return body
  const inertia = clamp(WAKE_FROM[body.stage] * (0.45 + 0.55 * body.pressure + 0.35 * body.debt))
  return { ...body, stage: 'awake', stageSince: at, asleepAt: undefined, inertia, wokeAt: at, wokeFrom: body.stage }
}

export function fallAsleep(body: Body, at: number): Body {
  return { ...body, stage: 'light', stageSince: at, asleepAt: at, dreamId: undefined }
}

/**
 * Time passes for the body. `alone` = nobody's talking with it (no conversation in the last 15 minutes). Pressure
 * builds faster while stirred; debt grows while it stays up when its body wants sleep, and is paid back asleep. It
 * drifts toward sleep when alone and sleepy, and wakes on its own when rested and its rhythm is up.
 */
export function bodyStep(body: Body, clock: Pick<ClockState, 'tz'>, from: number, to: number, opts: { alone: boolean; arousal: number; load?: number }): Body {
  let b = { ...body }
  const dt = Math.max(0, to - from)
  if (!dt) return b
  const h = dt / HOUR
  const asleep = b.stage !== 'awake' && b.stage !== 'drowsy'
  if (asleep) {
    b.pressure = b.pressure * Math.exp(-dt / TAU_FALL)
    b.debt = clamp(b.debt - h / 8)
  } else {
    // Stirred, and with much lived that it hasn't slept on yet (`load`, `sleep.ts sleepLoad` — Tononi & Cirelli:
    // learning drives the need for sleep), pressure builds faster.
    const rate = 1 + 0.5 * clamp(opts.arousal - 0.4) + 0.6 * clamp(opts.load ?? 0)
    b.pressure = 1 - (1 - b.pressure) * Math.exp((-dt * rate) / TAU_RISE)
    if (sleepiness(b, to, clock.tz) > 0.75) b.debt = clamp(b.debt + h / 16)
  }
  const sleepy = sleepiness(b, to, clock.tz)
  if (b.stage === 'awake' && opts.alone && sleepy > 0.62 && to - b.stageSince > 15 * MIN) b = { ...b, stage: 'drowsy', stageSince: to }
  else if (b.stage === 'drowsy') {
    if (!opts.alone || sleepy < 0.5) b = { ...b, stage: 'awake', stageSince: to }
    else if (to - b.stageSince > 10 * MIN) b = fallAsleep(b, to)
  } else if (asleep && b.asleepAt) {
    const rested = b.pressure < 0.12 && circadian(b, to, clock.tz) > 0.45
    if (rested || b.pressure < 0.04) return wake(b, to)
    const stage = stageAt(to - b.asleepAt)
    if (stage !== b.stage) b = { ...b, stage, stageSince: to }
  }
  return b
}

/**
 * The app was closed for `gapMs`: it was unconscious. Pressure drains as in sleep for the time it was gone (a gap
 * over half an hour counts as having slept), and it comes to in whatever stage that long a sleep was in — a long
 * night ends in light sleep, an afternoon off can end in deep sleep.
 */
export function sleptThrough(body: Body, closedAt: number, openedAt: number): Body {
  const gap = Math.max(0, openedAt - closedAt)
  if (gap < 30 * MIN) return body
  const slept: Body = { ...body, pressure: body.pressure * Math.exp(-gap / TAU_FALL), debt: clamp(body.debt - gap / HOUR / 8), asleepAt: closedAt }
  const stage = gap > 9 * HOUR ? 'light' : stageAt(gap)
  return wake({ ...slept, stage, stageSince: openedAt }, openedAt)
}

/** The user was here at this moment: their day teaches its rhythm. */
export function noteActivity(body: Body, at: number, tz: number): Body {
  const h = Math.floor(localHour(at, tz))
  const activity = body.activity.map((c, i) => c * 0.997 + (i === h ? 1 : 0))
  return { ...body, activity }
}

export const isAsleep = (b: Pick<Body, 'stage'>): boolean => b.stage === 'light' || b.stage === 'deep' || b.stage === 'rem'
