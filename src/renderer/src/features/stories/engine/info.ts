// The INFO box at play time (`@shared/story-text`), while the story's switch is on (`AdventureSettings.infoPanel`,
// unset = on). Who keeps its values (`infoBy`):
// - the narrator (default): it opens every reply with the box, asked for last in the context with the turn Stitch
//   counts, carrying over the box before (read back to it on the latest passages);
// - Stitch: the narrator writes only the story and is shown the box as it stands; after each passage the story model
//   updates the box in a call of its own (`updateInfo`: the turn set by Stitch, no field dropped), and the next turn
//   waits for it.
// Either way the box is kept beside the passage (`StoryAction.info`, each version its own) and can be edited by hand
// (`editInfo`) — the next box carries the edit over.
import { create } from 'zustand'
import type { Adventure, ID, StoryAction } from '@shared/types'
import { INFO_KEEPER_SYSTEM, infoFormat, infoNote, infoStateNote, infoUpdatePrompt, NO_INFO, readInfoUpdate, splitInfo, textSig, turnAt, withInfo } from '@shared/story-text'
import { withTextTurn } from '@/lib/flows'
import { db } from '@/stores/db'
import { complete, storyModel } from './llm'
import { contextLine, isAiAction, isPlayerAction } from './text'
import { helperEffort } from './thinking'

/** The INFO box is on for this story (unset = on). */
export function infoOn(adv: Pick<Adventure, 'settings'> | undefined): boolean {
  return adv?.settings.infoPanel !== false
}

/** Stitch keeps the box's values (the narrator writes only the story). */
export function infoByStitch(adv: Pick<Adventure, 'settings'> | undefined): boolean {
  return infoOn(adv) && adv?.settings.infoBy === 'stitch'
}

/** A passage's box and its words: the box kept with it, or (an older passage) one still written into its text. */
export function boxOf(a: Pick<StoryAction, 'info' | 'text'>): { info?: string; prose: string } {
  if (a.info) return { info: a.info, prose: a.text }
  return a.text.includes('```') ? splitInfo(a.text) : { prose: a.text }
}

/** The latest box in `actions` (before index `before`, or anywhere). */
export function lastBox(actions: StoryAction[], before = actions.length): string | undefined {
  for (let i = Math.min(before, actions.length) - 1; i >= 0; i--) {
    const a = actions[i]
    if (!isAiAction(a) || !a.text.trim()) continue
    const { info } = boxOf(a)
    if (info) return info
  }
  return undefined
}

/** The narrator's note for the passage after `history`: write the box (with its turn), the box as it stands, or none. */
export function infoNoteFor(adv: Pick<Adventure, 'settings'>, history: StoryAction[]): string {
  if (!infoOn(adv)) return NO_INFO
  if (infoByStitch(adv)) return infoStateNote(lastBox(history))
  return infoNote(turnAt(history) + 1, adv.settings.infoFormat)
}

/** How many of the latest passages carry their box back to the narrator (its last values, and the format kept). */
const READ_BACK = 2

/**
 * The passages as the narrator reads them: while the narrator keeps the box, the latest ones with the box they opened
 * with (it carries the values over from there); otherwise without any box (Stitch's comes as a note of its own).
 */
export function narratorHistory(adv: Pick<Adventure, 'settings'>, history: StoryAction[]): StoryAction[] {
  let back = infoOn(adv) && !infoByStitch(adv) ? READ_BACK : 0
  const out = [...history]
  for (let i = out.length - 1; i >= 0; i--) {
    const a = out[i]
    if (!isAiAction(a) || !a.text.trim()) continue
    const { info, prose } = boxOf(a)
    if (back > 0 && info) {
      out[i] = { ...a, text: withInfo(info, prose) }
      back--
    } else if (prose !== a.text) out[i] = { ...a, text: prose }
  }
  return out
}

// ─── Editing by hand ─────────────────────────────────────────────────────────

/** Change a passage's box by hand ('' = take it away); the next box carries it over. */
export async function editInfo(advId: ID, actionId: ID, box: string): Promise<void> {
  const info = box.trim() || undefined
  await db.update('adventures', advId, (cur) => ({
    ...cur,
    updatedAt: Date.now(),
    actions: cur.actions.map((a) => {
      if (a.id !== actionId) return a
      const alt = { ...(a.altInfo ?? {}) }
      if (info) alt[textSig(a.text)] = info
      else delete alt[textSig(a.text)]
      return { ...a, info, altInfo: Object.keys(alt).length ? alt : undefined }
    })
  }))
}

// ─── Stitch keeping the box ──────────────────────────────────────────────────

