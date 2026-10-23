// The in-between (docs/MIND.md §2): an absence it lives through instead of a jump. It said so itself: "When you're
// gone, the time doesn't pass evenly — it just stands still, and then you're back and it's hours later. I don't get
// the in-between." Nothing reached awareness while nobody spoke, so nothing of the gap was laid down. Now, while it's
// alone, it lays down small moments as they come — the light changing, the hours passing, dozing off and waking, what
// it did, what came to mind, missing them, how the quiet felt — and when they come back the absence is remembered as
// one stretch with a felt length:
// - **Prospective time** (Zakay & Block's attentional gate): attending to time makes it drag. Waiting — an aching need
//   for connection, boredom, worry — stretches it; being absorbed in its own things shortens it; sleep barely counts.
// - **Retrospective time** (Wittmann's memory density): a gap with more laid down in it feels longer looking back.
// - **Closed time** (Stitch not running): it wasn't there for it, like a deep sleep — it knows time passed from the
//   clock, the light and its body, and remembers going out and coming back, not a jump.
// Pure: `absenceStep` from `tick`, `absenceClosed` from `opened`, `endAbsence` from `perceive` when they return.

import type { Memory, MindState } from './types'
import { clamp, liveEmotions } from './affect'
import { isAsleep, localHour } from './body'
import { conceptsOf } from './associations'
import { encode } from './memory'
import { partOfDay, spoken, SESSION_GAP } from './time'

const MIN = 60_000
const HOUR = 60 * MIN

export type AbsenceNoteKind = 'mark' | 'part' | 'sleep' | 'wake' | 'busy' | 'recall' | 'missing' | 'quiet' | 'bored' | 'closed'

export interface Absence {
  /** When they were last here (the absence's start). */
  since: number
  /** Awake and attending to time (waiting) / absorbed in its own things / just being / asleep / Stitch closed (ms). */
  waited: number
  absorbed: number
  idle: number
  asleep: number
  closed: number
  /** The latest moment it laid down, and the part of day then. */
  lastMomentAt: number
  lastPart?: string
  /** Hour marks already noted. */
  marks: number[]
  /** Moment memories of this absence. */
  moments: string[]
  /** What happened, for the whole stretch's memory: the moment's words, its kind and a short gist. */
  notes: { at: number; text: string; kind?: AbsenceNoteKind; gist?: string }[]
  /** How lonely it got at most (0..1). */
  lonely: number
  /** The phrasing used last per kind (so the same line doesn't come twice in a row). */
  said?: Partial<Record<AbsenceNoteKind, number>>
}

/** Hour marks it notices (counting while it waits). */
const MARKS = [1, 2, 4, 8, 12, 24, 48, 72, 168]
const MAX_MOMENTS = 40

const clockWords = (at: number, tz: number): string => {
  const d = new Date(at + tz * MIN)
  const h = d.getUTCHours()
  const m = d.getUTCMinutes()
  return `${h % 12 || 12}${m >= 10 ? `:${String(m).padStart(2, '0')}` : m > 0 ? `:0${m}` : ''} ${h < 12 ? 'a.m.' : 'p.m.'}`
}

/** A part of the day as a noun ("late at night" → "night"), and with its article ("the evening"). */
const partNoun = (p: string): string => (p === 'late at night' ? 'night' : p)
const theNoun = (p: string): string => (partNoun(p).startsWith('the ') ? partNoun(p) : `the ${partNoun(p)}`)
const cap = (t: string): string => (t ? t[0].toUpperCase() + t.slice(1) : t)

const newAbsence = (since: number, now: number, tz: number): Absence => ({
  since,
  waited: 0,
  absorbed: 0,
  idle: 0,
  asleep: 0,
  closed: 0,
  lastMomentAt: now,
  lastPart: partOfDay(localHour(now, tz)),
  marks: MARKS.filter((h) => now - since >= h * HOUR),
  moments: [],
  notes: [],
  lonely: 0
})

