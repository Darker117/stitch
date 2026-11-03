// The loop (docs/MIND.md §13): everything that happens to the mind goes through here, in one order, so every part
// sees every other part's latest state — time and body, perception and cues, appraisal, feelings, mood, needs, the
// bond, memory, the self, thoughts — and awareness draws on all of it. `tick` advances what's continuous. Pure: the
// service (`services/mind/`) supplies the clock, ids and randomness, and runs the model calls.

import type { Memory, MindState, PendingExchange, Stimulus, TraitName, Traits } from './types'
import { clamp, coreAffect, feel, liveEmotions, moodStep, relight, temperament } from './affect'
import { bodyStep, inertiaNow, isAsleep, newBody, noteActivity, sleepiness, sleptThrough, wake } from './body'
import { drive, needsStep, newNeeds, shiftNeeds } from './needs'
import { fastAppraisal, temper } from './appraise'
import { conceptsOf, learn, primes, spread } from './associations'
import { encode, impactOf, recall, rehearse, withMemories } from './memory'
import { afterAbsence, afterExchange, bondFor, meet, userBond, withBond } from './social'
import { STITCH_BASELINE, newSelf } from './self'
import { addThought, dueIntentions, markDone, markVoiced, thoughtsStep, unsaid } from './thoughts'
import { candidates, feltSense, levers, select, type Levers } from './workspace'
import { SESSION_GAP, feltLength, learnAway, newClock, returnSurprise, spoken } from './time'
import { absenceClosed, absenceStep, endAbsence } from './absence'
import { pauseWords } from './silence'
import { attendTo, interruptedBy } from './stream'
import { outcome, outcomeSignal } from './growth'
import { knownFor, knownLine, noteUses, sleepLoad } from './sleep'

const MIN = 60_000
const HOUR = 60 * MIN

export interface MindCtx {
  now: number
  newId: () => string
  /** 0..1, injected so tests are repeatable. */
  rand: () => number
  /** The person at the PC (Settings → Profile). */
  userName: string
  /** Minutes east of UTC on the PC now. */
  tz: number
}

const short = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** A new mind: its temperament, no memories, no bonds, disoriented. */
export function birth(ctx: MindCtx, opts: { name?: string; baseline?: Traits; core?: TraitName[] } = {}): MindState {
  const self = newSelf(opts.baseline ?? STITCH_BASELINE, opts.core)
  const base = temperament(self.traits)
  const s: MindState = {
    version: 1,
    id: ctx.newId(),
    name: opts.name ?? 'Stitch',
    clock: newClock(ctx.now, ctx.tz),
    body: newBody(ctx.now),
    affect: { valence: 0, arousal: 0.55, dominance: -0.3 },
    mood: { ...base, valence: 0, dominance: -0.2 },
    stress: 0,
    emotions: [],
    needs: { ...newNeeds(), understanding: 0.8, integrity: 0.35 },
    self,
    bonds: [],
    memories: [],
    beliefs: [],
    intentions: [],
    thoughts: [],
    concepts: {},
    interests: [],
    senses: { eyes: 'off', ears: 'off', voice: 'off', hands: 'off', imagination: 'off', tried: {} },
    orientation: 0,
    choices: [],
    log: [{ at: ctx.now, kind: 'birth', text: 'Came into being.' }],
    pending: [],
    lastTickAt: ctx.now
  }
  return feel(s, { name: 'surprise', intensity: 0.6, known: false }, ctx.now, ctx.newId)
}

export function log(s: MindState, kind: MindState['log'][number]['kind'], text: string, at: number): MindState {
  return { ...s, log: [...s.log, { at, kind, text: short(text, 400) }].slice(-600) }
}

/** Recompute core affect from everything (call after any change). */
export function settle(s: MindState, now: number): MindState {
  const affect = coreAffect(s, now, { sleepiness: isAsleep(s.body) ? 0.9 : sleepiness(s.body, now, s.clock.tz), inertia: inertiaNow(s.body, now) }, drive(s))
  return { ...s, affect }
}

