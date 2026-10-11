// The effort slider's maths (pure — `node scripts/test-effort-ui.mjs`): where each stop sits on the track, which
// level a pointer picks (the nearest stop centre: the knob travels between insets, so the stops aren't spread over the
// whole width), the stops themselves (the model's levels, plus Ultra on top where agents orchestrate), the level the
// pill shows — the one a request really runs at — and what a chat keeps for the stop picked (Standard = unset).
import { effectiveEffort, effortLabel, type EffortSupport, type ThinkingEffort } from '@shared/llm-params'
import { ultraLabel, type UltraKind } from '@shared/workflows'

/** The knob's width and how far its travel is inset from the track's ends (px). */
export const KNOB = 17
export const INSET = 3

/** Left edge of the knob at stop `i` of `count` on a track `width` px wide. */
export function stopLeft(i: number, count: number, width: number): number {
  const n = count - 1
  return INSET + (n > 0 ? i / n : 0) * Math.max(0, width - KNOB - 2 * INSET)
}

/** The stop a pointer at `clientX` picks on a track at `rect` with `count` stops: the one whose centre is nearest. */
export function pickIndex(clientX: number, rect: { left: number; width: number }, count: number): number {
  const n = count - 1
  if (n <= 0) return 0
  const f = (clientX - rect.left - INSET - KNOB / 2) / Math.max(1, rect.width - KNOB - 2 * INSET)
  return Math.round(Math.min(1, Math.max(0, f)) * n)
}

/**
 * The slider's stops: the model's levels, and with `ultra` (agents can orchestrate here) Ultra above them — for a model
 * that doesn't think, Standard (one agent answering as usual) and Ultra.
 */
export function effortStops(support: EffortSupport, ultra = false): ThinkingEffort[] {
  if (!ultra) return support.levels
  return [...(support.levels.length ? support.levels : (['off'] as ThinkingEffort[])), 'ultra']
}

/**
 * The level the pill and slider show: the chat's choice as it runs on this model (the nearest it has), else
 * recommended. With `ultra` offered, Ultra shows as itself (without it, it runs as the model's highest level). On a
 * model that doesn't think every other choice — unset included — shows as its one other stop, Standard ('off').
 */
export function displayLevel(support: EffortSupport, value: ThinkingEffort | undefined, ultra = false): ThinkingEffort {
  if (ultra && value === 'ultra') return 'ultra'
  return effectiveEffort(support, value) ?? support.recommended
}

/** Standard: the slider's lowest stop for a model that doesn't think, where Ultra is offered — not a level of its own. */
export function isStandard(support: EffortSupport, e: ThinkingEffort | undefined, ultra = false): boolean {
  return ultra && !support.levels.length && e === 'off'
}

/**
 * What a chat keeps for the stop picked: the level — except Standard, which clears the choice (unset), so a model that
 * thinks later runs at its recommended level instead of Off.
 */
export function storedEffort(support: EffortSupport, picked: ThinkingEffort, ultra = false): ThinkingEffort | undefined {
  return isStandard(support, picked, ultra) ? undefined : picked
}

/** A stop's name: Ultracode / Ultra on top, Standard for a model that doesn't think, else the level's own. */
export function levelName(e: ThinkingEffort, kind: UltraKind | undefined, thinks: boolean): string {
  if (e === 'ultra') return ultraLabel(kind ?? 'ultra')
  if (e === 'off' && !thinks && kind) return 'Standard'
  return effortLabel(e)
}
