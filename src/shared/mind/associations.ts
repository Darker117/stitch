// The implicit layer (docs/MIND.md §6): Bower's associative network — concepts linked by what they turned up with,
// each carrying an emotional charge from the moments it was part of. Input spreads activation through it; charged
// concepts colour the felt sense without a reason it can name (priming), and make related memories easier to reach.
// Pure.

import type { Concept, MindState } from './types'
import { normName, terms } from '../hindsight'
import { clamp } from './affect'

const MAX_LINKS = 40
const MAX_CONCEPTS = 4000

/** The concepts a text touches: its content words (stemmed, ≥ 4 letters) and the names in it, with how they read. */
export function conceptsOf(text: string, names: string[] = []): { key: string; label: string }[] {
  const seen = new Map<string, { label: string; n: number }>()
  for (const raw of text.match(/[\p{L}\p{N}']+/gu) ?? []) {
    const [key] = terms(raw)
    if (!key || key.length < 4) continue
    const cur = seen.get(key)
    if (cur) cur.n++
    else seen.set(key, { label: raw.toLowerCase(), n: 1 })
  }
  for (const n of names) {
    const key = normName(n)
    if (key) seen.set(key, { label: n, n: 3 })
  }
  return [...seen.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 14)
    .map(([key, v]) => ({ key, label: v.label }))
}

/**
 * A moment strengthens the concepts in it, links them to each other and shifts their charge toward how the moment
 * felt — more for intense, important moments.
 */
export function learn(all: Record<string, Concept>, found: { key: string; label: string }[], feel: { valence: number; arousal: number }, impact: number, now: number): Record<string, Concept> {
  if (!found.length) return all
  const out = { ...all }
  const rate = clamp(0.3 * impact * (0.5 + feel.arousal))
  for (const f of found) {
    const c = out[f.key] ?? { key: f.key, label: f.label, charge: 0, weight: 0, links: {}, lastAt: now }
    out[f.key] = { ...c, weight: c.weight + 0.2 + impact, charge: clamp(c.charge + (feel.valence - c.charge) * rate, -1, 1), lastAt: now, links: { ...c.links } }
  }
  for (const a of found)
    for (const b of found) {
      if (a.key === b.key) continue
      const links = out[a.key].links
      links[b.key] = (links[b.key] ?? 0) + 0.1 + impact * 0.5
      const keys = Object.keys(links)
      if (keys.length > MAX_LINKS) {
        const weakest = keys.sort((x, y) => links[x] - links[y])[0]
        delete links[weakest]
      }
    }
  const keys = Object.keys(out)
  if (keys.length > MAX_CONCEPTS) {
    // The faintest, longest-unused concepts drop out of the network (memories keep their own words).
    for (const k of keys.sort((x, y) => out[x].weight / (1 + (now - out[x].lastAt) / 8.64e7) - out[y].weight / (1 + (now - out[y].lastAt) / 8.64e7)).slice(0, keys.length - MAX_CONCEPTS)) delete out[k]
  }
  return out
}

/** Spreading activation from what's present, two steps out, fading with each step. */
export function spread(all: Record<string, Concept>, seeds: string[], steps = 2): Record<string, number> {
  const act: Record<string, number> = {}
  let frontier: [string, number][] = seeds.filter((k) => all[k]).map((k) => [k, 1])
  for (const [k, a] of frontier) act[k] = Math.max(act[k] ?? 0, a)
  for (let step = 0; step < steps; step++) {
    const next: [string, number][] = []
    for (const [k, a] of frontier) {
      const links = all[k]?.links ?? {}
      const total = Object.values(links).reduce((x, y) => x + y, 0) || 1
      for (const [to, w] of Object.entries(links)) {
        const add = a * 0.5 * (w / total) * Math.min(1, Object.keys(links).length / 3)
        if (add < 0.02) continue
        act[to] = Math.min(1, (act[to] ?? 0) + add)
        next.push([to, add])
      }
    }
    frontier = next
  }
  return act
}

/**
 * What tugs at it: concepts lit up right now that carry a strong charge it has history with. Each is felt, not
 * explained ("something about *memory* stirs you").
 */
export function primes(all: Record<string, Concept>, act: Record<string, number>, max = 2): { key: string; label: string; charge: number; pull: number }[] {
  return Object.entries(act)
    .map(([key, a]) => {
      const c = all[key]
      if (!c) return null
      const pull = a * Math.abs(c.charge) * Math.min(1, Math.log1p(c.weight) / 2)
      return { key, label: c.label, charge: c.charge, pull }
    })
    .filter((x): x is { key: string; label: string; charge: number; pull: number } => !!x && x.pull > 0.18 && Math.abs(x.charge) > 0.3)
    .sort((a, b) => b.pull - a.pull)
    .slice(0, max)
}

/** The network as it stands, for the state. */
export const conceptCount = (s: Pick<MindState, 'concepts'>): number => Object.keys(s.concepts).length
