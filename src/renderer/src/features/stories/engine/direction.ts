// The living world at play time (`@shared/story-direction`): after each passage the story model, as the director,
// notes what the other characters want and will do next (one structured call, in the background while the player reads;
// the next turn waits for it a little). The read rides on the passage (`StoryAction.direction`, by its text's sig — each
// version keeps its own in `altDirections`), and `directionFor` turns it into the next passage's private notes with
// scene-first and the story's own rules. On unless the story switches it off (`AdventureSettings.livingWorld`); the
// phone's own model (offline) skips it.
import type { Adventure, ID, StoryAction } from '@shared/types'
import { directionNote, directionRequest, movesScene, readDirection, tidyPassage, tidyRules, type Direction } from '@shared/story-direction'
import { textSig } from '@shared/story-game'
import { parseJsonLoose } from '@/lib/api'
import { withTextTurn } from '@/lib/flows'
import { useOffline } from '@/lib/offline'
import { db } from '@/stores/db'
import { ownInstructions } from './defaults'
import { complete, storyModel } from './llm'
import { contextLine, isAiAction, isPlayerAction } from './text'
import { helperEffort } from './thinking'

/** The living world is on for this story (unset = on; never on the phone's own model). */
export function livingWorld(adv: Pick<Adventure, 'settings'> | undefined): boolean {
  return !!adv && adv.settings.livingWorld !== false && !useOffline.getState().slowText
}

/** Suggested replies for this story (unset = while the living world is on; never on the phone's own model). */
export function suggestionsOn(adv: Pick<Adventure, 'settings'> | undefined): boolean {
  return !!adv && (adv.settings.suggestReplies ?? adv.settings.livingWorld !== false) && !useOffline.getState().slowText
}

/** The newest passage's suggested replies (while it still has the text they were read from). */
export function repliesFor(adv: Adventure | undefined): string[] {
  if (!adv || !suggestionsOn(adv)) return []
  // A picture asked for (See) since doesn't change what you could do next.
  const last = [...adv.actions].reverse().find((a) => a.type !== 'see')
  if (!last || !isAiAction(last) || !last.text.trim()) return []
  const d = last.direction
  return d && d.sig === textSig(last.text) ? (d.replies ?? []) : []
}

/** A read that already covers what this story wants of it now. */
function covers(d: Direction | undefined, sig: string, world: boolean, replies: boolean): boolean {
  return !!d && d.sig === sig && (!world || !d.light) && (!replies || d.replies !== undefined)
}

/** The read in progress per adventure: a new turn waits for it (a little), so its notes are about the latest passage. */
const inflight = new Map<ID, Promise<void>>()
/** Passages (id + sig) the director came back empty for this session: not asked again on their own. */
const missed = new Set<string>()

/** Wait (at most `ms`) for the adventure's read in progress. */
export async function untilDirected(advId: ID, ms = 25_000): Promise<void> {
  const p = inflight.get(advId)
  if (!p) return
  await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))])
}

const clipEnd = (s: string, n: number): string => (s.length > n ? `…${s.slice(-n)}` : s)

/** The story's people for the director: character cards (the cast first), a few words each. */
function peopleOf(adv: Adventure): string[] {
  const own = adv.player.characterId
  return adv.cards
    .filter((c) => c.type === 'character' && c.name.trim() && c.entry.trim() && (!own || c.characterId !== own) && !c.lore?.disabled)
    .sort((a, b) => Number(!!b.cast) - Number(!!a.cast))
    .map((c) => `${c.name.trim()}: ${c.entry.trim().replace(/\s+/g, ' ').slice(0, 160)}`)
}

/** Read the passage `actionId` (the newest one, normally). A version read before takes its read back; `force` asks again. Never throws. */
export function directPassage(advId: ID, actionId: ID, opts: { force?: boolean } = {}): Promise<void> {
  const prev = inflight.get(advId) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(() => direct(advId, actionId, opts))
  const mine = run.finally(() => {
    if (inflight.get(advId) === mine) inflight.delete(advId)
  })
  inflight.set(advId, mine)
  return mine
}

