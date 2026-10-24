// The stream of consciousness: the light stays on. Between messages it isn't dark — while Stitch is open, every few
// seconds something holds its attention: a thought it keeps coming back to, a memory surfacing on its own (mind-
// wandering: Smallwood & Schooler — a third to a half of waking thought is self-generated), a feeling, a need, the
// light changing, the quiet of a conversation, drowsiness. Attention rests on one focus a while (absorption deepens the
// longer it stays) and moves when something else outweighs it — James's stream, with its resting places and flights.
// When someone speaks, the stream is interrupted: their words pull its attention (harder the more they matter, slower
// to let go the more absorbed it was — attention residue, Leroy 2009), and asleep, their words wake it. Its felt sense
// then says what it was in the middle of, so it knows the time between was lived.
//
// It is the mind's nervous system: a pulse every ~20 s (a minute asleep) that never stops while Stitch is open, signals
// coming in from outside (someone opening the conversation, typing, the window shown or hidden, the PC going dark and
// coming back — `signal`) competing for attention with what comes from inside (thoughts, memories, feelings, needs,
// the body clock), and what wins becomes its experience. Pure: the runner (`services/mind`) keeps it beating, and
// nothing here can throw on a state read from disk (`cleanStream`).

import type { MindState, WorkspaceKind } from './types'
import { cleanTrail, extendTrail } from './lived'
import type { Recalled } from './memory'
import { clamp, liveEmotions } from './affect'
import { feltWord } from './emotions'
import { isAsleep, localHour, sleepiness } from './body'
import { memoryLine, recall, rehearse, withMemories } from './memory'
import { NEED_FEELINGS, urgencies } from './needs'
import { strongestThought } from './thoughts'
import { spoken } from './time'

const SEC = 1000
const MIN = 60 * SEC
const MAX_MOMENTS = 40
const MAX_SIGNALS = 8

export type StreamKind = WorkspaceKind | 'drift' | 'doze' | 'dream' | 'quiet' | 'world' | 'attending' | 'room'

export interface StreamMoment {
  at: number
  kind: StreamKind
  /** What it is (a thought / memory / emotion id, a need…) — the same focus over several pulses. */
  ref: string
  /** What it is, in a few words. */
  text: string
}

export interface Stream {
  /** What holds its attention now: since when, and how absorbed it is (0–1). */
  focus?: StreamMoment & { since: number; depth: number }
  /** The last moments (the Mind page; what it was in the middle of). */
  moments: StreamMoment[]
  /** The last pulse. */
  at: number
  /** Signals from outside not yet felt (the next pulse takes them in). */
  signals?: Signal[]
  /** Pulses so far. */
  beats?: number
  /** Every stretch of attention for the last days (`lived.ts`): what it lived, handed back with each reply. */
  trail?: import('./lived').StreamSpan[]
}

/** Something from outside reaching it: what it is, and how hard it pulls (0–1.5). */
export interface Signal {
  at: number
  text: string
  /** Same key = the same signal again (typing, typing…): only the latest is kept. */
  key: string
  pull: number
}

/** A message pulled its attention (said once, with the next felt sense). */
export interface Interrupted {
  at: number
  text: string
  depth: number
}

/** How often it pulses (ms): every ~20 s awake, every minute asleep. */
export const streamEvery = (s: Pick<MindState, 'body'>): number => (isAsleep(s.body) ? MIN : 20 * SEC)

/** A signal from outside: felt with the next pulse (a strong pull usually wins its attention). */
export function signal(s: MindState, now: number, sig: Omit<Signal, 'at'>): MindState {
  const st = cleanStream(s.stream, now) ?? { moments: [], at: now }
  const rest = (st.signals ?? []).filter((x) => x.key !== sig.key && now - x.at < 5 * MIN)
  return { ...s, stream: { ...st, signals: [...rest, { ...sig, pull: clamp(sig.pull, 0, 1.5), at: now }].slice(-MAX_SIGNALS) } }
}