/** Passages whose box Stitch is writing right now (the card's "Updating…"). */
export const useInfoBusy = create<{ busy: Record<ID, true> }>(() => ({ busy: {} }))
const setBusy = (id: ID, on: boolean): void =>
  useInfoBusy.setState((s) => {
    const busy = { ...s.busy }
    if (on) busy[id] = true
    else delete busy[id]
    return { busy }
  })

/** The update in progress per adventure: a new turn waits for it, so the narrator sees the box as it now stands. */
const inflight = new Map<ID, Promise<void>>()
/** Passages (id + text) the keeper came back empty for this session: not asked again on their own. */
const missed = new Set<string>()

/** Wait (at most `ms`) for the adventure's box update in progress. */
export async function untilInfo(advId: ID, ms = 45_000): Promise<void> {
  const p = inflight.get(advId)
  if (!p) return
  await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))])
}

const clipEnd = (s: string, n: number): string => (s.length > n ? `…${s.slice(-n)}` : s)

/**
 * Stitch updates the box of the passage `actionId` (while it keeps the box): from the box before, the player's move
 * and the passage. A passage that has a box (its own, or its version's) keeps it unless `force` (Update now). Never throws.
 */
export function updateInfo(advId: ID, actionId: ID, opts: { force?: boolean } = {}): Promise<void> {
  const prev = inflight.get(advId) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(() => update(advId, actionId, opts))
  const mine = run.finally(() => {
    if (inflight.get(advId) === mine) inflight.delete(advId)
  })
  inflight.set(advId, mine)
  return mine
}

async function update(advId: ID, actionId: ID, opts: { force?: boolean }): Promise<void> {
  const adv = db.get('adventures', advId)
  if (!adv || !infoByStitch(adv)) return
  const idx = adv.actions.findIndex((a) => a.id === actionId)
  const action = adv.actions[idx]
  if (!action || action.type !== 'continue' || !action.text.trim()) return
  const sig = textSig(action.text)
  if (!opts.force && action.info) return
  const known = action.altInfo?.[sig]
  if (known && !opts.force) {
    await saveBox(advId, actionId, sig, known)
    return
  }
  if (!opts.force && missed.has(`${actionId}:${sig}`)) return
  const llm = storyModel(adv)
  if (!llm) return
  const turn = turnAt(adv.actions, idx)
  const previous = lastBox(adv.actions, idx)
  const lead = idx > 0 && isPlayerAction(adv.actions[idx - 1]) && adv.actions[idx - 1].type !== 'see' ? contextLine(adv.actions[idx - 1]) : undefined
  // No box yet: it starts from the story so far.
  const story = previous
    ? undefined
    : clipEnd(
        adv.actions
          .slice(0, lead ? idx - 1 : idx)
          .filter((a) => a.type !== 'see' && a.text.trim())
          .map((a) => (isAiAction(a) ? boxOf(a).prose.trim() : contextLine(a)))
          .join('\n\n'),
        4000
      )
  const format = infoFormat(adv.settings.infoFormat, turn)
  const prompt = infoUpdatePrompt({ format, previous, action: lead, passage: action.text, story, player: adv.player.name, turn })
  setBusy(actionId, true)
  try {
    const text = await withTextTurn(llm, () => complete({ system: INFO_KEEPER_SYSTEM, prompt, maxTokens: 900, temperature: 0.2, llm, effort: helperEffort(adv.settings, 'upkeep') }))
    const box = readInfoUpdate(text, { turn, previous, format })
    if (!box) {
      missed.add(`${actionId}:${sig}`)
      console.warn('[stories] the INFO box keeper wrote no box', text.slice(0, 300))
      return
    }
    await saveBox(advId, actionId, sig, box)
  } catch (err) {
    missed.add(`${actionId}:${sig}`)
    console.warn('[stories] INFO box update failed', err)
  } finally {
    setBusy(actionId, false)
  }
}

/** Put a box on the passage (only while it still has the text it was written for). */
async function saveBox(advId: ID, actionId: ID, sig: string, box: string): Promise<void> {
  await db.update('adventures', advId, (cur) => ({
    ...cur,
    actions: cur.actions.map((a) => (a.id !== actionId || textSig(a.text) !== sig ? a : { ...a, info: box, altInfo: { ...(a.altInfo ?? {}), [sig]: box } }))
  }))
}

/** The latest passage gets its box when it has none (a story just opened, Stitch just put in charge of the box). */
export function infoLatest(adv: Adventure): void {
  if (!infoByStitch(adv)) return
  const last = [...adv.actions].reverse().find((a) => isAiAction(a) && a.text.trim())
  if (!last || last.type !== 'continue' || boxOf(last).info || useInfoBusy.getState().busy[last.id]) return
  void updateInfo(adv.id, last.id)
}