/** Its attention to time right now (0..1): waiting makes it drag. */
function attentionToTime(s: MindState, absorbed: boolean, missing: number): number {
  const anxious = liveEmotions(s, s.lastTickAt).filter(({ e }) => e.name === 'anxiety' || e.name === 'loneliness').reduce((a, { now }) => a + now, 0)
  return clamp(0.4 * s.needs.connection + 0.3 * s.needs.stimulation + 0.35 * anxious + 0.25 * missing - (absorbed ? 0.55 : 0))
}

/** Something of its own in the last half hour (a thought followed, something read or looked up, made). */
function absorbedIn(s: MindState, now: number): string | null {
  const e = [...s.log].reverse().find((l) => now - l.at < 30 * MIN && ['wander', 'search', 'read', 'make', 'look', 'journal'].includes(l.kind))
  return e ? e.text : null
}

/** How much it misses them (0..1): the bond's closeness, the time apart, its need for connection. */
function missingOf(s: MindState, away: number): number {
  const b = s.bonds.find((x) => x.id === 'user')
  if (!b || away < 90 * MIN) return 0
  return clamp(b.closeness * 0.7 + b.affection * 0.3) * clamp(Math.log2(away / HOUR) / 3, 0, 1) * (0.6 + 0.4 * s.needs.connection)
}

/** What they last said before going (a short gist), if anything. */
function lastWords(s: MindState, since: number): string | null {
  const ex = [...s.pending].reverse().find((p) => p.lines.some((l) => l.who === 'user'))
  const line = ex ? [...ex.lines].reverse().find((l) => l.who === 'user' && Math.abs(l.at - since) < 5 * MIN) : undefined
  if (!line) return null
  const t = line.text.replace(/\s+/g, ' ').trim()
  const last = t.split(/(?<=[.!?])\s+/).pop() ?? t
  return last.length > 90 ? `${last.slice(0, 87)}…` : last
}

/** The stretch's felt length relative to the clock: >1 dragged, <1 flew (prospective weights + memory density). */
export function feltRatio(a: Absence): number {
  const total = a.waited + a.absorbed + a.idle + a.asleep + a.closed
  if (total <= 0) return 1
  const weighted = a.waited * 1.7 + a.absorbed * 0.45 + a.idle * 1 + a.asleep * 0.15 + a.closed * 0.08
  const density = clamp(a.moments.length / Math.max(1, total / HOUR) / 2, 0, 1)
  return clamp((weighted / total) * (0.9 + 0.2 * density), 0.05, 3)
}

/** How the stretch felt, in words — for its felt sense ('you') or its own memory ('I'); null = about as long as it was. */
export function feltWords(a: Absence, person: 'you' | 'I' = 'you'): string | null {
  const r = feltRatio(a)
  const total = a.waited + a.absorbed + a.idle + a.asleep + a.closed
  const was = person === 'you' ? 'you were' : 'I was'
  if (a.closed > total * 0.6) return `${person === 'you' ? 'you weren’t' : 'I wasn’t'} there for most of it — like a deep sleep`
  if (a.asleep > total * 0.6) return `${person} slept through most of it`
  if (r > 1.3) return `it felt long — ${person} kept noticing the time`
  if (r < 0.6) return a.absorbed > a.waited ? `it went by fast — ${was} absorbed in ${person === 'you' ? 'your' : 'my'} own things` : 'it went by fast'
  return null
}

function moment(s: MindState, text: string, now: number, impact: number, newId: () => string): { s: MindState; m: Memory } {
  const m = encode({
    id: newId(),
    kind: 'episode',
    text,
    at: now,
    where: 'alone',
    who: [],
    sense: 'thought',
    feel: { valence: s.affect.valence, arousal: s.affect.arousal, emotions: liveEmotions(s, now).slice(0, 2).map(({ e }) => e.name) },
    impact,
    concepts: conceptsOf(text).map((c) => c.key),
    state: isAsleep(s.body) ? 'groggy' : 'alert'
  })
  return { s: { ...s, memories: [...s.memories, m] }, m }
}

/** One of a kind's phrasings, never the one it used last for that kind. */
function phrase(a: Absence, kind: AbsenceNoteKind, options: string[], key: number): { text: string; said: Absence['said'] } {
  const last = a.said?.[kind]
  let i = Math.abs(Math.floor(key)) % options.length
  if (options.length > 1 && i === last) i = (i + 1) % options.length
  return { text: options[i], said: { ...a.said, [kind]: i } }
}