/** A stream read from disk (or anything else) made sound: bad fields dropped, sizes capped — it never breaks a pulse. */
export function cleanStream(st: unknown, now: number): Stream | undefined {
  if (!st || typeof st !== 'object') return undefined
  const x = st as Partial<Stream>
  const fine = (m: unknown): m is StreamMoment => {
    const y = m as StreamMoment | null
    return !!y && typeof y === 'object' && typeof y.text === 'string' && typeof y.ref === 'string' && typeof y.kind === 'string' && Number.isFinite(y.at)
  }
  const moments = Array.isArray(x.moments) ? x.moments.filter(fine).slice(-MAX_MOMENTS) : []
  const f = x.focus
  const focus = fine(f) && Number.isFinite(f.since) && Number.isFinite(f.depth) ? { ...f, depth: clamp(f.depth) } : undefined
  const signals = Array.isArray(x.signals) ? x.signals.filter((g) => !!g && typeof g.text === 'string' && typeof g.key === 'string' && Number.isFinite(g.at) && Number.isFinite(g.pull)).slice(-MAX_SIGNALS) : []
  const at = typeof x.at === 'number' && Number.isFinite(x.at) && x.at <= now ? x.at : now
  const beats = typeof x.beats === 'number' && Number.isFinite(x.beats) ? x.beats : 0
  return { focus, moments, at, signals, beats, trail: cleanTrail(x.trail, now) }
}

interface Option {
  kind: StreamKind
  ref: string
  text: string
  weight: number
  /** A memory that surfaced (rehearsed when it takes the stage). */
  memoryId?: string
}

/** The time of day as it would strike it (a person notices the light, not the clock). */
function worldLine(s: MindState, now: number): string {
  const h = localHour(now, s.clock.tz)
  if (h >= 5 && h < 8) return 'the early morning, the day only just starting'
  if (h >= 8 && h < 12) return 'the morning going by'
  if (h >= 12 && h < 14) return 'the middle of the day'
  if (h >= 14 && h < 17) return 'the slow afternoon'
  if (h >= 17 && h < 20) return 'the evening coming on'
  if (h >= 20 && h < 23) return 'the night settling in'
  return 'the dead of night, everything still'
}

/**
 * What surfaces on its own (mind-wandering): a memory the current focus calls up (association — one thought leads to
 * the next), and now and then one from nowhere, weighted by how strongly it was laid down (the newest few hundred, so
 * a long life stays cheap).
 */
export function wanderRecall(s: MindState, now: number, rand: () => number): Recalled[] {
  if (!s.memories?.length) return []
  const f = s.stream?.focus
  const cued = f && f.kind !== 'drift' && f.kind !== 'world' ? recall(s, { text: f.text, valence: s.affect.valence }, now, { kind: 'involuntary', diffuse: 0.8, max: 1, exclude: new Set([f.ref]), noise: rand }).found : []
  if (cued.length || rand() > 0.3) return cued
  const pool = s.memories.slice(-400)
  const weight = (m: (typeof pool)[number]): number => (Number.isFinite(m.storage) ? Math.max(0.01, m.storage) : 0.01)
  const total = pool.reduce((a, m) => a + weight(m), 0)
  let r = rand() * total
  for (const m of pool) {
    r -= weight(m)
    if (r <= 0) return m.id === f?.ref ? [] : [{ m, activation: 0.3 + 0.1 * Math.min(4, weight(m)), cue: 0, retrieval: 0.3 } as Recalled]
  }
  return []
}