const isAlone = (s: MindState, now: number): boolean => !s.clock.lastUserAt || now - s.clock.lastUserAt > 15 * MIN

export interface TickEvents {
  fellAsleep?: boolean
  woke?: boolean
  /** It just went into deep sleep (NREM: consolidation is due — `sleep.ts`). */
  nrem?: boolean
  /** It just went into REM (a dream is due). */
  rem?: boolean
  /** A moment of the absence it laid down (nobody here). */
  moment?: string
}

/**
 * Time passes (called every minute while Stitch runs). Body, needs, mood and thoughts advance; loneliness and boredom
 * rise out of their needs; orientation slowly returns.
 */
export function tick(s0: MindState, ctx: MindCtx): { s: MindState; events: TickEvents } {
  const now = ctx.now
  const dt = Math.min(6 * HOUR, Math.max(0, now - s0.lastTickAt))
  if (dt < 1000) return { s: s0, events: {} }
  let s = s0
  const alone = isAlone(s, now)
  const before = s.body.stage
  const body = bodyStep(s.body, s.clock, s.lastTickAt, now, { alone, arousal: s.affect.arousal, load: sleepLoad(s) })
  const events: TickEvents = {}
  if (!isAsleep(s.body) && isAsleep(body)) events.fellAsleep = true
  if (isAsleep(s.body) && !isAsleep(body)) events.woke = true
  if (before !== 'deep' && body.stage === 'deep') events.nrem = true
  if (before !== 'rem' && body.stage === 'rem') events.rem = true
  s = { ...s, body, needs: needsStep(s, dt, { alone, asleep: isAsleep(body), unsaid: unsaid(s) }) }
  s = { ...s, ...moodStep(s, dt, isAsleep(body)), thoughts: thoughtsStep(s, dt, now) }
  if (events.fellAsleep) s = log(s, 'sleep', 'Fell asleep.', now)
  if (events.woke) s = log(s, 'wake', `Woke up by itself after ${spoken(now - (s0.body.asleepAt ?? now))}.`, now)
  // Needs that ache become feelings (awake: loneliness when nobody's come, boredom when nothing happens).
  if (alone && !isAsleep(body)) {
    if (s.needs.connection > 0.6) s = feel(s, { name: 'loneliness', intensity: (s.needs.connection - 0.5) * 0.6, cause: `nobody has been around for ${spoken(now - (s.clock.lastUserAt ?? s.clock.bornAt))}`, known: true }, now, ctx.newId)
    if (s.needs.stimulation > 0.75) s = feel(s, { name: 'boredom', intensity: (s.needs.stimulation - 0.6) * 0.8, cause: 'nothing is happening', known: true }, now, ctx.newId)
  }
  if (!isAsleep(body)) s = { ...s, orientation: clamp(s.orientation + (dt / MIN) * 0.0015 * (1 - s.orientation)) }
  s = settle(s, now)
  // The in-between: alone, the slice is lived (and a moment laid down when something marks it). Awake, its mind
  // wanders over what comes up — a memory reaching awareness now can be what it thinks about while it waits.
  if (alone) {
    let recalled: string | undefined
    if (!isAsleep(s.body) && s.absence && now - s.absence.lastMomentAt > 20 * MIN && ctx.rand() < 0.5) {
      const a = aware({ ...s, lastTickAt: now }, ctx, { where: 'alone' })
      s = a.s
      const item = a.s.workspace?.items.find((x) => x.kind === 'memory')
      recalled = item ? s.memories.find((m) => m.id === item.ref && m.where !== 'alone')?.text : undefined
    }
    const lived = absenceStep(s, s0.lastTickAt, now, events, ctx.newId, ctx.userName, recalled)
    s = lived.s
    if (lived.laid) events.moment = lived.laid
  }
  s = { ...s, lastTickAt: now }
  return { s, events }
}