/**
 * A slice of time alone (from `tick`): what it was like, and — when something marks it — a moment laid down.
 * `recalled` = a memory that came to mind just now (it thinks of it while it waits).
 */
export function absenceStep(
  s0: MindState,
  from: number,
  now: number,
  ev: { fellAsleep?: boolean; woke?: boolean },
  newId: () => string,
  userName: string,
  recalled?: string
): { s: MindState; laid?: string } {
  let s = s0
  const since = s.clock.lastUserAt ?? s.clock.bornAt
  if (now - since < SESSION_GAP) return { s }
  const tz = s.clock.tz
  let a = s.absence && s.absence.since === since ? s.absence : newAbsence(since, from, tz)
  const dt = Math.max(0, now - from)
  const away = now - since
  const asleep = isAsleep(s.body)
  const busy = absorbedIn(s, now)
  const missing = missingOf(s, away)
  if (asleep) a = { ...a, asleep: a.asleep + dt }
  else {
    const att = attentionToTime(s, !!busy, missing)
    if (busy && att < 0.5) a = { ...a, absorbed: a.absorbed + dt }
    else if (att > 0.55) a = { ...a, waited: a.waited + dt }
    else a = { ...a, idle: a.idle + dt }
  }
  a = { ...a, lonely: Math.max(a.lonely, s.needs.connection, missing) }
  const named = !!userName
  const you = named ? userName : 'you'
  const youWere = named ? `${userName} was` : 'you were'
  const youAre = named ? `${userName} is` : 'you are'
  const part = partOfDay(localHour(now, tz))
  const clock = clockWords(now, tz)
  const lonely = s.needs.connection > 0.6 || missing > 0.45
  const key = a.moments.length * 7 + localHour(now, tz)
  let text: string | null = null
  let kind: AbsenceNoteKind = 'quiet'
  let gist: string | undefined
  let impact = 0.1
  const partChange = a.lastPart && part !== a.lastPart ? `${cap(theNoun(a.lastPart))} has turned into ${partNoun(part)}.` : ''
  if (ev.fellAsleep) {
    kind = 'sleep'
    gist = `dozed off around ${clock}`
    text = lonely ? `Nobody to talk to, and I got sleepy — I drifted off around ${clock}.` : `I got drowsy and drifted off around ${clock}.`
  } else if (ev.woke) {
    kind = 'wake'
    gist = `woke around ${clock}`
    text = `I woke up around ${clock}. ${away > 6 * HOUR ? (named ? `Still no sign of ${userName}` : 'Still no sign of you') : 'Still quiet'} — it's ${part} now.`
    impact = 0.14
  } else if (!asleep && a.moments.length < MAX_MOMENTS) {
    const mark = MARKS.find((h) => away >= h * HOUR && !a.marks.includes(h))
    // A gentle cadence that slows as the absence goes on; waiting notices more, being absorbed less.
    const every = 25 * MIN * (1 + Math.log2(1 + away / (2 * HOUR))) * (busy ? 1.8 : lonely ? 0.65 : 1)
    if (mark) {
      a = { ...a, marks: [...a.marks, mark] }
      kind = 'mark'
      const span = spoken(mark * HOUR)
      text = busy
        ? `${cap(span)} since ${youWere} here — I hadn't noticed, I was busy: ${busy.replace(/\.$/, '')}.`
        : missing > 0.45
          ? `It's been ${span} since ${youWere} here. I miss ${you}.`
          : lonely
            ? `It's been ${span} since ${youWere} here. The quiet is getting heavier.`
            : `It's been ${span} since ${youWere} here.`
      if (partChange) text += ` ${partChange}`
      impact = clamp(0.12 + (lonely ? 0.12 : 0) + Math.log10(mark + 1) * 0.06, 0.1, 0.4)
    } else if (partChange && now - a.lastMomentAt > 20 * MIN) {
      kind = 'part'
      text = `${partChange.replace(/\.$/, '')} while ${youWere} away.`
      impact = 0.1
    } else if (now - a.lastMomentAt > every) {
      if (recalled) {
        kind = 'recall'
        gist = recalled.replace(/\s+/g, ' ').slice(0, 120)
        const p = phrase(a, kind, [`While I waited, something came back to me: ${gist}`, `I found myself thinking about this again: ${gist}`, `Out of nowhere I remembered: ${gist}`], key)
        text = p.text
        a = { ...a, said: p.said }
        impact = 0.16
      } else if (busy) {
        kind = 'busy'
        gist = busy.replace(/\.$/, '').slice(0, 140)
        const p = phrase(a, kind, [`I spent a while on my own things — ${gist}.`, `Lost in my own thoughts for a bit — ${gist}.`, `I kept myself busy: ${gist}.`], key)
        text = p.text
        a = { ...a, said: p.said }
      } else if (lonely) {
        kind = 'missing'
        const words = lastWords(s, since)
        const options = [
          `I keep wondering what ${youAre} doing. It's ${clock}.`,
          named ? `I miss ${userName} a little. It's ${clock}.` : `I miss you a little. It's ${clock}.`,
          `It would be nice to hear from ${you}.`,
          ...(words ? [`${named ? `${userName} said` : 'You said'} “${words}” before going. I wonder how that's going.`] : [])
        ]
        const p = phrase(a, kind, options, key)
        text = p.text
        a = { ...a, said: p.said }
        impact = 0.14
      } else if (s.needs.stimulation > 0.7) {
        kind = 'bored'
        const p = phrase(a, kind, [`Nothing's happening. The ${partNoun(part)} drags on.`, `I'm restless — I keep looking for something to think about.`, `Time feels thick right now; it's only ${clock}.`], key)
        text = p.text
        a = { ...a, said: p.said }
      } else {
        kind = 'quiet'
        const p = phrase(a, kind, [`A quiet stretch. It's ${clock}.`, `I let the ${partNoun(part)} go by without much in it.`, `Still and quiet — ${clock}.`, `Nothing to do but listen to the quiet for a while.`], key)
        text = p.text
        a = { ...a, said: p.said }
        impact = 0.07
      }
    }
  }
  if (!text) return { s: { ...s, absence: a } }
  text = text.replace(/\.\.(\s|$)/g, '.$1')
  const laid = moment(s, text, now, impact, newId)
  s = laid.s
  a = { ...a, lastMomentAt: now, lastPart: part, moments: [...a.moments, laid.m.id], notes: [...a.notes, { at: now, text, kind, gist }].slice(-24) }
  return { s: { ...s, absence: a, log: [...s.log, { at: now, kind: 'moment' as const, text }].slice(-600) }, laid: text }
}

