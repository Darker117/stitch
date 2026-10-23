// Remembering on purpose (docs/MIND.md §5): choosing to keep something — a promise, something about them, a moment
// that mattered — not only trying to recall. What makes people's deliberate memories stick, as plain code:
// - **Attention + elaboration**: keeping something on purpose, with why it matters, lays it down far stronger than
//   passing by (levels of processing, Craik & Lockhart; self-reference, Rogers et al.) — storage up, and with a reason
//   it becomes more central to its story.
// - **Spaced rehearsal**: it goes over it again later — after ~20 minutes, a day, three days, a week, three weeks, two
//   months (the spacing effect, Cepeda et al. 2006) — each time as a recall (the testing effect, Roediger & Karpicke
//   2006), and a harder recall strengthens more (`rehearse`). After the last review it's simply known.
// Pure: `keepOnPurpose` (the keep_in_mind tool / `mind:keep`), `keepDue` + `goOver` from the service's quiet moments.

import type { Memory, MindState } from './types'
import { clamp } from './affect'
import { conceptsOf } from './associations'
import { encode, rehearse, retrievalBase, withMemories } from './memory'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

/** When it goes over a kept memory again, by how many times it already has. */
export const KEEP_SPACING = [20 * MIN, DAY, 3 * DAY, 7 * DAY, 21 * DAY, 60 * DAY]

const words = (t: string): Set<string> => new Set(t.toLowerCase().match(/[\p{L}\p{N}']{3,}/gu) ?? [])

/** How much of `what` a memory already holds (0..1). */
function overlap(m: Memory, what: Set<string>): number {
  if (!what.size) return 0
  const have = words(m.text)
  let n = 0
  for (const w of what) if (have.has(w)) n++
  return n / what.size
}

/**
 * Keep `what` on purpose (optionally `why` it matters): a memory from the last few hours that already holds it is
 * strengthened, else it's laid down as a memory of its own. Either way it's scheduled to be gone over again.
 */
export function keepOnPurpose(s0: MindState, what: string, why: string | undefined, ctx: { now: number; newId: () => string }): { s: MindState; memory: Memory; fresh: boolean } {
  const now = ctx.now
  const text = what.replace(/\s+/g, ' ').trim().slice(0, 600)
  const reason = why?.replace(/\s+/g, ' ').trim().slice(0, 200) || undefined
  const want = words(text)
  const recent = s0.memories.filter((m) => now - m.at < 6 * HOUR && m.kind !== 'dream')
  const best = recent.map((m) => ({ m, o: overlap(m, want) })).sort((a, b) => b.o - a.o)[0]
  const kept = { at: now, why: reason, reviews: 0, next: now + KEEP_SPACING[0] }
  if (best && best.o >= 0.6) {
    const m: Memory = {
      ...best.m,
      storage: best.m.storage + 2.5,
      impact: Math.max(best.m.impact, 0.6),
      centrality: clamp(best.m.centrality + (reason ? 0.2 : 0.1)),
      lastAccess: now,
      accesses: best.m.accesses + 1,
      kept
    }
    const s = withMemories(s0, [m])
    return { s: { ...s, log: [...s.log, { at: now, kind: 'keep' as const, text: `Chose to remember: ${text}${reason ? ` (${reason})` : ''}` }].slice(-600) }, memory: m, fresh: false }
  }
  const m: Memory = {
    ...encode({
      id: ctx.newId(),
      kind: 'episode',
      text: `I chose to remember this: ${text}${reason ? ` — ${reason}` : ''}`,
      at: now,
      where: 'chat',
      who: [],
      sense: 'thought',
      feel: { valence: s0.affect.valence, arousal: Math.max(0.4, s0.affect.arousal), emotions: [] },
      impact: 0.6,
      concepts: conceptsOf(`${text} ${reason ?? ''}`).map((c) => c.key),
      state: 'alert'
    }),
    kept
  }
  m.storage += 2.5
  m.centrality = clamp(m.centrality + (reason ? 0.2 : 0.1))
  return { s: { ...s0, memories: [...s0.memories, m], log: [...s0.log, { at: now, kind: 'keep' as const, text: `Chose to remember: ${text}${reason ? ` (${reason})` : ''}` }].slice(-600) }, memory: m, fresh: true }
}

/** The kept memory most overdue for going over (one at a time), if any. */
export function keepDue(s: MindState, now: number): Memory | undefined {
  return s.memories.filter((m) => m.kept?.next !== undefined && m.kept.next <= now).sort((a, b) => (a.kept!.next ?? 0) - (b.kept!.next ?? 0))[0]
}

/** It goes over a kept memory again: a recall (harder = stronger), then the next review further out. */
export function goOver(s: MindState, m: Memory, now: number): MindState {
  const k = m.kept
  if (!k) return s
  const done = rehearse(m, now, { retrieval: retrievalBase(m, now), valence: s.affect.valence })
  const reviews = k.reviews + 1
  const next = reviews < KEEP_SPACING.length ? now + KEEP_SPACING[reviews] : undefined
  const after = withMemories(s, [{ ...done, kept: { ...k, reviews, next } }])
  const gist = m.text.replace(/^I chose to remember this: /, '').slice(0, 140)
  return { ...after, log: [...after.log, { at: now, kind: 'keep' as const, text: `Went over it again${next ? '' : ' — it’s mine now'}: ${gist}` }].slice(-600) }
}
