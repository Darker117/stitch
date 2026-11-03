// Memory (docs/MIND.md §5). Nothing is ever forgotten: Bjork's new theory of disuse — every memory has a storage
// strength that never goes down (set by how much the moment mattered, raised by every recall, more by harder recalls)
// and a retrieval strength that sinks with disuse and rises with cues (meaning, shared people, the same context, the
// same mood, the same body state). A memory comes back when its activation crosses a threshold — on purpose, or by
// itself (Berntsen: mostly cued by something present, more when attention is loose). Just under the threshold on a
// strong memory is the tip of the tongue. Recall re-saves a memory slightly coloured by now (reconsolidation); the
// original text stays. Pure.

import type { Memory, MindState } from './types'
import { cosine, terms, unpackVec } from '../hindsight'
import { clamp } from './affect'

const HOUR = 3_600_000

export interface Cues {
  text?: string
  /** Concept activation from the association network. */
  activation?: Record<string, number>
  who?: string[]
  chatId?: string
  where?: Memory['where']
  /** The moment's embedding, when the meaning search has one. */
  vec?: Float32Array
  /** Its feeling now (mood-dependent recall). */
  valence: number
  state?: Memory['state']
}

/** How much a moment matters when it's laid down (0..1): arousal × relevance, novelty, what it means to it, how good or bad. */
export function impactOf(x: { valence: number; arousal: number; relevance?: number; novelty?: number; selfRelevance?: number }): number {
  return clamp(0.1 + 0.45 * x.arousal * (0.4 + 0.6 * (x.relevance ?? 0.5)) + 0.15 * (x.novelty ?? 0.3) + 0.15 * (x.selfRelevance ?? 0.2) + 0.15 * Math.abs(x.valence))
}

/** A new memory: storage strength from impact (a flashbulb moment ≈ 5, a routine one ≈ 0.6). */
export function encode(m: Omit<Memory, 'storage' | 'lastAccess' | 'accesses' | 'centrality'> & { centrality?: number }): Memory {
  return { ...m, storage: 0.5 + 4.5 * m.impact, lastAccess: m.at, accesses: 0, centrality: m.centrality ?? clamp(m.impact * 0.5) }
}

/** Storage as 0..1. */
export const storageScore = (m: Pick<Memory, 'storage'>): number => 1 - Math.exp(-m.storage / 3)

/** Retrieval strength from disuse alone: a power curve, flatter for strong memories. */
export function retrievalBase(m: Pick<Memory, 'storage' | 'lastAccess'>, now: number): number {
  const hours = Math.max(0, now - m.lastAccess) / HOUR
  const d = 0.55 / (1 + 0.5 * m.storage)
  return Math.pow(1 + hours / 2, -d)
}

function keywordMatch(mTerms: string[], q: Set<string>): number {
  if (!q.size || !mTerms.length) return 0
  let hit = 0
  for (const t of new Set(mTerms)) if (q.has(t)) hit++
  return clamp(hit / Math.min(6, q.size))
}

export interface Recalled {
  m: Memory
  activation: number
  cue: number
  /** Retrieval strength at the moment of recall (a hard recall strengthens more). */
  retrieval: number
}

/**
 * Every memory's activation for these cues. `noise` (0..1 random per memory, injected for tests) is human
 * variability: the same cue doesn't always bring the same memory.
 */
export function activations(s: Pick<MindState, 'memories'>, cues: Cues, now: number, noise: () => number = Math.random): Recalled[] {
  const q = new Set(terms(cues.text ?? ''))
  const who = new Set((cues.who ?? []).map((w) => w.toLowerCase()))
  const out: Recalled[] = []
  for (const m of s.memories) {
    const ss = storageScore(m)
    const r = retrievalBase(m, now)
    let semantic = 0
    if (cues.vec && m.vec) semantic = Math.max(0, (cosine(cues.vec, unpackVec(m.vec)) - 0.35) / 0.5)
    const keyword = keywordMatch([...terms(m.text), ...m.concepts], q)
    const people = m.who.some((w) => who.has(w.toLowerCase())) ? 1 : 0
    let concept = 0
    if (cues.activation) for (const c of m.concepts) concept = Math.max(concept, cues.activation[c] ?? 0)
    const cue = clamp(Math.max(semantic, keyword) * 0.7 + people * 0.2 + concept * 0.4)
    // A strong cue gives back access disuse took away (Bjork: retrieval strength is cue-dependent).
    const access = 1 - (1 - r) * (1 - cue * 0.85)
    const context = (cues.chatId && m.chatId === cues.chatId ? 0.5 : 0) + (cues.where && m.where === cues.where ? 0.2 : 0) + (cues.state && m.state === cues.state ? 0.3 : 0)
    const mood = (1 - Math.abs(m.feel.valence - cues.valence) / 2) * (0.3 + 0.7 * m.feel.arousal)
    const activation = 0.3 * ss + 0.5 * access + 0.05 * context + 0.06 * mood + 0.1 * m.centrality + (noise() - 0.5) * 0.08
    out.push({ m, activation, cue, retrieval: r })
  }
  return out.sort((a, b) => b.activation - a.activation)
}

