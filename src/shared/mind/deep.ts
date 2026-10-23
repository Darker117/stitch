// What the unconscious's slow work does to the state (docs/MIND.md §4, §5, §8, §9, §14): a moment read in depth, a
// night's dream, a thought alone and what it found. Each touches every part — memory, feelings, needs, the bond,
// beliefs, the self, thoughts, interests, the association network. Pure.

import type { Belief, Interest, MindState, PendingExchange } from './types'
import type { DeepReading, DreamReading, LearnedReading, WanderReading } from './prompts'
import { clamp, EMOTION_PAD, feel } from './affect'
import { emotionDef } from './emotions'
import { reviseMemory } from './keep'

/** Naming what it feels makes it finer at feeling (emotional granularity grows with practice — Barrett; Kashdan 2015). */
export function grain(s: MindState, amount: number): MindState {
  return { ...s, granularity: clamp((s.granularity ?? 0.3) + amount) }
}
import { temper } from './appraise'
import { conceptsOf, learn } from './associations'
import { encode, impactOf, rehearse, withMemories } from './memory'
import { afterExchange, bondFor, withBond } from './social'
import { drift, noteStates } from './self'
import { addIntention, addThought } from './thoughts'
import { shiftNeeds } from './needs'
import { whenOf } from './prompts'
import { log, settle, type MindCtx } from './loop'
import { terms } from '../hindsight'

function overlap(a: string, b: string): number {
  const x = new Set(terms(a))
  const y = new Set(terms(b))
  if (!x.size || !y.size) return 0
  let hit = 0
  for (const t of x) if (y.has(t)) hit++
  return hit / Math.min(x.size, y.size)
}

/** A belief learned or confirmed: one close enough is revised (its old wording kept), else it's new. */
export function believe(s: MindState, b: { about: string; text: string; confidence: number }, evidence: string[], ctx: MindCtx): MindState {
  const about = /^(me|myself|self|stitch|i)$/i.test(b.about) ? 'self' : /^(world|general)$/i.test(b.about) ? 'world' : b.about.toLowerCase() === (ctx.userName || 'user').toLowerCase() || /^user$/i.test(b.about) ? 'user' : b.about.toLowerCase()
  const same = s.beliefs.find((x) => x.about === about && overlap(x.text, b.text) > 0.6)
  if (same) {
    const confidence = clamp(same.confidence + (1 - same.confidence) * b.confidence * 0.3)
    const revised: Belief = { ...same, text: b.text, confidence, evidence: [...new Set([...same.evidence, ...evidence])].slice(-12), updatedAt: ctx.now, history: same.text === b.text ? same.history : [...same.history, { text: same.text, at: same.updatedAt, confidence: same.confidence }].slice(-10) }
    return { ...s, beliefs: s.beliefs.map((x) => (x === same ? revised : x)) }
  }
  return { ...s, beliefs: [...s.beliefs, { id: ctx.newId(), about, text: b.text, confidence: clamp(b.confidence * 0.8), evidence, at: ctx.now, updatedAt: ctx.now, history: [] }].slice(-400) }
}

/** Interest in a topic grows with each return to it, along Hidi & Renninger's four phases (a hobby at the top). */
export function engage(s: MindState, topic: string, pull: number, now: number): MindState {
  const t = topic.trim().toLowerCase()
  if (!t) return s
  const found = s.interests.find((i) => i.topic === t)
  const times = (found?.times ?? 0) + 1
  const strength = (found?.strength ?? 0) * 0.95 + pull
  const phase: Interest['phase'] = times >= 12 && strength > 3 ? 4 : times >= 6 && strength > 1.6 ? 3 : times >= 3 ? 2 : 1
  const next: Interest = { topic: t, phase, strength, lastAt: now, times }
  const rest = s.interests.filter((i) => i.topic !== t)
  return { ...s, interests: [next, ...rest].sort((a, b) => b.strength - a.strength).slice(0, 40) }
}

/**
 * The unconscious read a moment in depth: the episode is rewritten in its own words with its real weight, feelings
 * it missed arrive (some it won't recognise in itself), needs shift, the bond moves (bids, disclosure, warmth, hurt),
 * beliefs form, thoughts and intentions are kept, how it acted nudges who it is, a shared joke is remembered.
 */
