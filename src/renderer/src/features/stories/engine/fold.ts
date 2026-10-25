// Auto summarization's bookkeeping, pure: what the summary folded in (`foldSig`), whether that changed since (`summaryStale`
// — an undo, edit or removal before `summaryUpTo`, while the summary is still the one Stitch wrote), and the passages to
// fold in pieces the summarizer reads whole (`foldPieces`). `scripts/test-story-fold.mjs` tests it.
import type { Adventure, StoryAction } from '@shared/types'
import { textSig } from '@shared/story-game'
import { contextLine, isAiAction } from './text'

/** The passages auto summarization folded in, as they were (ids and texts of the actions before `upTo`). */
export function foldSig(actions: Pick<StoryAction, 'id' | 'type' | 'text'>[], upTo: number): string {
  return textSig(
    actions
      .slice(0, upTo)
      .filter((a) => a.type !== 'see')
      .map((a) => `${a.id}:${textSig(a.text)}`)
      .join('|')
  )
}

/**
 * The summary folded in passages that were undone, edited or removed since, and it's still the one Stitch wrote (the
 * user's own summary is never written over). Older stories (no record of what was folded) are never stale.
 */
export function summaryStale(adv: Pick<Adventure, 'actions' | 'summaryUpTo' | 'summarySig' | 'summaryMine' | 'plot'>): boolean {
  if (!adv.summarySig || !adv.summaryUpTo) return false
  if (adv.summaryMine && adv.summaryMine !== textSig(adv.plot.storySummary)) return false
  return adv.summaryUpTo > adv.actions.length || foldSig(adv.actions, adv.summaryUpTo) !== adv.summarySig
}

/** The passages `from`..`end` in pieces of about `max` characters (whole passages; `end` = the index after the piece). */
export function foldPieces(actions: Pick<StoryAction, 'type' | 'text' | 'command'>[], from: number, end: number, max = 5500): { text: string; end: number }[] {
  const out: { text: string; end: number }[] = []
  let buf: string[] = []
  let len = 0
  for (let i = from; i < end; i++) {
    const a = actions[i]
    if (a && a.type !== 'see' && a.text.trim()) {
      const t = isAiAction(a) ? a.text.trim() : contextLine(a)
      if (buf.length && len + t.length > max) {
        out.push({ text: buf.join('\n\n'), end: i })
        buf = []
        len = 0
      }
      buf.push(t.length > max ? `${t.slice(0, max)}…` : t)
      len += t.length + 2
    }
  }
  if (buf.length) out.push({ text: buf.join('\n\n'), end })
  return out
}