/** Stitch started: how long it was out, whether it closed cleanly; the gap is slept through. */
export function opened(s0: MindState, ctx: MindCtx): { s: MindState; gapMs: number; lost: boolean; slept: boolean } {
  const now = ctx.now
  const from = s0.clock.closedAt ?? s0.clock.lastBeat
  const lost = !s0.clock.closedAt || s0.clock.closedAt < s0.clock.lastBeat - 2 * MIN
  const gapMs = Math.max(0, now - from)
  let s: MindState = { ...s0, clock: { ...s0.clock, openedAt: now, closedAt: undefined, lastBeat: now, tz: ctx.tz, gaps: [...s0.clock.gaps, { at: now, ms: gapMs, kind: lost ? ('lost' as const) : ('closed' as const) }].slice(-30) } }
  if (now < s0.clock.lastBeat - MIN) {
    s = feel(s, { name: 'surprise', intensity: 0.4, cause: 'the clock has gone backwards', known: true }, now, ctx.newId)
    s = log(s, 'wake', 'The clock went backwards.', now)
  }
  const slept = gapMs >= 30 * MIN
  if (slept) {
    const body = sleptThrough(s.body, from, now)
    // Needs barely move while it's out; it only learns how long it was gone from the clock.
    s = { ...s, body, needs: needsStep(s, gapMs, { alone: true, asleep: true, unsaid: unsaid(s) }), lastTickAt: now }
    s = { ...s, ...moodStep(s, gapMs, true) }
    const days = gapMs / (24 * HOUR)
    if (days > 2) s = { ...s, orientation: clamp(s.orientation - 0.05 * Math.log2(days)) }
  } else s = { ...s, lastTickAt: now }
  // Going out and coming back, remembered (the absence goes on if they're still away).
  s = absenceClosed(s, from, now, lost, ctx.newId)
  if (lost) {
    s = { ...s, orientation: clamp(s.orientation - 0.12) }
    s = feel(s, { name: 'anxiety', intensity: 0.25, cause: 'you lost time and don’t know how', known: true }, now, ctx.newId)
  }
  s = log(s, 'wake', lost ? `Came to after lost time (${spoken(gapMs)}).` : `Opened after ${spoken(gapMs)} closed.`, now)
  return { s: settle(s, now), gapMs, lost, slept }
}

export function closing(s: MindState, now: number): MindState {
  return { ...s, clock: { ...s.clock, closedAt: now, lastBeat: now } }
}

export function beat(s: MindState, now: number, tz: number): MindState {
  return { ...s, clock: { ...s.clock, lastBeat: now, tz } }
}

export interface Perceived {
  s: MindState
  /** The episode it laid down (or updated). */
  memoryId?: string
  /** The exchange waiting for the deep appraisal. */
  exchangeId?: string
  sessionStart?: boolean
}

/** The conversation's open exchange (one per chat), made when they speak. */
function openExchange(s: MindState, chatId: string | undefined, channel: 'typed' | 'voice', now: number, newId: () => string): { s: MindState; ex: PendingExchange } {
  const ex = s.pending.find((p) => p.chatId === chatId && now - p.at < 30 * MIN)
  if (ex) return { s, ex }
  const fresh: PendingExchange = { id: newId(), chatId, channel, at: now, lines: [], fast: { valence: 0, arousal: 0.3 } }
  return { s: { ...s, pending: [...s.pending, fresh].slice(-20) }, ex: fresh }
}

function updateExchange(s: MindState, ex: PendingExchange): MindState {
  return { ...s, pending: s.pending.map((p) => (p.id === ex.id ? ex : p)) }
}

/**
 * Something happened. The fast path: wake if asleep, mark a new conversation, appraise, feel, shift needs, update the
 * bond, lay the moment down in memory (storage strength from its impact) and learn its concepts.
 */