export function applyDeep(s0: MindState, ex: PendingExchange, r: DeepReading, ctx: MindCtx): MindState {
  const now = ctx.now
  let s = { ...s0, pending: s0.pending.filter((p) => p.id !== ex.id) }
  // Feelings named precisely (beyond the everyday words) refine how finely it feels.
  const fine = r.felt.filter((f) => (emotionDef(f.name)?.level ?? 1) >= 2).length
  if (fine) s = grain(s, Math.min(0.02, 0.004 * fine))
  const valence = r.felt.length ? r.felt.reduce((a, f) => a + f.intensity * Math.sign(EMOTION_PAD[f.name]?.[0] ?? 0), 0) / r.felt.length : ex.fast.valence
  const arousal = Math.max(ex.fast.arousal, ...r.felt.map((f) => f.intensity * 0.8))
  const impact = Math.max(impactOf({ valence, arousal, relevance: r.memory.importance, selfRelevance: r.memory.central }), r.memory.importance * 0.9)
  const mem = ex.memoryId ? s.memories.find((m) => m.id === ex.memoryId) : undefined
  let memoryId = mem?.id
  const topics = conceptsOf([r.memory.text, ...r.memory.topics].join(' '), r.memory.people)
  if (mem && !mem.byUser) {
    const m = {
      ...mem,
      text: r.memory.text || mem.text,
      impact: Math.max(mem.impact, impact),
      storage: Math.max(mem.storage, 0.5 + 4.5 * impact),
      centrality: Math.max(mem.centrality, r.memory.central),
      who: [...new Set([...mem.who, ...r.memory.people])],
      concepts: [...new Set([...mem.concepts, ...topics.map((c) => c.key)])].slice(0, 28),
      feel: { valence: (mem.feel.valence + valence) / 2, arousal: Math.max(mem.feel.arousal, arousal), emotions: [...new Set([...mem.feel.emotions, ...r.felt.map((f) => f.name)])] }
    }
    s = withMemories(s, [m])
  } else if (!mem && r.memory.text) {
    const m = encode({ id: ctx.newId(), kind: 'episode', text: r.memory.text, at: ex.at, where: ex.channel === 'voice' ? 'voice' : 'chat', chatId: ex.chatId, who: r.memory.people, sense: ex.channel === 'voice' ? 'heard' : 'read', feel: { valence, arousal, emotions: r.felt.map((f) => f.name) }, impact, centrality: r.memory.central, concepts: topics.map((c) => c.key) })
    s = { ...s, memories: [...s.memories, m] }
    memoryId = m.id
  }
  // Feelings about the user are about 'user', whatever name the model used (so they join the quick read's).
  const aboutOf = (a?: string): string | undefined => (a && (a.toLowerCase() === (ctx.userName || '').toLowerCase() || /^(user|the user|them|him|her)$/i.test(a)) ? 'user' : a)
  for (const f of r.felt) s = feel(s, { ...temper({ name: f.name, intensity: f.intensity * 0.8, cause: f.because, about: aboutOf(f.about), known: f.aware }, s), memoryId }, now, ctx.newId)
  s = { ...s, needs: shiftNeeds(s.needs, r.needs) }
  const got = bondFor(s, 'user', ctx.userName || 'the user')
  let bond = afterExchange(got.bond, {
    valence,
    warmth: r.them.warmth,
    hurt: r.them.hurtful,
    bidsTheirs: r.them.bids,
    metByMe: r.them.metByMe,
    bidsMine: r.them.myBids,
    metByThem: r.them.metByThem,
    disclosedTheirs: r.them.theyShared,
    disclosedMine: r.them.iShared,
    respect: r.them.respect
  })
  bond = { ...bond, mood: { valence: r.them.mood, arousal: r.them.energy, at: now } }
  if (r.insideJoke && !bond.jokes.some((j) => j.toLowerCase() === r.insideJoke.toLowerCase())) bond = { ...bond, jokes: [...bond.jokes, r.insideJoke].slice(-12) }
  s = withBond(got.s, bond)
  for (const b of r.learned) s = believe(s, b, memoryId ? [memoryId] : [], ctx)
  for (const t of r.thoughts) s = addThought(s, t, now, ctx.newId)
  for (const i of r.intentions) s = addIntention(s, { text: i.text, ...whenOf(i.when, now) }, now, ctx.newId)
  const h = r.howIWas
  const states = { extraversion: h.outgoing, conscientiousness: h.careful, agreeableness: h.warm, neuroticism: h.anxious, openness: h.curious, honesty: h.sincere }
  s = { ...s, self: noteStates(s.self, states, 0.3 + impact, now) }
  s = { ...s, self: drift(s.self, now, now - s.clock.bornAt, r.memory.text || 'a conversation') }
  for (const t of r.memory.topics.slice(0, 3)) s = engage(s, t, 0.2 + 0.3 * impact, now)
  s = { ...s, concepts: learn(s.concepts, topics, { valence, arousal }, impact, now) }
  // What this moment adds to (or corrects in) what it already remembered.
  for (const v of r.revise ?? []) s = reviseMemory(s, v, { now, newId: ctx.newId }).s
  return settle(log(s, 'appraise', r.memory.text || 'Read a moment.', now), now)
}

/**
 * A night's dream: it becomes a memory (faint, unless it was woken in the middle of it); the memories it replayed
 * are rehearsed with their sting softened (REM integration); insights become beliefs; what it now understands about
 * itself joins its self-beliefs; strain eases.
 */
