// Keeping what the narrator wrote, and keeping every system of the story in step with it. A new passage (or a new
// version of a retried one) goes in through `keepPassage` with its INFO box (`@shared/story-text`); what follows it —
// the living world's read, the memory and summary upkeep — through `afterPassage`. Changes to passages already there (another version,
// an edit, Undo / Redo, a removal) go through `passageChanged` / `storyChanged`: each system takes back what it had for
// a version it read before, reads the newest passage again, the memory drops what it read from passages that aren't
// there any more, and the scene goes back to where the remaining turns put it. The play screen and the agents' story
// tools both use these, so every system sees every passage the same way.
import type { ID, StoryAction } from '@shared/types'
import { dropStale } from '@shared/hindsight'
import { textSig } from '@shared/story-text'
import { db } from '@/stores/db'
import type { ContextResult } from './context'
import { directPassage } from './direction'
import { resyncScene } from './director'
import { editBank } from './hindsight-run'
import { updateInfo } from './info'
import { isAiAction } from './text'
import { keepThinking, passageThinking, storyThinking } from './thinking'
import { upkeep, upkeepStops } from './turn'

export interface KeptPassage {
  /** The new passage's id, or the retried one's. */
  targetId: ID
  /** Regenerating this AI passage: the text becomes a new version of it. */
  retryId?: ID
  text: string
  /** The INFO box the narrator wrote above it (`StoryAction.info`). */
  info?: string
  model?: string
  thought?: { text: string; ms?: number; forced?: boolean }
}

/** A passage's INFO box and its versions' boxes, with `info` as the box of the version `text`. */
function withBox(a: StoryAction, text: string, info: string | undefined): Pick<StoryAction, 'info' | 'altInfo'> {
  const alt = { ...(a.altInfo ?? {}) }
  if (info) alt[textSig(text)] = info
  else delete alt[textSig(text)]
  return { info, altInfo: Object.keys(alt).length ? alt : undefined }
}

/** The version `text` of a passage, with that version's own INFO box (Retry's arrows). */
export function versionOf(a: StoryAction, text: string): StoryAction {
  return { ...a, text, info: a.altInfo?.[textSig(text)] ?? (text === a.text ? a.info : undefined) }
}

/**
 * Keep a passage the narrator wrote: a new one at the end, or a new version of the retried one (its old ones stay).
 * Either way the Redo stack goes — turns undone before were written for a story that's now different.
 */
export async function keepPassage(advId: ID, p: KeptPassage): Promise<void> {
  await db.update('adventures', advId, (cur) => {
    // Thinking is kept on the last few passages (or all, or none — the story's Keep thinking).
    const { keep } = storyThinking(cur.settings)
    const thinking = passageThinking(keep, p.thought)
    const now = Date.now()
    if (p.retryId) {
      return {
        ...cur,
        updatedAt: now,
        lastPlayedAt: now,
        redo: [],
        actions: keepThinking(
          cur.actions.map((a) => {
            if (a.id !== p.retryId) return a
            const alts = a.alternates?.length ? a.alternates : [a.text]
            // The new version's INFO box and living-world read are its own (the old ones stay with their versions).
            const kept = a.info && !a.altInfo?.[textSig(a.text)] ? { ...a, altInfo: { ...(a.altInfo ?? {}), [textSig(a.text)]: a.info } } : a
            return { ...kept, text: p.text, alternates: [...alts.filter((x) => x !== p.text), p.text], model: p.model, direction: undefined, ...withBox(kept, p.text, p.info), ...thinking }
          }),
          keep
        )
      }
    }
    const added: StoryAction = { id: p.targetId, type: 'continue', text: p.text, createdAt: now, alternates: [p.text], model: p.model, ...(p.info ? { info: p.info, altInfo: { [textSig(p.text)]: p.info } } : {}), ...thinking }
    return { ...cur, updatedAt: now, lastPlayedAt: now, redo: [], actions: keepThinking([...cur.actions, added], keep) }
  })
}

/**
 * What follows a passage the narrator wrote: the living world reads what the others will do and, while Stitch keeps
 * the INFO box, the box is updated (the next turn waits for both); after them the memory and the summary catch up
 * (`ctx` = the turn's context).
 */