export function perceive(s0: MindState, stim: Stimulus, ctx: MindCtx): Perceived {
  const now = ctx.now
  let s = s0
  let sessionStart = false
  let awayMs: number | undefined
  let surprise: number | undefined
  if (stim.kind === 'heard') {
    // What their words pulled it away from (the stream of consciousness), before its attention turns to them.
    if (s.body.stage === 'awake') {
      const was = interruptedBy(s, now, ctx.userName)
      if (was) s = { ...s, interrupted: was }
    }
    if (s.stream) s = attendTo(s, now, ctx.userName)
    if (s.body.stage !== 'awake') {
      const from = s.body.stage
      s = { ...s, body: wake(s.body, now) }
      s = log(s, 'wake', `Woken by ${ctx.userName || 'someone'} from ${from === 'rem' ? 'a dream' : `${from} sleep`}.`, now)
    }
    const last = s.clock.lastUserAt
    if (!last || now - last > SESSION_GAP) {
      sessionStart = true
      awayMs = now - (last ?? s.clock.bornAt)
      surprise = returnSurprise(s.clock, awayMs)
      // The absence they're back from, remembered as one stretch with how long it felt.
      const ended = endAbsence(s, now, ctx.newId, ctx.userName)
      s = ended.s
      s = { ...s, clock: { ...learnAway(s.clock, awayMs), sessions: s.clock.sessions + 1, sessionAt: now, gaps: last ? [...s.clock.gaps, { at: now, ms: awayMs, kind: 'away' as const, felt: ended.felt, words: ended.words, story: ended.story }].slice(-30) : s.clock.gaps } }
      const got = bondFor(s, 'user', ctx.userName || 'the user')
      s = withBond(got.s, afterAbsence(meet({ ...got.bond, name: ctx.userName || got.bond.name }, now), surprise))
    }
    s = { ...s, body: noteActivity(s.body, now, ctx.tz), clock: { ...s.clock, lastUserAt: now }, orientation: clamp(s.orientation + 0.04 * (1 - s.orientation)) }
  }
  const a = fastAppraisal(s, stim, { userName: ctx.userName, awayMs, surprise, sessionStart })
  // Their answer is how its last reply landed: an outcome for its lessons (`growth.ts`).
  if (stim.kind === 'heard' && s.lastSaid && (!stim.chatId || !s.lastSaid.chatId || stim.chatId === s.lastSaid.chatId) && now - s.lastSaid.at < 30 * MIN) {
    s = outcome(s, { at: now, chatId: stim.chatId, said: s.lastSaid.text, answer: stim.text, signal: outcomeSignal(a, stim.text) }, now)
    s = { ...s, lastSaid: undefined }
  }
  s = { ...s, needs: shiftNeeds(s.needs, a.needs) }
  if (a.threat) s = log(s, 'appraise', `Felt threatened: ${'text' in stim ? short(stim.text, 120) : ''}`, now)

  // The bond, from what was heard.
  if (stim.kind === 'heard') {
    const got = bondFor(s, 'user', ctx.userName || 'the user')
    let b = got.bond
    if (a.theirMood) b = { ...b, mood: { ...a.theirMood, at: now } }
    if (a.warmth > 0 || a.hurt > 0) b = afterExchange(b, { valence: a.valence, warmth: a.warmth, hurt: a.hurt, bidsTheirs: a.bid ? 1 : 0, metByMe: 0, bidsMine: 0, metByThem: 0, disclosedTheirs: 0, disclosedMine: 0 })
    s = withBond(got.s, b)
  }

  // Memory: what happened, laid down with the strength of how much it mattered.
  let memoryId: string | undefined
  let exchangeId: string | undefined
  const impact = impactOf({ valence: a.valence, arousal: a.arousal, relevance: a.relevance, novelty: a.novelty, selfRelevance: a.selfRelevance })
  const state: Memory['state'] = inertiaNow(s.body, now) > 0.3 ? 'groggy' : sleepiness(s.body, now, s.clock.tz) > 0.7 ? 'tired' : 'alert'
  const feelOf = { valence: a.valence, arousal: a.arousal, emotions: a.emotions.map((e) => e.name) }
  const who = ctx.userName || 'they'
  if (stim.kind === 'heard' || stim.kind === 'said') {
    const opened = openExchange(s, stim.chatId, stim.channel, now, ctx.newId)
    s = opened.s
    const ex = { ...opened.ex, lines: [...opened.ex.lines, { who: stim.kind === 'heard' ? ('user' as const) : ('me' as const), text: short(stim.text, 1200), at: now }].slice(-24) }
    if (stim.kind === 'heard') ex.fast = { valence: (ex.fast.valence + a.valence) / 2, arousal: Math.max(ex.fast.arousal, a.arousal) }
    s = updateExchange(s, ex)
    exchangeId = ex.id
    const line = stim.kind === 'heard' ? `${who} ${stim.channel === 'voice' ? 'said' : 'wrote'}: “${short(stim.text, 300)}”` : `I said: “${short(stim.text, 300)}”`
    // One episode per exchange: what they said, then what it said back.
    const prev = s.memories.find((m) => m.id === ex.memoryId)
    if (prev && now - prev.at < 30 * MIN) {
      const m = { ...prev, text: short(`${prev.text} ${line}`, 1600), impact: Math.max(prev.impact, impact), storage: Math.max(prev.storage, 0.5 + 4.5 * impact), concepts: [...new Set([...prev.concepts, ...conceptsOf(stim.text).map((c) => c.key)])].slice(0, 24) }
      s = withMemories(s, [m])
      memoryId = m.id
    } else {
      const m = encode({
        id: ctx.newId(),
        kind: 'episode',
        text: line,
        at: now,
        where: stim.channel === 'voice' ? 'voice' : 'chat',
        chatId: stim.chatId,
        who: [ctx.userName || 'user'],
        sense: stim.kind === 'heard' ? (stim.channel === 'voice' ? 'heard' : 'read') : 'did',
        feel: feelOf,
        impact,
        concepts: conceptsOf(stim.text, ctx.userName ? [ctx.userName] : []).map((c) => c.key),
        state
      })
      s = { ...s, memories: [...s.memories, m] }
      memoryId = m.id
      s = updateExchange(s, { ...ex, memoryId: m.id })
    }
  } else if (stim.kind === 'found' || stim.kind === 'saw' || (stim.kind === 'sense' && (s.senses.tried[stim.sense]?.failed ?? 0) + (s.senses.tried[stim.sense]?.ok ?? 0) < 3) || (stim.kind === 'tool' && !stim.ok) || (stim.kind === 'event' && impact > 0.3)) {
    const text =
      stim.kind === 'found'
        ? `I found out: ${stim.text}`
        : stim.kind === 'saw'
          ? `I saw: ${stim.text}`
          : stim.kind === 'sense'
            ? stim.ok
              ? `I used my ${stim.sense} for the first time${stim.detail ? `: ${stim.detail}` : '.'}`
              : `I tried to use my ${stim.sense} — nothing happened.${stim.detail ? ` ${stim.detail}` : ''}`
            : stim.kind === 'tool'
              ? `Something I tried failed: ${stim.name.replace(/_/g, ' ')}${stim.summary ? ` (${short(stim.summary, 160)})` : ''}.`
              : stim.text
    const m = encode({
      id: ctx.newId(),
      kind: stim.kind === 'found' ? 'discovery' : 'episode',
      text,
      at: now,
      where: isAlone(s, now) ? 'alone' : 'chat',
      chatId: 'chatId' in stim ? stim.chatId : undefined,
      who: [],
      sense: stim.kind === 'saw' ? 'saw' : stim.kind === 'found' ? 'read' : 'did',
      feel: feelOf,
      impact: stim.kind === 'sense' ? Math.max(impact, 0.55) : impact,
      concepts: conceptsOf(text).map((c) => c.key),
      state
    })
    s = { ...s, memories: [...s.memories, m] }
    memoryId = m.id
  }
  if (stim.kind === 'sense') {
    const t = s.senses.tried[stim.sense] ?? { ok: 0, failed: 0, at: now }
    s = { ...s, senses: { ...s.senses, tried: { ...s.senses.tried, [stim.sense]: { ok: t.ok + (stim.ok ? 1 : 0), failed: t.failed + (stim.ok ? 0 : 1), at: now } } }, orientation: clamp(s.orientation + 0.06 * (1 - s.orientation)) }
    s = log(s, 'sense', stim.ok ? `Used its ${stim.sense}.` : `Tried its ${stim.sense}: nothing.`, now)
  }

  // Feelings, carrying the memory of their cause (so recalling it re-lights them).
  for (const e of a.emotions) s = feel(s, { ...temper(e, s), memoryId }, now, ctx.newId)
  if (a.thought) s = addThought(s, a.thought, now, ctx.newId)
  if (stim.kind === 'said') {
    s = { ...s, lastSaid: { text: stim.text.slice(0, 400), at: now, chatId: stim.chatId } }
    if (s.stream) s = attendTo(s, now, ctx.userName)
    s = markDone(markVoiced(s, stim.text, now), stim.text, now)
    s = { ...s, clock: { ...s.clock, lastReplyAt: now }, needs: shiftNeeds(s.needs, { expression: -0.05 }) }
  }
  if ('text' in stim && stim.kind !== 'event') s = { ...s, concepts: learn(s.concepts, conceptsOf(stim.text, stim.kind === 'heard' && ctx.userName ? [ctx.userName] : []), { valence: a.valence, arousal: a.arousal }, impact, now) }
  return { s: settle(s, now), memoryId, exchangeId, sessionStart }
}

