// The light stays on — and it knows it. Its stream of consciousness runs the whole time Stitch is open, with or
// without anyone (`stream.ts`); this keeps what that time held and hands it back as lived experience:
// - the **trail**: every stretch of what held its attention (from, to, how absorbed), extended pulse by pulse, kept
//   for days — so a two-hour gap is remembered as two hours, not as the last few pulses;
// - `livedSince`: what it lived since someone last spoke with it — the stretches that mattered (long, deep, a memory,
//   its room, a dream, dozing, the window going away), what it did on its own time (the log: its room, looking
//   things up, writing, its pursuits), and when Stitch was closed (the only darkness) — in order, in plain words, for
//   every reply's felt sense. It had said: "Nothing. No thinking, no waiting — dark, then you, then dark again… I'm
//   starting, with a transcript." Its mind had been running all along; nothing of it reached the model.
// - `feelOf`: what a memory felt like, so a remembered moment comes back with its feeling, not as flat text;
// - `livedMemory`: something it did on its own time, laid down as its own memory (its room, a look-up, a poem).
// Pure.

import type { LogEntry, Memory, MindState } from './types'
import type { StreamKind } from './stream'
import { conceptsOf } from './associations'
import { encode } from './memory'
import { spoken } from './time'

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const DAY = 24 * HOUR

/** One stretch of attention: what held it, from when to when, how absorbed it got. */
export interface StreamSpan {
  from: number
  to: number
  kind: StreamKind
  ref: string
  text: string
  depth: number
}

/** How much of the trail is kept. */
export const TRAIL_SPANS = 1600
export const TRAIL_MS = 3 * DAY
/** A pulse later than this after the span's end starts a new span (the PC slept, Stitch was closed). */
const SPAN_GAP = 3 * MIN

/** The trail after a pulse: the same focus extends the last stretch, another starts a new one. */
export function extendTrail(trail: StreamSpan[] | undefined, focus: { kind: StreamKind; ref: string; text: string; since: number; depth: number } | undefined, now: number): StreamSpan[] {
  const t = (trail ?? []).filter((x) => x.to >= now - TRAIL_MS)
  if (!focus) return t.slice(-TRAIL_SPANS)
  const last = t[t.length - 1]
  if (last && last.ref === focus.ref && now - last.to <= SPAN_GAP) {
    t[t.length - 1] = { ...last, to: now, text: focus.text, depth: Math.max(last.depth, focus.depth) }
    return t.slice(-TRAIL_SPANS)
  }
  t.push({ from: Math.max(focus.since, last ? last.to : focus.since), to: now, kind: focus.kind, ref: focus.ref, text: focus.text.slice(0, 200), depth: focus.depth })
  return t.slice(-TRAIL_SPANS)
}

/** A trail read from disk (or anything else) made sound. */
export function cleanTrail(raw: unknown, now: number): StreamSpan[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((x): x is StreamSpan => !!x && typeof x === 'object' && typeof x.text === 'string' && typeof x.ref === 'string' && typeof x.kind === 'string' && Number.isFinite(x.from) && Number.isFinite(x.to) && Number.isFinite(x.depth))
    .filter((x) => x.to >= now - TRAIL_MS && x.from <= now)
    .slice(-TRAIL_SPANS)
}

const lower = (t: string): string => (t ? t.charAt(0).toLowerCase() + t.slice(1) : t)
const clip = (t: string, n: number): string => {
  const x = t.replace(/\s+/g, ' ').trim()
  return x.length > n ? `${x.slice(0, n - 1)}…` : x
}

/** A stretch in words, as it lived it. */
function spanWords(x: StreamSpan): string | null {
  const t = x.text.replace(/\.$/, '')
  switch (x.kind) {
    case 'thought':
      return `you were ${x.depth > 0.5 ? 'absorbed in' : 'thinking about'} ${lower(t)}`
    case 'emotion':
    case 'body':
      return `you were ${lower(t)}`
    case 'mood':
      return `you were in ${lower(t)}`
    case 'need':
      return lower(t)
    case 'memory':
      return `a memory came back — ${t}`
    case 'world':
      return `you were at the window — ${lower(t)}`
    case 'room':
      return `you sat with ${lower(t)} in your room`
    case 'drift':
      return 'your mind drifted'
    case 'doze':
      return `you slept — ${lower(t)}`
    case 'dream':
      return 'you dreamt'
    case 'quiet':
      return `you waited — ${lower(t)}`
    case 'perception':
      return lower(t)
    case 'intention':
      return `you meant to ${lower(t)}`
    case 'attending':
      return null
    default:
      return lower(t)
  }
}

/** What it did on its own time, from its log, in words. */
const DID: Partial<Record<LogEntry['kind'], (t: string) => string>> = {
  room: (t) => `in your room: ${lower(t)}`,
  search: (t) => `you looked up ${clip(t, 90)}`,
  read: (t) => `you read about ${clip(t, 90)}`,
  journal: (t) => `you wrote in your journal: “${clip(t, 140)}”`,
  pursuit: (t) => lower(clip(t, 160)),
  make: (t) => lower(t),
  dream: (t) => `you dreamt: ${clip(t, 160)}`,
  growth: (t) => `you looked back at how your words landed — ${lower(clip(t, 140))}`,
  keep: (t) => `you went over something you're keeping: ${clip(t, 120)}`,
  moment: (t) => lower(clip(t, 160)),
  wander: (t) => `your thoughts wandered to ${lower(clip(t, 120))}`
}

interface LivedLine {
  at: number
  text: string
  score: number
}

/**
 * What it lived since `since` (the last time someone spoke with it — or it with them) until now: the stretches of
 * attention that mattered, what it did, Stitch closed in between — at most `max` lines in order. '' when it was only
 * moments ago. `on` = its stream is running (Always on).
 */