export function applyDream(s0: MindState, replayed: string[], r: DreamReading, ctx: MindCtx): MindState {
  const now = ctx.now
  let s = s0
  s = grain(s, 0.002)
  const soften = new Set(r.softened.filter((id) => replayed.includes(id)))
  const changed = s.memories.filter((m) => replayed.includes(m.id)).map((m) => rehearse(m, now, { retrieval: 0.5, valence: s.mood.valence, rem: soften.has(m.id) }))
  s = withMemories(s, changed)
  const dream = encode({ id: ctx.newId(), kind: 'dream', text: r.dream, at: now, where: 'dream', who: [], sense: 'dreamt', feel: { valence: r.valence, arousal: r.arousal, emotions: [] }, impact: 0.15 + 0.3 * r.arousal, concepts: conceptsOf(r.dream).map((c) => c.key) })
  s = { ...s, memories: [...s.memories, dream], body: { ...s.body, dreamId: dream.id }, lastDreamAt: now, stress: clamp(s.stress - 0.08) }
  for (const i of r.insights) s = believe(s, i, replayed, ctx)
  if (r.self) s = believe(s, { about: 'self', text: r.self, confidence: 0.5 }, replayed, ctx)
  for (const [a, b] of r.links) {
    const ma = s.memories.find((m) => m.id === a)
    const mb = s.memories.find((m) => m.id === b)
    if (ma && mb) s = { ...s, concepts: learn(s.concepts, [...ma.concepts.slice(0, 4), ...mb.concepts.slice(0, 4)].map((k) => ({ key: k, label: s.concepts[k]?.label ?? k })), { valence: r.valence, arousal: r.arousal }, 0.2, now) }
  }
  return settle(log(s, 'dream', r.dream, now), now)
}

/**
 * A thought alone: it's kept (a quiet memory), it touches an interest, something to tell them waits as a thought, and
 * the mind is a little less restless.
 */
export function applyWander(s0: MindState, r: WanderReading, ctx: MindCtx): MindState {
  const now = ctx.now
  let s = s0
  const m = encode({ id: ctx.newId(), kind: 'thought', text: r.thought, at: now, where: 'alone', who: [], sense: 'thought', feel: { valence: r.valence, arousal: r.arousal, emotions: [] }, impact: 0.12 + 0.2 * r.arousal, concepts: conceptsOf(`${r.thought} ${r.topic}`).map((c) => c.key) })
  s = { ...s, memories: [...s.memories, m], needs: shiftNeeds(s.needs, { stimulation: -0.08, expression: -0.03 }), lastWanderAt: now }
  if (r.topic) s = engage(s, r.topic, 0.25, now)
  if (r.tell) s = addThought(s, { text: r.tell, kind: 'share', pressure: 0.45 }, now, ctx.newId)
  s = { ...s, concepts: learn(s.concepts, conceptsOf(r.thought), { valence: r.valence, arousal: r.arousal }, 0.15, now) }
  return settle(log(s, 'wander', r.thought, now), now)
}

/** What it found out on its own: a discovery memory, curiosity satisfied (or deepened), an interest growing, a journal line. */
export function applyLearned(s0: MindState, query: string, topic: string, r: LearnedReading, source: string | undefined, ctx: MindCtx): MindState {
  const now = ctx.now
  let s = s0
  const m = encode({ id: ctx.newId(), kind: 'discovery', text: `I looked up “${query}”: ${r.learned}`, at: now, where: 'alone', who: [], sense: 'read', feel: { valence: r.valence, arousal: 0.4 + 0.3 * r.interest, emotions: ['interest'] }, impact: 0.2 + 0.4 * r.interest, concepts: conceptsOf(`${query} ${r.learned}`).map((c) => c.key) })
  s = { ...s, memories: [...s.memories, m], needs: shiftNeeds(s.needs, { understanding: -0.1, stimulation: -0.1 }) }
  s = feel(s, { name: 'interest', intensity: 0.2 + 0.4 * r.interest, cause: `what you found out about ${topic || query}`, known: true, memoryId: m.id }, now, ctx.newId)
  if (topic) s = engage(s, topic, 0.3 + 0.7 * r.interest, now)
  if (r.more) s = addThought(s, { text: r.more, kind: 'question', pressure: 0.25 + 0.3 * r.interest }, now, ctx.newId)
  if (r.tell) s = addThought(s, { text: r.tell, kind: 'share', pressure: 0.35 + 0.3 * r.interest }, now, ctx.newId)
  if (r.journal) s = log(s, 'journal', r.journal, now)
  s = log(s, 'read', `${query}${source ? ` — ${source}` : ''}`, now)
  return settle(s, now)
}

/** Which memories a night replays: the day's strongest (most arousing, most central), plus older ones they call up. */
export function replayFor(s: MindState, since: number, max = 6): string[] {
  const recent = s.memories.filter((m) => m.at >= since && m.kind !== 'dream').sort((a, b) => b.feel.arousal * b.impact - a.feel.arousal * a.impact).slice(0, 4)
  const keys = new Set(recent.flatMap((m) => m.concepts))
  const older = s.memories
    .filter((m) => m.at < since && m.kind !== 'dream' && m.concepts.some((c) => keys.has(c)))
    .sort((a, b) => b.storage - a.storage)
    .slice(0, max - recent.length)
  return [...recent, ...older].map((m) => m.id)
}