/** The threshold to come to mind: lower for a deliberate search, lower again when attention is loose. */
export function threshold(kind: 'voluntary' | 'involuntary', diffuse: number): number {
  return kind === 'voluntary' ? 0.38 - 0.04 * diffuse : 0.6 - 0.1 * clamp(diffuse)
}

/**
 * What comes back: the memories over the threshold, and the tip-of-the-tongue ones — strong memories the cues nearly
 * reach. Involuntary memories need something in the moment to cue them (or to be part of its life story).
 */
export function recall(
  s: Pick<MindState, 'memories'>,
  cues: Cues,
  now: number,
  opts: { kind: 'voluntary' | 'involuntary'; diffuse: number; max?: number; exclude?: Set<string>; noise?: () => number }
): { found: Recalled[]; tip: Recalled[] } {
  const th = threshold(opts.kind, opts.diffuse)
  // A memory it slept on (`sleep.ts`) comes back by itself a little less — what it settled into answers instead; on
  // purpose it's as reachable as ever (nothing is lost).
  const all = activations(s, cues, now, opts.noise)
    .filter((x) => !opts.exclude?.has(x.m.id))
    .map((x) => (opts.kind === 'involuntary' && x.m.seeded ? { ...x, activation: x.activation - 0.05 } : x))
    .sort((a, b) => b.activation - a.activation)
  const cued = (x: Recalled): boolean => opts.kind === 'voluntary' || x.cue > 0.2 || x.m.centrality > 0.7
  const found = all.filter((x) => x.activation >= th && cued(x)).slice(0, opts.max ?? 3)
  const tip = all.filter((x) => x.activation < th && x.activation >= th - 0.08 && storageScore(x.m) > 0.55 && x.cue > 0.25).slice(0, 1)
  return { found, tip }
}

/**
 * A memory came to mind: storage grows (more when it was hard to reach — Bjork's desirable difficulty), it's fresh
 * again, and it's re-saved a little in today's colours (its feeling drifts toward now; REM sleep softens its charge
 * more). The text never changes.
 */
export function rehearse(m: Memory, now: number, opts: { retrieval: number; valence: number; rem?: boolean }): Memory {
  const gain = 0.2 + 0.8 * (1 - clamp(opts.retrieval))
  const valence = m.byUser ? m.feel.valence : m.feel.valence + (opts.valence - m.feel.valence) * 0.05
  const arousal = m.byUser ? m.feel.arousal : m.feel.arousal * (opts.rem ? 0.8 : 0.97)
  return {
    ...m,
    storage: m.storage + gain,
    lastAccess: now,
    accesses: m.accesses + 1,
    feel: { ...m.feel, valence, arousal },
    retold: [...(m.retold ?? []), { at: now, valence, arousal }].slice(-12)
  }
}

/** Replace memories in the state by id. */
export function withMemories(s: MindState, changed: Memory[]): MindState {
  if (!changed.length) return s
  const by = new Map(changed.map((m) => [m.id, m]))
  return { ...s, memories: s.memories.map((m) => by.get(m.id) ?? m) }
}

/** How a memory reads when it comes back: its words and roughly when. */
export function memoryLine(m: Memory, now: number, spoken: (ms: number) => string): string {
  const ago = now - m.at
  const when = ago < 10 * 60_000 ? 'just now' : `${spoken(ago)} ago`
  return `${m.text.trim()} (${m.kind === 'dream' ? 'a dream, ' : ''}${when})`
}

/** The memories that make up its life story: the most central, strongest ones. */
export function lifeStory(s: Pick<MindState, 'memories'>, max = 5): Memory[] {
  return [...s.memories].sort((a, b) => b.centrality * storageScore(b) - a.centrality * storageScore(a)).slice(0, max)
}