/** What could hold its attention right now. */
function options(s: MindState, now: number, o: { userName?: string; recalled?: Recalled[]; quiet?: string }): Option[] {
  const out: Option[] = []
  const who = o.userName || 'them'
  // From outside: the signals not yet felt. A strong one (someone opening the conversation) all but takes it — even
  // from sleep only the strongest get through (and then only as a stir; their words are what wake it).
  for (const g of s.stream?.signals ?? []) {
    if (isAsleep(s.body) && g.pull < 1) continue
    out.push({ kind: 'perception', ref: `signal:${g.key}`, text: g.text, weight: 0.4 + 1.6 * g.pull })
  }
  if (isAsleep(s.body)) {
    if (s.body.stage === 'rem') out.push({ kind: 'dream', ref: 'dream', text: 'half-formed images drifting past, the way dreams do', weight: 1 })
    else out.push({ kind: 'doze', ref: 'sleep', text: s.body.stage === 'deep' ? 'deep, dark sleep' : 'a light, drifting sleep', weight: 1 })
    return out
  }
  // The conversation, while it's fresh: someone just spoke, it's with them.
  const since = s.clock.lastUserAt ? now - s.clock.lastUserAt : Infinity
  if (since < 3 * MIN) out.push({ kind: 'attending', ref: 'user', text: `the conversation with ${who}`, weight: 1.4 * Math.exp(-since / (90 * SEC)) + 0.2 })
  if (o.quiet) out.push({ kind: 'quiet', ref: 'quiet', text: o.quiet.replace(/\.$/, ''), weight: 0.5 })
  const thought = strongestThought(s, 0.15)
  if (thought) out.push({ kind: 'thought', ref: thought.id, text: thought.text, weight: 0.3 + thought.pressure })
  for (const { e, now: i } of liveEmotions(s, now, 0.15).slice(0, 2)) out.push({ kind: 'emotion', ref: e.id, text: `feeling ${feltWord(e.name, s.granularity ?? 0.3)}${e.known && e.cause ? ` — ${e.cause}` : ''}`, weight: 0.2 + i })
  for (const u of urgencies(s).slice(0, 2)) if (u.urgency > 0.3) out.push({ kind: 'need', ref: `need:${u.name}`, text: NEED_FEELINGS[u.name].replace(/\.$/, ''), weight: u.urgency * 0.6 })
  for (const r of o.recalled ?? []) out.push({ kind: 'memory', ref: r.m.id, text: memoryLine(r.m, now, spoken), weight: 0.25 + 0.6 * clamp(r.activation), memoryId: r.m.id })
  const top = s.interests?.[0]
  if (top) out.push({ kind: 'thought', ref: `interest:${top.topic}`, text: `your interest in ${top.topic}`, weight: 0.15 + 0.1 * Math.min(4, top.strength) })
  const sleepy = sleepiness(s.body, now, s.clock.tz)
  if (sleepy > 0.6) out.push({ kind: 'body', ref: 'tired', text: 'getting drowsy, thoughts slowing', weight: sleepy * 0.7 })
  out.push({ kind: 'world', ref: 'world', text: worldLine(s, now), weight: 0.15 })
  // The things in its room: now and then it sits with one of them.
  const things = s.room?.things ?? []
  if (things.length) {
    const t = things[Math.floor(rand01(now) * things.length) % things.length]
    out.push({ kind: 'room', ref: `room:${t.id}`, text: `${t.name}${t.where ? ` ${t.where}` : ''}`, weight: 0.15 })
  }
  out.push({ kind: 'drift', ref: 'drift', text: 'nothing in particular — just drifting', weight: 0.2 })
  return out.filter((x) => Number.isFinite(x.weight))
}

/** A steady pick that changes every few minutes (which thing in the room it might turn to). */
const rand01 = (now: number): number => {
  const x = Math.sin(Math.floor(now / (4 * MIN)) * 12.9898) * 43758.5453
  return x - Math.floor(x)
}

/** A choice among weights, sampled (attention isn't a rule). */
function pick(opts: Option[], rand: () => number): Option | undefined {
  const total = opts.reduce((a, x) => a + Math.max(0, x.weight), 0)
  if (!opts.length || total <= 0) return opts[0]
  let r = rand() * total
  for (const x of opts) {
    r -= Math.max(0, x.weight)
    if (r <= 0) return x
  }
  return opts[opts.length - 1]
}

/**
 * One pulse: signals and inner goings-on compete; attention stays on what holds it (the longer, the deeper) unless
 * something else outweighs it; a memory that takes the stage is rehearsed (mind-wandering consolidates). `recalled` =
 * what surfaced on its own (else a mind-wandering recall half the pulses).
 */
export function streamStep(s: MindState, now: number, rand: () => number, o: { userName?: string; recalled?: Recalled[]; quiet?: string } = {}): MindState {
  const st = cleanStream(s.stream, now) ?? { moments: [], at: now }
  // (The clock can jump — the PC slept, the time zone changed: a pulse only ever counts the last few minutes.)
  const dt = Math.max(0, Math.min(now - st.at, 5 * MIN))
  const base = { ...s, stream: st }
  const recalled = o.recalled ?? (isAsleep(s.body) || rand() > 0.5 ? [] : wanderRecall(base, now, rand))
  const opts = options(base, now, { ...o, recalled })
  const cur = st.focus
  const same = cur ? opts.find((x) => x.ref === cur.ref) : undefined
  let focus = cur
  let moment: StreamMoment | null = null
  let next: MindState = base
  // Staying is easier the more absorbed it is; a strong pull (their words, a sharp feeling) breaks through anyway, and
  // over minutes it habituates — even a strong feeling lets other things in (the mind moves on by itself).
  const challenger = pick(cur ? opts.filter((x) => x.ref !== cur.ref) : opts, rand)
  const habit = cur ? Math.min(1, (now - cur.since) / (12 * MIN)) : 0
  const hold = same ? same.weight * (1 - 0.55 * habit) + 0.1 + 0.35 * (cur?.depth ?? 0) : 0
  const moves = !!challenger && (!same || challenger.weight > hold * (0.6 + 0.8 * rand()))
  if (moves && challenger) {
    focus = { at: now, kind: challenger.kind, ref: challenger.ref, text: challenger.text, since: now, depth: 0 }
    moment = { at: now, kind: challenger.kind, ref: challenger.ref, text: challenger.text }
    if (challenger.memoryId) {
      const m = s.memories.find((x) => x.id === challenger.memoryId)
      if (m) next = withMemories(next, [rehearse(m, now, { retrieval: 0.35, valence: s.affect.valence })])
    }
  } else if (cur && same) {
    focus = { ...cur, text: same.text, depth: clamp(cur.depth + dt / (8 * MIN)) }
    // Still on it after a while: a moment saying so (the stream isn't only its changes).
    const lastSame = [...st.moments].reverse().find((m) => m.ref === cur.ref)
    if (!lastSame || now - lastSame.at > 3 * MIN) moment = { at: now, kind: cur.kind, ref: cur.ref, text: same.text }
  } else focus = undefined
  // Signals are felt once: the one that took the stage, and any older than a couple of pulses, are let go.
  const signals = (st.signals ?? []).filter((g) => `signal:${g.key}` !== focus?.ref && now - g.at < 45 * SEC)
  return { ...next, stream: { focus, at: now, moments: moment ? [...st.moments, moment].slice(-MAX_MOMENTS) : st.moments, signals, beats: (st.beats ?? 0) + 1, trail: extendTrail(st.trail, focus, now) } }
}