export function afterPassage(advId: ID, actionId: ID, ctx?: ContextResult): void {
  // What the next turn waits for goes first: the memory's upkeep (background, longer) starts once they're in, so it
  // doesn't stand in front of them on the model (a local server answers one or two requests at a time).
  const first = Promise.all([directPassage(advId, actionId), updateInfo(advId, actionId)])
  // …unless a new turn began meanwhile (it stops upkeep; the next passage's upkeep catches up on this one).
  const stops = upkeepStops(advId)
  if (ctx) void first.finally(() => upkeepStops(advId) === stops && upkeep(advId, ctx))
}

/**
 * Edit a passage's words (its version among Retry's versions too, so flipping versions keeps the edit), then follow it.
 * Redo goes: what was undone was written for the old words.
 */
export async function editPassage(advId: ID, actionId: ID, text: string): Promise<void> {
  await db.update('adventures', advId, (cur) => ({
    ...cur,
    redo: [],
    // Its INFO box stays with it (under the new words' signature).
    actions: cur.actions.map((a) => (a.id === actionId ? { ...a, text, ...(a.alternates?.length ? { alternates: a.alternates.map((x) => (x === a.text ? text : x)) } : {}), ...(a.info ? withBox(a, text, a.info) : {}) } : a)),
    updatedAt: Date.now()
  }))
  passageChanged(advId, actionId)
}

/** Take the last turn back onto the Redo stack (never the opening on its own), then follow it. The turn taken back, if any. */
export async function undoTurn(advId: ID): Promise<StoryAction | undefined> {
  let took: StoryAction | undefined
  await db.update('adventures', advId, (cur) => {
    const last = cur.actions[cur.actions.length - 1]
    if (!last || (last.type === 'start' && cur.actions.length === 1)) return cur
    took = last
    return { ...cur, actions: cur.actions.slice(0, -1), redo: [...cur.redo, last], updatedAt: Date.now() }
  })
  if (took) storyChanged(advId)
  return took
}

/** Bring the last undone turn back, then follow it. The turn brought back, if any. */
export async function redoTurn(advId: ID): Promise<StoryAction | undefined> {
  let back: StoryAction | undefined
  await db.update('adventures', advId, (cur) => {
    back = cur.redo[cur.redo.length - 1]
    return back ? { ...cur, actions: [...cur.actions, back], redo: cur.redo.slice(0, -1), updatedAt: Date.now() } : cur
  })
  if (back) storyChanged(advId)
  return back
}

/** Take a passage out (the player's or the narrator's), then follow it. */
export async function removePassage(advId: ID, actionId: ID): Promise<void> {
  await db.update('adventures', advId, (cur) => ({ ...cur, actions: cur.actions.filter((a) => a.id !== actionId), updatedAt: Date.now() }))
  storyChanged(advId)
}

/**
 * A passage already there changed (another version picked, its text edited): the living world takes back what it had
 * for that version or reads it again — for the newest passage; older ones keep theirs — and the memory drops what it
 * read from the words it had.
 */
export function passageChanged(advId: ID, actionId: ID): void {
  const adv = db.get('adventures', advId)
  const last = adv ? [...adv.actions].reverse().find((a) => isAiAction(a) && a.text.trim()) : undefined
  if (last?.id === actionId) {
    void directPassage(advId, actionId)
    void updateInfo(advId, actionId)
  }
  void syncMemory(advId)
  void resyncScene(advId).catch(() => {})
}

/**
 * Passages were taken away or brought back (Undo, Redo, Erase, a removal): the memory drops what it read from ones that
 * are gone, and the story's scene (where it is, who stands how) goes back to where the remaining turns put it.
 */
export function storyChanged(advId: ID): void {
  void syncMemory(advId)
  void resyncScene(advId).catch(() => {})
}

/** The story's memory without what it read from passages that are gone or reworded (no model call). Never throws. */
export async function syncMemory(advId: ID): Promise<void> {
  try {
    const adv = db.get('adventures', advId)
    const bank = db.get('storyMemory', advId)
    if (!adv || !bank || dropStale(bank, adv.actions) === bank) return
    await editBank(advId, (b) => dropStale(b, db.get('adventures', advId)?.actions ?? adv.actions))
  } catch (err) {
    console.warn('[stories] memory sync failed', err)
  }
}