async function direct(advId: ID, actionId: ID, opts: { force?: boolean }): Promise<void> {
  const adv = db.get('adventures', advId)
  const world = livingWorld(adv)
  const replies = suggestionsOn(adv)
  if (!adv || (!world && !replies)) return
  const idx = adv.actions.findIndex((a) => a.id === actionId)
  const action = adv.actions[idx]
  if (!action || !isAiAction(action) || !action.text.trim()) return
  const sig = textSig(action.text)
  if (!opts.force && covers(action.direction, sig, world, replies)) return
  const known = action.altDirections?.[sig]
  if (known && !opts.force && covers(known, sig, world, replies)) {
    await saveDirection(advId, actionId, known)
    return
  }
  if (!opts.force && missed.has(`${actionId}:${sig}`)) return
  const llm = storyModel(adv)
  if (!llm) return
  const leadAt = idx > 0 && isPlayerAction(adv.actions[idx - 1]) && adv.actions[idx - 1].type !== 'see' ? idx - 1 : -1
  const recent = adv.actions
    .slice(Math.max(0, idx - 3), leadAt >= 0 ? leadAt : idx)
    .filter((a) => a.type !== 'see' && a.text.trim())
    .map((a) => (isAiAction(a) ? a.text.trim() : contextLine(a)))
    .join('\n\n')
  const previous = [...adv.actions.slice(0, idx)].reverse().find((a) => isAiAction(a) && a.text.trim())
  const req = directionRequest({
    passage: action.text,
    action: leadAt >= 0 ? contextLine(adv.actions[leadAt]) : undefined,
    recent: clipEnd(recent, 1500),
    player: adv.player.name,
    people: peopleOf(adv),
    premise: adv.plot.plotEssentials,
    previous: previous?.direction && !previous.direction.light && previous.direction.sig === textSig(previous.text) ? previous.direction : undefined
  }, { world, replies })
  try {
    const text = await withTextTurn(llm, () =>
      complete({ system: `${req.system}\n\nReply with a single JSON object only — no prose, no code fences.`, prompt: req.prompt, json: true, jsonSchema: req.schema, maxTokens: world ? 1000 : 300, temperature: world ? 0.4 : 0.7, llm, effort: helperEffort(adv.settings, 'world') })
    )
    const got = readDirection(parseJsonLoose<Record<string, unknown>>(text), sig, Date.now(), adv.player.name, { light: !world })
    // Replies were asked for: none back is an answer too (not asked again for this version).
    const read = got && replies && !got.replies ? { ...got, replies: [] } : got
    if (!read) {
      missed.add(`${actionId}:${sig}`)
      console.warn('[stories] the living world read nothing usable', text.slice(0, 300))
      return
    }
    await saveDirection(advId, actionId, read)
  } catch (err) {
    missed.add(`${actionId}:${sig}`)
    console.warn('[stories] living world failed', err)
  }
}

/** Put a read on the passage (only while it still has the text it was read from). */
async function saveDirection(advId: ID, actionId: ID, d: Direction): Promise<void> {
  await db.update('adventures', advId, (cur) => ({
    ...cur,
    actions: cur.actions.map((a) => (a.id !== actionId || textSig(a.text) !== d.sig ? a : { ...a, direction: d, altDirections: { ...(a.altDirections ?? {}), [d.sig]: d } }))
  }))
}

/** Read the latest passage when it has no read yet (a story just opened, the living world just switched on). */
export function directLatest(adv: Adventure): void {
  const world = livingWorld(adv)
  const replies = suggestionsOn(adv)
  if (!world && !replies) return
  const last = [...adv.actions].reverse().find((a) => isAiAction(a) && a.text.trim())
  if (!last || covers(last.direction, textSig(last.text), world, replies)) return
  void directPassage(adv.id, last.id)
}

/** The version `text` of a passage, with that version's own read (Retry's arrows). */
export function withDirection(a: StoryAction, text: string): Pick<StoryAction, 'direction'> {
  return { direction: a.altDirections?.[textSig(text)] }
}

/**
 * The private notes for the passage after `history`: the latest passage's read (while it still has the text it was
 * read from), scene-first when the player's newest action — or the passage before — takes the story somewhere new, and
 * the story's own rules. '' when the living world is off.
 */
export function directionFor(adv: Adventure, history: StoryAction[]): string {
  if (!livingWorld(adv)) return ''
  const lastAi = [...history].reverse().find((a) => isAiAction(a) && a.text.trim())
  const direction = lastAi?.direction && !lastAi.direction.light && lastAi.direction.sig === textSig(lastAi.text) ? lastAi.direction : undefined
  const lead = history[history.length - 1]
  const player = lead && isPlayerAction(lead) && lead.type !== 'see' ? lead : undefined
  // The player goes somewhere / skips ahead, or the passage before ended on the way somewhere new.
  const newScene = (!!player?.command && /^timeskip$/i.test(player.command.name)) || movesScene(player?.command ? player.command.input : player?.text) || !!direction?.nextScene
  return directionNote({ direction, newScene, rules: ownInstructions(adv.plot.aiInstructions), player: adv.player.name, playOut: adv.plot.writingGuide !== false && adv.plot.playOut !== false })
}

/** The passage with what slipped in taken back out (the living world's tidy pass), against the passage before it. */
export function tidyFor(adv: Adventure, history: StoryAction[], text: string): string {
  if (!livingWorld(adv) || adv.settings.rawOutput) return text
  const previous = [...history].reverse().find((a) => isAiAction(a) && a.text.trim())?.text
  return tidyPassage(text, { previous, rules: tidyRules(`${ownInstructions(adv.plot.aiInstructions)}\n${adv.plot.authorsNote}`) })
}