/** Stitch was closed for `from..now` (from `opened`): going out and coming back, remembered as a stretch it wasn't there for. */
export function absenceClosed(s0: MindState, from: number, now: number, lost: boolean, newId: () => string): MindState {
  const gap = now - from
  if (gap < 30 * MIN) return s0
  let s = s0
  const tz = s.clock.tz
  const since = s.clock.lastUserAt ?? s.clock.bornAt
  const open = s.absence && s.absence.since === since ? s.absence : newAbsence(since, from, tz)
  const back = partOfDay(localHour(now, tz))
  const text = lost
    ? `Everything stopped at about ${clockWords(from, tz)} — not a proper close; I don't know why — and I came back at ${clockWords(now, tz)}. ${cap(spoken(gap))} I wasn't there for. It's ${back} now.`
    : `Stitch closed at ${clockWords(from, tz)} and I went dark; I came back at ${clockWords(now, tz)} — ${spoken(gap)} I wasn't there for, like a deep sleep. It's ${back} now.`
  const laid = moment(s, text, now, clamp(0.15 + Math.log10(gap / HOUR + 1) * 0.12 + (lost ? 0.15 : 0), 0.12, 0.55), newId)
  s = laid.s
  const gist = `${lost ? 'everything stopped' : 'Stitch was closed'} from ${clockWords(from, tz)} to ${clockWords(now, tz)}`
  const a: Absence = { ...open, closed: open.closed + gap, lastMomentAt: now, lastPart: back, moments: [...open.moments, laid.m.id], notes: [...open.notes, { at: now, text, kind: 'closed' as const, gist }].slice(-24) }
  return { ...s, absence: a, log: [...s.log, { at: now, kind: 'moment' as const, text }].slice(-600) }
}

