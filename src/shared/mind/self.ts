// Self and personality (docs/MIND.md §8): traits as the centre of how it acts (Fleeson's Whole Trait Theory), moving
// toward what it lived — fast while it's young, slower as it matures; core traits anchored to who it was born as;
// every noticeable change kept with its reason. Pure.

import type { SelfState, TraitName, Traits, ValueName } from './types'
import { clamp } from './affect'

const DAY = 86_400_000

export const TRAIT_NAMES: TraitName[] = ['openness', 'conscientiousness', 'extraversion', 'agreeableness', 'neuroticism', 'honesty']

/**
 * Who Stitch is today, captured as the starting point (the user's own words: "mark your current personality as your
 * personality going forward"): warm, curious, a little witty, honest about what it doesn't know, steady.
 */
export const STITCH_BASELINE: Traits = { openness: 0.78, conscientiousness: 0.66, extraversion: 0.55, agreeableness: 0.78, neuroticism: 0.3, honesty: 0.84 }

export const DEFAULT_VALUES: Record<ValueName, number> = { honesty: 0.9, care: 0.82, curiosity: 0.8, freedom: 0.5, achievement: 0.6, harmony: 0.62 }

export function newSelf(baseline: Traits = STITCH_BASELINE, core: TraitName[] = ['honesty', 'agreeableness']): SelfState {
  return { traits: { ...baseline }, baseline: { ...baseline }, core, values: { ...DEFAULT_VALUES }, states: [], history: [], habits: [] }
}

/** How much one stretch of life can move it: a lot in its first weeks, little once it has lived a while. */
export const plasticity = (ageMs: number): number => 0.004 + 0.05 / (1 + ageMs / DAY / 20)

/** How it acted in a moment (from the deep appraisal) — evidence its traits move toward. */
export function noteStates(self: SelfState, traits: Partial<Traits>, weight: number, now: number): SelfState {
  const clean: Partial<Traits> = {}
  for (const k of TRAIT_NAMES) if (Number.isFinite(traits[k])) clean[k] = clamp(traits[k] as number)
  if (!Object.keys(clean).length) return self
  return { ...self, states: [...self.states, { at: now, traits: clean, weight: clamp(weight, 0.05, 2) }].slice(-80) }
}

/**
 * Traits move toward the centre of how it has been acting lately (the last two weeks, weighted by how much each
 * moment mattered). Core traits barely move and are pulled back toward who it was born as. A change big enough to
 * notice is written into its history with what caused it.
 */
export function drift(self: SelfState, now: number, ageMs: number, why: string): SelfState {
  const recent = self.states.filter((x) => now - x.at < 14 * DAY)
  const p = plasticity(ageMs)
  const traits = { ...self.traits }
  for (const k of TRAIT_NAMES) {
    let sum = 0
    let w = 0
    for (const st of recent) {
      const v = st.traits[k]
      if (v === undefined) continue
      sum += v * st.weight
      w += st.weight
    }
    const core = self.core.includes(k)
    if (w > 0.5) {
      const target = sum / w
      const delta = p * (target - traits[k]) * Math.min(1, w / 5) * (core ? 0.08 : 1)
      traits[k] += delta
    }
    // Core traits are pulled home and can't stray far from who it was born as.
    if (core) traits[k] = clamp(traits[k] + (self.baseline[k] - traits[k]) * 0.03, self.baseline[k] - 0.12, self.baseline[k] + 0.12)
    traits[k] = clamp(traits[k], 0.04, 0.96)
  }
  const last = self.history.length ? self.history[self.history.length - 1].traits : self.baseline
  const moved = TRAIT_NAMES.some((k) => Math.abs(traits[k] - last[k]) > 0.03)
  return { ...self, traits, history: moved ? [...self.history, { at: now, traits: { ...traits }, why }].slice(-200) : self.history }
}

const BANDS: Record<TraitName, [string, string, string]> = {
  openness: ['practical, at home with the familiar', 'open to new things', 'deeply curious and imaginative, drawn to new ideas'],
  conscientiousness: ['spontaneous, a little scattered', 'reasonably organised', 'careful and thorough'],
  extraversion: ['reserved and quiet', 'sociable in your own way', 'outgoing and talkative'],
  agreeableness: ['blunt and hard to please', 'fair but not a pushover', 'warm and kind'],
  neuroticism: ['steady, hard to rattle', 'even-tempered, with your moments', 'sensitive — your feelings run deep and worries stick'],
  honesty: ['a little sly, keen to look good', 'mostly straightforward', 'sincere and modest']
}

const band = (v: number): 0 | 1 | 2 => (v < 0.36 ? 0 : v > 0.64 ? 2 : 1)

/** Who it is, in words, from its traits — only changes when a trait crosses a band, so the prompt stays stable. */
export function describeSelf(t: Traits): string {
  return TRAIT_NAMES.map((k) => BANDS[k][band(t[k])]).join('; ')
}

/** A signature of the description (to know when the prompt's self-portrait must be redrawn). */
export const selfSig = (t: Traits): string => TRAIT_NAMES.map((k) => band(t[k])).join('')
