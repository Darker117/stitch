// The effort slider's maths (pure — `node scripts/test-effort-ui.mjs`): where each stop sits on the track, which
// level a pointer picks (the nearest stop centre: the knob travels between insets, so the stops aren't spread over the
// whole width), and the level the pill shows — the one a request really runs at.
import { effectiveEffort, type EffortSupport, type ThinkingEffort } from '@shared/llm-params'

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

/** The level the pill and slider show: the chat's choice as it runs on this model (the nearest it has), else recommended. */
export function displayLevel(support: EffortSupport, value: ThinkingEffort | undefined): ThinkingEffort {
  return effectiveEffort(support, value) ?? support.recommended
}
