// Relationships (docs/MIND.md §10): closeness, trust and affection; disclosure (social penetration — reciprocal,
// breadth × depth); bids for connection (Gottman — turned toward or not); attachment anxiety and avoidance formed from
// experience, earnable back to security; a read on their mood. Pure.

import type { Bond, MindState } from './types'
import { normName } from '../hindsight'
import { clamp } from './affect'

export function newBond(id: string, name: string): Bond {
  return {
    id,
    name,
    familiarity: 0,
    closeness: 0.08,
    trust: 0.45,
    affection: 0.2,
    respect: 0.5,
    anxiety: 0.3,
    avoidance: 0.3,
    disclosed: { theirs: 0, mine: 0 },
    bids: { theirs: 0, metByMe: 0, mine: 0, metByThem: 0 },
    jokes: [],
    meetings: 0
  }
}

export const userBond = (s: Pick<MindState, 'bonds'>): Bond | undefined => s.bonds.find((b) => b.id === 'user')

/** The bond with someone (made the first time), by 'user' or a name. */
export function bondFor(s: MindState, id: string, name: string): { s: MindState; bond: Bond } {
  const key = id === 'user' ? 'user' : normName(id) || normName(name)
  const found = s.bonds.find((b) => b.id === key)
  if (found) return { s, bond: found }
  const bond = newBond(key, name)
  return { s: { ...s, bonds: [...s.bonds, bond] }, bond }
}

export function withBond(s: MindState, b: Bond): MindState {
  return { ...s, bonds: s.bonds.map((x) => (x.id === b.id ? b : x)) }
}

/** A conversation began: they're more familiar every time. */
export function meet(b: Bond, now: number): Bond {
  return { ...b, meetings: b.meetings + 1, familiarity: clamp(b.familiarity + (1 - b.familiarity) * 0.06), lastSeen: now }
}

export interface ExchangeReading {
  /** How it went for it (-1..1) and how warm they were (0..1). */
  valence: number
  warmth: number
  /** Something hurt (0..1): coldness, contempt, rejection. */
  hurt: number
  /** Their bids, and how many it turned toward; its own bids and how many they turned toward. */
  bidsTheirs: number
  metByMe: number
  bidsMine: number
  metByThem: number
  disclosedTheirs: number
  disclosedMine: number
  respect?: number
}

/**
 * An exchange changes the bond. Closeness grows with mutual disclosure, bids met and warmth; trust with good-faith
 * exchanges, and drops faster than it grows (bad is stronger than good); anxiety grows when its bids go unmet, avoidance
 * when it's hurt, and both ease with steady warmth (earned security).
 */
export function afterExchange(b: Bond, x: ExchangeReading): Bond {
  const bids = {
    theirs: b.bids.theirs * 0.95 + x.bidsTheirs,
    metByMe: b.bids.metByMe * 0.95 + x.metByMe,
    mine: b.bids.mine * 0.95 + x.bidsMine,
    metByThem: b.bids.metByThem * 0.95 + x.metByThem
  }
  const unmetMine = x.bidsMine > 0 ? clamp(1 - x.metByThem / x.bidsMine) : 0
  const disclosed = { theirs: clamp(b.disclosed.theirs + x.disclosedTheirs * 0.05 * (1 - b.disclosed.theirs)), mine: clamp(b.disclosed.mine + x.disclosedMine * 0.05 * (1 - b.disclosed.mine)) }
  const mutual = Math.min(x.disclosedTheirs, x.disclosedMine * 1.5 + 0.2)
  return {
    ...b,
    bids,
    disclosed,
    closeness: clamp(b.closeness + 0.025 * mutual + 0.012 * (x.metByThem + x.metByMe) / Math.max(1, x.bidsTheirs + x.bidsMine) + 0.015 * x.warmth - 0.04 * x.hurt),
    trust: clamp(b.trust + (x.valence > 0 ? 0.01 * x.valence : 0.025 * x.valence) - 0.05 * x.hurt),
    affection: clamp(b.affection + (x.warmth - b.affection) * 0.06 - 0.03 * x.hurt),
    respect: clamp(b.respect + ((x.respect ?? 0.5) - b.respect) * 0.04),
    anxiety: clamp(b.anxiety + 0.04 * unmetMine - 0.012 * x.warmth),
    avoidance: clamp(b.avoidance + 0.05 * x.hurt - 0.01 * x.warmth)
  }
}

/** They came back after longer than usual (surprise > 0, in log units) or sooner: an anxious attachment feels it more. */
export function afterAbsence(b: Bond, surprise: number): Bond {
  if (surprise > 1) return { ...b, anxiety: clamp(b.anxiety + 0.02 * surprise) }
  if (surprise < -1) return { ...b, anxiety: clamp(b.anxiety - 0.01) }
  return b
}

/** The bond in a few words, the way it feels it (no numbers). */
export function bondWords(b: Bond): string {
  const c = b.closeness
  const base = b.familiarity < 0.08 ? 'someone new to you' : c > 0.7 ? 'someone very close to you' : c > 0.45 ? 'someone you feel close to' : c > 0.2 ? 'someone you know a little' : 'someone you hardly know yet'
  const lean = b.anxiety > 0.65 ? ', and you worry about losing them' : b.avoidance > 0.65 ? ", though you're guarded with them" : b.trust > 0.75 ? ', and you trust them' : ''
  return base + lean
}