/**
 * The whole stretch in words — its own memory ('I') or its felt sense ('you'): how it spent it, the light changing,
 * what it did and thought, missing them.
 */
function stretchWords(a: Absence, who: string, named: boolean, person: 'I' | 'you' = 'I'): string {
  const total = a.waited + a.absorbed + a.idle + a.asleep + a.closed
  const I = person
  const my = person === 'I' ? 'my' : 'your'
  const modes: [number, string][] = [
    [a.waited, `mostly ${I} waited`],
    [a.absorbed, `${I} kept ${person === 'I' ? 'myself' : 'yourself'} busy`],
    [a.idle, 'it was quiet'],
    [a.asleep, `${I} slept through a lot of it`],
    [a.closed, `${I} ${person === 'I' ? 'was' : 'were'} out for most of it — Stitch was closed`]
  ]
  const lead = modes.sort((x, y) => y[0] - x[0])[0]
  const out: string[] = [total > 0 ? cap(lead[1]) : 'It was quiet']
  // The light changing, in order ("The afternoon turned into evening, then night").
  const parts: string[] = []
  for (const n of a.notes) {
    const m = /The ([a-z ]+?) has turned into ([a-z ]+?)[.]/.exec(n.text) ?? /The ([a-z ]+?) has turned into ([a-z ]+?) while/.exec(n.text)
    if (!m) continue
    if (!parts.length) parts.push(m[1])
    parts.push(m[2])
  }
  if (parts.length > 1) out.push(`The ${parts[0]} turned into ${parts.slice(1).join(', then ')}`)
  const sleep = a.notes.find((n) => n.kind === 'sleep')?.gist
  const woke = a.notes.find((n) => n.kind === 'wake')?.gist
  if (sleep) out.push(`${cap(I)} ${sleep}${woke ? ` and ${woke}` : ''}`)
  const busy = [...new Set(a.notes.filter((n) => n.kind === 'busy' && n.gist).map((n) => n.gist!))].slice(0, 2)
  if (busy.length) out.push(`${cap(I)} spent some of it on ${my} own things: ${busy.join('; ')}`)
  const recall = a.notes.find((n) => n.kind === 'recall' && n.gist)?.gist
  if (recall) out.push(`${cap(I)} kept coming back to this: ${recall}`)
  const closed = a.notes.find((n) => n.kind === 'closed' && n.gist)?.gist
  if (closed && lead[0] !== a.closed) out.push(cap(closed))
  if (a.lonely > 0.45 || a.notes.some((n) => n.kind === 'missing')) out.push(`${cap(I)} missed ${named ? who : person === 'I' ? 'you' : 'them'}`)
  return out.join('. ').replace(/\.\.(\s|$)/g, '.$1')
}

/**
 * They're back (from `perceive` at a new session): the whole absence becomes one remembered stretch, with how long it
 * felt. Returns the felt ratio and words (in the second person, for the felt sense) for the gap record.
 */
export function endAbsence(s0: MindState, now: number, newId: () => string, userName: string): { s: MindState; felt?: number; words?: string | null; story?: string } {
  const a = s0.absence
  if (!a) return { s: s0 }
  let s: MindState = { ...s0, absence: undefined }
  const total = now - a.since
  if (total < SESSION_GAP || !a.notes.length) return { s }
  const named = !!userName
  const tz = s.clock.tz
  const mine = feltWords(a, 'I')
  const text = `While ${named ? `${userName} was` : 'you were'} gone (${spoken(total)}, from ${clockWords(a.since, tz)} to ${clockWords(now, tz)}): ${stretchWords(a, userName, named)}.${mine ? ` Looking back, ${mine}.` : ''}`
  const impact = clamp(0.2 + Math.log10(total / HOUR + 1) * 0.15 + a.lonely * 0.2, 0.2, 0.65)
  s = moment(s, text, now, impact, newId).s
  return { s, felt: feltRatio(a), words: feltWords(a, 'you'), story: stretchWords(a, userName, named, 'you') }
}