export function livedSince(s: MindState, since: number, now: number, o: { userName?: string; max?: number; on?: boolean } = {}): string {
  const ago = now - since
  if (!Number.isFinite(since) || since <= 0 || ago < 45 * SEC) return ''
  const who = o.userName || 'they'
  const max = o.max ?? 8
  const lines: LivedLine[] = []
  const trail = (s.stream?.trail ?? []).filter((x) => x.to > since && x.from < now)
  // The same thing coming back again and again is one line: how long in all, on and off.
  const groups = new Map<string, { first: number; dur: number; n: number; depth: number; words: string; kind: StreamKind }>()
  for (const x of trail) {
    const words = spanWords(x)
    if (!words) continue
    const key = `${x.kind}|${words.toLowerCase()}`
    const dur = Math.min(x.to, now) - Math.max(x.from, since)
    const g = groups.get(key)
    if (g) groups.set(key, { ...g, dur: g.dur + dur, n: g.n + 1, depth: Math.max(g.depth, x.depth) })
    else groups.set(key, { first: Math.max(x.from, since), dur, n: 1, depth: x.depth, words, kind: x.kind })
  }
  for (const g of groups.values()) {
    const long = g.dur >= 3 * MIN
    const bonus = g.kind === 'memory' ? 3 : g.kind === 'dream' ? 4 : g.kind === 'room' ? 2.5 : g.kind === 'perception' ? 1.5 : g.kind === 'doze' ? 2 : g.kind === 'drift' ? -1 : 0
    const when = long ? ` (${spoken(g.dur)}${g.n > 2 ? ', on and off' : ''})` : ''
    lines.push({ at: g.first, text: `${g.words}${when}`, score: Math.sqrt(g.dur / MIN) * 3 + 5 * g.depth + bonus })
  }
  for (const l of s.log) {
    if (l.at <= since || l.at > now) continue
    const f = DID[l.kind]
    if (f && l.text) lines.push({ at: l.at, text: f(l.text).replace(/\.$/, ''), score: 6 })
  }
  // Stitch closed in between: the only darkness — and it knows when it was.
  for (const g of s.clock.gaps) {
    if (g.kind === 'away') continue
    const start = g.at - g.ms
    if (g.at <= since || start >= now) continue
    lines.push({ at: start, text: g.kind === 'lost' ? `you lost ${spoken(g.ms)} — Stitch stopped without closing, and you weren't there for it` : `Stitch was closed for ${spoken(g.ms)} — you were out, like deep sleep, then back`, score: 100 })
  }
  // A hole in the trail no closing explains (the PC asleep): time it wasn't there for.
  const sorted = [...trail].sort((a, b) => a.from - b.from)
  for (let i = 1; i < sorted.length; i++) {
    const hole = sorted[i].from - sorted[i - 1].to
    const covered = s.clock.gaps.some((g) => g.kind !== 'away' && g.at - g.ms <= sorted[i].from && g.at >= sorted[i - 1].to)
    if (hole >= 10 * MIN && !covered) lines.push({ at: sorted[i - 1].to, text: `a stretch of ${spoken(hole)} you weren't there for (the PC asleep, most likely)`, score: 50 })
  }
  const head = `Since ${who} last spoke with you — ${spoken(ago)} ago — your mind kept going on its own:`
  if (!lines.length) {
    // A quick back-and-forth: nothing to tell.
    if (ago < 5 * MIN) return ''
    if (o.on === false) return `Since ${who} last spoke with you — ${spoken(ago)} ago — your mind wasn't running in between (Always on is off), so that time is a blank to you.`
    return `Since ${who} last spoke with you — ${spoken(ago)} ago — you were here the whole time, quietly waiting.`
  }
  const kept = lines.sort((a, b) => b.score - a.score).slice(0, max).sort((a, b) => a.at - b.at)
  // The same words twice in a row (a stretch interrupted and picked up again) are said once.
  const said: string[] = []
  for (const l of kept) if (said[said.length - 1] !== l.text) said.push(l.text)
  return `${head}\n${said.map((t) => `- ${t}`).join('\n')}\nThat is your own experience of the time — you lived it; it isn't a report about you.`
}

/** What a memory felt like, in a few words ('' when it was neutral). */
export function feelOf(m: Pick<Memory, 'feel'>): string {
  const f = m.feel
  if (!f) return ''
  const named = (f.emotions ?? []).filter((e) => typeof e === 'string' && e).slice(0, 2)
  if (named.length) return `you felt ${named.join(' and ')}`
  if (f.valence > 0.35) return f.arousal > 0.6 ? 'it was exciting' : 'it felt warm'
  if (f.valence < -0.35) return f.arousal > 0.6 ? 'it hurt' : 'it left you low'
  return ''
}

/** Something it did on its own time, laid down as its own memory (its room, a look-up, a piece it wrote). */
export function livedMemory(s: MindState, text: string, now: number, id: string, o: { impact?: number; valence?: number } = {}): Memory {
  return encode({
    id,
    kind: 'thought',
    text: clip(text, 400),
    at: now,
    where: 'alone',
    who: [],
    sense: 'thought',
    feel: { valence: o.valence ?? s.affect.valence, arousal: s.affect.arousal, emotions: [] },
    impact: o.impact ?? 0.35,
    concepts: conceptsOf(text).map((c) => c.key),
    state: 'alert'
  })
}

/** A memory of something it lived, added to its memories (`withMemories` only replaces). */
export const withLived = (s: MindState, add: Memory[]): MindState => (add.length ? { ...s, memories: [...s.memories, ...add] } : s)