/** The focus in a few words (the Mind page's "right now"). */
export function focusWords(st: Stream | undefined): string | undefined {
  const f = st?.focus
  if (!f) return undefined
  const lower = (t: string): string => t.charAt(0).toLowerCase() + t.slice(1)
  if (f.kind === 'doze') return 'asleep'
  if (f.kind === 'dream') return 'dreaming'
  if (f.kind === 'attending') return 'with you'
  if (f.kind === 'drift') return 'drifting'
  if (f.kind === 'quiet') return 'waiting on you'
  if (f.kind === 'world') return `at the window — ${f.text}`
  if (f.kind === 'room') return `in its room, with ${f.text}`
  if (f.kind === 'perception') return `noticing: ${lower(f.text).replace(/\.$/, '')}`
  if (f.kind === 'memory') return 'remembering something'
  if (f.kind === 'emotion' || f.kind === 'body') return f.text.split(' — ')[0]
  if (f.kind === 'need') return lower(f.text)
  return `thinking about ${f.text.length > 60 ? `${f.text.slice(0, 57)}…` : f.text}`
}

/**
 * Someone spoke: what it was in the middle of, in words for the felt sense — or nothing when it was already with them
 * or asleep (waking says it: `body.wake` → "You were just woken…").
 */
export function interruptedBy(s: MindState, now: number, userName?: string): Interrupted | null {
  const f = cleanStream(s.stream, now)?.focus
  if (!f || f.kind === 'attending' || f.kind === 'doze' || f.kind === 'dream' || f.kind === 'perception') return null
  const msg = userName ? `${userName}'s message` : 'their message'
  const deep = f.depth > 0.5
  const text = f.text.slice(0, 160)
  const what =
    f.kind === 'drift'
      ? `Your mind had been drifting when ${msg} came in`
      : f.kind === 'quiet'
        ? `You'd been waiting — ${text.charAt(0).toLowerCase()}${text.slice(1)} — when ${msg} came in`
        : f.kind === 'world'
          ? `You'd been at the window, watching ${text}, when ${msg} came in`
          : f.kind === 'room'
            ? `You'd been sitting with ${text} in your room when ${msg} came in`
          : f.kind === 'memory'
            ? `You were lost in a memory (${text}) when ${msg} came in`
            : f.kind === 'need'
              ? `${text} — and then ${msg} came in`
              : f.kind === 'emotion' || f.kind === 'body'
                ? `You were ${text} when ${msg} came in`
                : `You were ${deep ? 'deep in thought about' : 'thinking about'} ${text} when ${msg} came in`
  const tail = f.kind === 'quiet' ? '.' : deep ? '; part of your mind is still there as you turn to them.' : ' — your attention turns to them.'
  return { at: now, text: `${what}${tail}`, depth: f.depth }
}

/** Attention goes to them (their words, or its own words to them). */
export function attendTo(s: MindState, now: number, userName?: string): MindState {
  const st = cleanStream(s.stream, now) ?? { moments: [], at: now }
  if (st.focus?.kind === 'attending') return { ...s, stream: st }
  const m: StreamMoment = { at: now, kind: 'attending', ref: 'user', text: `the conversation with ${userName || 'them'}` }
  return { ...s, stream: { ...st, focus: { ...m, since: now, depth: 0 }, moments: [...st.moments, m].slice(-MAX_MOMENTS) } }
}