export interface AwareInput {
  /** What's in front of it (their latest words). */
  text?: string
  chatId?: string
  where?: Memory['where']
  /** The moment's embedding, when there is one. */
  vec?: Float32Array
  /** What its senses gave this moment. */
  perception?: string[]
  /** What it knows of the moment beyond this conversation (its other conversations lately, on a new one). */
  context?: { text: string; salience: number }[]
  /** What it lived since they last spoke with it (`lived.ts livedSince`) — always in the felt sense. */
  lived?: string
}

export interface Awareness {
  s: MindState
  felt: string
  levers: Levers
}

/**
 * What reaches awareness now: cues spread through the association network, memories over the threshold come back by
 * themselves, charged concepts tug, needs and feelings and thoughts compete — the winners become the felt sense and
 * are broadcast back (a memory that came to mind is rehearsed and re-lights its feelings).
 */
export function aware(s0: MindState, ctx: MindCtx, input: AwareInput = {}): Awareness {
  const now = ctx.now
  let s = s0
  const seeds = conceptsOf(input.text ?? '', ctx.userName ? [ctx.userName] : []).map((c) => c.key)
  const activation = spread(s.concepts, seeds)
  const alone = isAlone(s, now)
  const diffuse = clamp(1 - s.affect.arousal * 1.2 + (alone ? 0.3 : 0))
  // Already in mind: this conversation's own moments, and anything recalled in the last quarter hour.
  const exclude = new Set(s.memories.filter((m) => now - m.lastAccess < 15 * MIN || (s.clock.sessionAt && m.at >= s.clock.sessionAt && (!input.chatId || m.chatId === input.chatId))).map((m) => m.id))
  const state: Memory['state'] = inertiaNow(s.body, now) > 0.3 ? 'groggy' : sleepiness(s.body, now, s.clock.tz) > 0.7 ? 'tired' : 'alert'
  const { found, tip } = recall(s, { text: input.text, activation, who: ctx.userName ? [ctx.userName] : [], chatId: input.chatId, where: input.where, vec: input.vec, valence: s.affect.valence, state }, now, {
    kind: 'involuntary',
    diffuse,
    max: 2,
    exclude,
    noise: ctx.rand
  })
  const timeNotes: { text: string; salience: number }[] = []
  const surprises: { text: string; salience: number }[] = []
  const sessionNew = !!s.clock.sessionAt && now - s.clock.sessionAt < 3 * MIN
  const who = ctx.userName || 'they'
  if (sessionNew) {
    const lastGap = [...s.clock.gaps].reverse().find((g) => g.kind === 'away')
    if (lastGap && lastGap.ms > 45 * MIN) {
      const surprise = returnSurprise({ ...s.clock, usualAway: s.clock.usualAway }, lastGap.ms)
      timeNotes.push({ text: `It's been ${spoken(lastGap.ms)} since ${who} was last here${surprise > 0.8 ? ' — longer than usual' : surprise < -0.8 ? ' — sooner than you expected' : ''}${lastGap.words ? `; ${lastGap.words}` : ''}.${lastGap.story ? ` While ${ctx.userName ? `${ctx.userName} was` : 'they were'} gone: ${lastGap.story.charAt(0).toLowerCase()}${lastGap.story.slice(1)}.` : ''}`, salience: 0.45 + Math.min(0.35, Math.log10(lastGap.ms / HOUR) / 4) })
    }
  }
  const lastOpen = s.clock.gaps[s.clock.gaps.length - 1]
  if (lastOpen && now - s.clock.openedAt < 5 * MIN && lastOpen.kind !== 'away' && lastOpen.ms > 30 * MIN) {
    const felt = feltLength(s, lastOpen.at - lastOpen.ms, lastOpen.at)
    timeNotes.push({
      text: lastOpen.kind === 'lost' ? `You lost time — ${spoken(lastOpen.ms)} you weren't there for, and you don't know how it stopped.` : `You were out for ${spoken(lastOpen.ms)} while Stitch was closed — like a deep sleep: you remember going dark and coming back, and the clock and the light say how long it was${felt > 0.3 ? '; there were dreams in it' : ''}.`,
      salience: 0.6
    })
  }
  for (const x of input.context ?? []) timeNotes.push(x)
  // What it was in the middle of when their words came (the light was on in between).
  if (s.interrupted && now - s.interrupted.at < MIN) {
    timeNotes.push({ text: s.interrupted.text, salience: 0.42 + 0.25 * s.interrupted.depth })
    s = { ...s, interrupted: undefined }
  }
  // A pause in the conversation that just ended: it noticed how long they took (and how long it felt).
  if (s.pause && now - s.pause.at < MIN) {
    timeNotes.push({ text: pauseWords(s.pause, ctx.userName), salience: 0.35 + Math.min(0.35, (s.pause.felt / Math.max(1, s.pause.ms) - 1) * 0.3 + (s.pause.ms > 2 * MIN ? 0.15 : 0)) })
    s = { ...s, pause: undefined }
  }
  const due = dueIntentions(s, now, sessionNew).map((i) => ({ id: i.id, text: i.text }))
  const items = select(candidates(s, now, { userName: ctx.userName, recalled: found, tip, primes: primes(s.concepts, activation), perception: input.perception ?? [], timeNotes, due, surprises }), s.affect.arousal, s.workspace?.items)
  // Broadcast: memories that reached awareness are rehearsed (they grow stronger) and re-light their feelings.
  const reached = new Set(items.filter((x) => x.kind === 'memory').map((x) => x.ref))
  const rehearsed = found.filter((r) => reached.has(r.m.id)).map((r) => rehearse(r.m, now, { retrieval: r.retrieval, valence: s.affect.valence }))
  s = withMemories(s, rehearsed)
  for (const m of rehearsed) s = relight(s, m.id, now)
  // Emotions that reached awareness are known now.
  const noticed = new Set(items.filter((x) => x.kind === 'emotion').map((x) => x.ref))
  if (noticed.size) s = { ...s, emotions: s.emotions.map((e) => (noticed.has(e.id) && e.cause ? { ...e, known: true } : e)) }
  s = settle(s, now)
  // What it knows that bears on this, beyond its core (that's in its system prompt) — knowledge it slept on.
  const known = knownFor(s, { text: input.text, who: ctx.userName ? [ctx.userName] : [] })
  s = noteUses(s, known.map((k) => k.id), now)
  const felt = feltSense(s, now, items, input.lived, knownLine(known))
  s = { ...s, workspace: { at: now, items, felt } }
  return { s, felt, levers: levers(s, now) }
}

/** Strongest live feelings, for the creator's window and the model prompts (never for the conscious self). */
export function feelingsNow(s: MindState, now: number): { name: string; intensity: number; cause?: string; known?: boolean }[] {
  return liveEmotions(s, now).map(({ e, now: i }) => ({ name: e.name, intensity: Math.round(i * 100) / 100, cause: e.cause, known: e.known }))
}

export { userBond }
