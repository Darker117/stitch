// The story game at play time (`@shared/story-game`): the tracker that reads each passage into the game's state
// (one structured call after the passage, on the story model — the next turn waits for it), the epilogue when an
// ending is reached, slash commands answered out of the story (asides), setting a game up with AI, and the user's
// own commands.
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { Adventure, ID, StoryAction } from '@shared/types'
import {
  boxText,
  commandsFor,
  emptyGame,
  endingsDue,
  epiloguePrompt,
  gameOn,
  hasStatusBox,
  infoPreset,
  judgedEndings,
  readSetup,
  readTracker,
  SETUP_SCHEMA,
  SETUP_SYSTEM,
  settleEnding,
  showsBox,
  shown,
  stateBefore,
  textSig,
  topNumbers,
  trackerRequest,
  turnAt,
  valuesOf,
  withoutStatusBoxes,
  type GameMoment,
  type ReachedEnding,
  type StoryAside,
  type StoryCommand,
  type StoryGame,
  type TurnState,
  type VarValue
} from '@shared/story-game'
import { parseJsonLoose } from '@/lib/api'
import { withTextTurn } from '@/lib/flows'
import { db, loadCollection, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import type { StoryInfo } from './ai'
import { complete, storyModel } from './llm'
import { contextLine, isAiAction, isPlayerAction } from './text'
import { helperEffort } from './thinking'

/** The adventure's game while it's switched on. */
export function gameOf(adv: Pick<Adventure, 'game'> | undefined): StoryGame | undefined {
  return gameOn(adv?.game) ? adv!.game : undefined
}

// ─── The info panel ──────────────────────────────────────────────────────────

/** The info panel isn't switched off for this story (`AdventureSettings.infoPanel`, unset = on). */
export function infoPanelOn(adv: Pick<Adventure, 'settings'> | undefined): boolean {
  return adv?.settings.infoPanel !== false
}

/** The narrator wrote status boxes lately (a story whose own instructions ask for one). */
function writesBoxes(adv: Pick<Adventure, 'actions'>): boolean {
  let seen = 0
  for (let i = adv.actions.length - 1; i >= 0 && seen < 6; i--) {
    const a = adv.actions[i]
    if (!isAiAction(a) || !a.text.trim()) continue
    seen++
    if (hasStatusBox(a.text)) return true
  }
  return false
}

/** What the switch reads: on while it isn't switched off and there's a panel to show (the game's box, the story's own). */
export function infoPanelShowing(adv: Pick<Adventure, 'settings' | 'game' | 'actions'>): boolean {
  return infoPanelOn(adv) && (showsBox(gameOf(adv)) || writesBoxes(adv))
}

/**
 * The change that switches the info panel on or off. On for a story with nothing to show: a game whose box was only
 * switched off comes back on, else the story gets the starter box (`infoPreset`, names it already keeps skipped).
 */
export function infoPanelPatch(cur: Adventure, on: boolean): Pick<Adventure, 'settings'> & Partial<Pick<Adventure, 'game'>> {
  const settings = { ...cur.settings, infoPanel: on }
  if (!on || showsBox(gameOf(cur)) || writesBoxes(cur)) return { settings }
  const g = cur.game ?? emptyGame()
  if (g.vars.some(shown)) return { settings, game: { ...g, enabled: true } }
  const have = new Set(g.vars.map((v) => v.name.trim().toLowerCase()))
  const add = infoPreset(() => nanoid(8)).filter((v) => !have.has(v.name.toLowerCase()))
  return { settings, game: { ...g, enabled: true, vars: [...add, ...g.vars] } }
}

/** Switch the info panel (the box's own Hide, app tools): written at once; a box just set up reads the latest passage. */
export async function setInfoPanel(advId: ID, on: boolean): Promise<void> {
  await db.update('adventures', advId, (cur) => ({ ...cur, ...infoPanelPatch(cur, on) }))
  const adv = db.get('adventures', advId)
  if (on && adv) trackLatest(adv)
}

/** The passages as the narrator reads them: without their status boxes while the info panel is off. */
export function narratorHistory(adv: Pick<Adventure, 'settings'>, history: StoryAction[]): StoryAction[] {
  if (infoPanelOn(adv)) return history
  return history.map((a) => (isAiAction(a) && hasStatusBox(a.text) ? { ...a, text: withoutStatusBoxes(a.text) } : a))
}

/** What the narrator gets of the game for the passage after `history`. */
export function momentFor(adv: Pick<Adventure, 'game'>, history: StoryAction[]): GameMoment | undefined {
  const game = gameOf(adv)
  if (!game) return undefined
  return { game, state: stateBefore(history), turn: turnAt(history) + 1 }
}

// ─── The tracker ─────────────────────────────────────────────────────────────

/** Passages being read right now (the UI's "Updating the game…"). */
export const useGameTrack = create<{ busy: Record<ID, true> }>(() => ({ busy: {} }))
const setBusy = (id: ID, on: boolean): void =>
  useGameTrack.setState((s) => {
    const busy = { ...s.busy }
    if (on) busy[id] = true
    else delete busy[id]
    return { busy }
  })

/** The read in progress per adventure: a new turn waits for it, so it's written with the state as it now stands. */
const inflight = new Map<ID, Promise<void>>()
/** Passages (id + text) the tracker came back empty for this session: not asked again on their own. */
const missed = new Set<string>()

/** Wait (at most `ms`) for the adventure's read in progress. */
export async function untilTracked(advId: ID, ms = 60_000): Promise<void> {
  const p = inflight.get(advId)
  if (!p) return
  await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))])
}

const clip = (s: string, n: number): string => (s.length > n ? `…${s.slice(-n)}` : s)

/**
 * Read the passage `actionId` into the game's state. A version of it that was read before takes its state back without
 * asking; `force` reads it again (Update now). Never throws.
 */
export function trackPassage(advId: ID, actionId: ID, opts: { force?: boolean } = {}): Promise<void> {
  const prev = inflight.get(advId) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(() => track(advId, actionId, opts))
  const mine = run.finally(() => {
    if (inflight.get(advId) === mine) inflight.delete(advId)
  })
  inflight.set(advId, mine)
  return mine
}

async function track(advId: ID, actionId: ID, opts: { force?: boolean }): Promise<void> {
  const adv = db.get('adventures', advId)
  const game = gameOf(adv)
  if (!adv || !game) return
  const idx = adv.actions.findIndex((a) => a.id === actionId)
  const action = adv.actions[idx]
  if (!action || !isAiAction(action) || !action.text.trim()) return
  const sig = textSig(action.text)
  if (!opts.force && action.state?.sig === sig) return
  const known = action.altStates?.[sig]
  if (known && !opts.force) {
    await saveState(advId, actionId, sig, known)
    return
  }
  if (!opts.force && missed.has(`${actionId}:${sig}`)) return
  const llm = storyModel(adv)
  if (!llm) return
  const before = stateBefore(adv.actions, idx)
  const turn = turnAt(adv.actions, idx)
  const lead = idx > 0 && isPlayerAction(adv.actions[idx - 1]) && adv.actions[idx - 1].type !== 'see' ? contextLine(adv.actions[idx - 1]) : undefined
  const recent = adv.actions
    .slice(Math.max(0, idx - 4), lead ? idx - 1 : idx)
    .filter((a) => a.type !== 'see' && a.text.trim())
    .map((a) => (isAiAction(a) ? a.text.trim() : contextLine(a)))
    .join('\n\n')
  const reached = (adv.endings ?? []).map((e) => e.id)
  // Endings due by the schedule; the tracker judges only the ones with conditions in words, and code decides from the
  // state after the passage (an ending whose rules don't hold is never reached, whatever the reply says).
  const due = action.type === 'continue' ? endingsDue(game, turn, reached) : []
  const endings = judgedEndings(due)
  const req = trackerRequest({ game, before, turn, action: lead, passage: action.text, recent: clip(recent, 1600), endings, player: adv.player.name })
  setBusy(actionId, true)
  try {
    const text = await withTextTurn(llm, () =>
      complete({ system: `${req.system}\n\nReply with a single JSON object only — no prose, no code fences.`, prompt: req.prompt, json: true, jsonSchema: req.schema, maxTokens: 1200, temperature: 0.2, llm, effort: helperEffort(adv.settings, 'upkeep') })
    )
    const raw = parseJsonLoose<Record<string, unknown>>(text)
    if (!raw) {
      missed.add(`${actionId}:${sig}`)
      console.warn('[stories] the game tracker returned nothing readable', text.slice(0, 300))
      return
    }
    const read = readTracker(raw, game, before, turn, req, endings, () => nanoid(8))
    const ending = settleEnding(game, due, read.vars, read.ending)
    const state: TurnState = { vars: read.vars, changes: read.changes, events: read.events, sig, at: Date.now(), ...(ending ? { ending: { id: ending } } : {}), ...(read.picture ? { picture: read.picture } : {}) }
    const saved = await saveState(advId, actionId, sig, state)
    if (saved && ending) void reachEnding(advId, actionId, ending)
  } catch (err) {
    missed.add(`${actionId}:${sig}`)
    console.warn('[stories] game tracker failed', err)
  } finally {
    setBusy(actionId, false)
  }
}

/** Put a state on the passage (only while it still has the text it was read from). */
async function saveState(advId: ID, actionId: ID, sig: string, state: TurnState): Promise<boolean> {
  let ok = false
  await db.update('adventures', advId, (cur) => ({
    ...cur,
    actions: cur.actions.map((a) => {
      if (a.id !== actionId || textSig(a.text) !== sig) return a
      ok = true
      return { ...a, state, altStates: { ...(a.altStates ?? {}), [sig]: state } }
    })
  }))
  return ok
}

/** Read the latest passage when it has no state yet (a story just opened, a game just switched on). */
export function trackLatest(adv: Adventure): void {
  if (!gameOf(adv)) return
  const last = [...adv.actions].reverse().find((a) => isAiAction(a) && a.text.trim())
  if (!last || last.state?.sig === textSig(last.text) || useGameTrack.getState().busy[last.id]) return
  void trackPassage(adv.id, last.id)
}

/** The version `text` of a passage, with that version's own state (Retry's arrows). */
export function withVersion(a: StoryAction, text: string): StoryAction {
  const st = a.altStates?.[textSig(text)]
  return { ...a, text, state: st }
}

/** The user sets values themselves (side panel → Game → Now): on the latest passage, kept over a re-read. */
export async function setValues(advId: ID, values: Record<ID, VarValue>): Promise<void> {
  await db.update('adventures', advId, (cur) => {
    const i = cur.actions.map((a) => isAiAction(a) && !!a.text.trim()).lastIndexOf(true)
    if (i < 0 || !cur.game) return cur
    const a = cur.actions[i]
    const base = a.state ?? stateBefore(cur.actions, i)
    const vars = { ...valuesOf(cur.game, base), ...values }
    // The passage's own state keeps its changes and ending; one carried from before starts clean.
    const own = base === a.state
    const state: TurnState = { vars, events: base?.events, changes: own ? a.state?.changes : [], ...(own && a.state?.ending ? { ending: a.state.ending } : {}), sig: textSig(a.text), at: Date.now(), byUser: true }
    const actions = [...cur.actions]
    actions[i] = { ...a, state, altStates: { ...(a.altStates ?? {}), [state.sig]: state } }
    return { ...cur, actions }
  })
}

/** Set an event's state by hand (the side panel). */
export async function setEventState(advId: ID, eventId: ID, next: NonNullable<TurnState['events']>[number]['state'] | 'remove'): Promise<void> {
  await db.update('adventures', advId, (cur) => {
    const i = cur.actions.map((a) => isAiAction(a) && !!a.text.trim()).lastIndexOf(true)
    if (i < 0 || !cur.game) return cur
    const a = cur.actions[i]
    const base = a.state ?? stateBefore(cur.actions, i)
    const turn = turnAt(cur.actions, i)
    const all = base?.events ?? []
    const planned = cur.game.events.find((e) => e.id === eventId)
    let events = all.filter((e) => e.id !== eventId)
    if (next !== 'remove') {
      const had = all.find((e) => e.id === eventId)
      events = [...events, had ? { ...had, state: next, since: turn } : { id: eventId, name: planned?.name ?? 'Event', state: next, when: planned?.when, planned: !!planned, since: turn }]
    }
    const own = base === a.state
    const state: TurnState = { vars: valuesOf(cur.game, base), events, changes: own ? a.state?.changes : [], ...(own && a.state?.ending ? { ending: a.state.ending } : {}), sig: textSig(a.text), at: Date.now(), byUser: true }
    const actions = [...cur.actions]
    actions[i] = { ...a, state, altStates: { ...(a.altStates ?? {}), [state.sig]: state } }
    return { ...cur, actions }
  })
}

// ─── Endings ─────────────────────────────────────────────────────────────────

async function reachEnding(advId: ID, actionId: ID, endingId: ID): Promise<void> {
  const adv = db.get('adventures', advId)
  const game = gameOf(adv)
  const ending = game?.endings.find((e) => e.id === endingId)
  if (!adv || !game || !ending) return
  const idx = adv.actions.findIndex((a) => a.id === actionId)
  const values = valuesOf(game, adv.actions[idx]?.state)
  const reached: ReachedEnding = { id: ending.id, name: ending.name, turn: turnAt(adv.actions, idx), actionId, at: Date.now(), rarity: ending.rarity, top: topNumbers(game, values) }
  await db.update('adventures', advId, (cur) => ({ ...cur, endings: [...(cur.endings ?? []).filter((e) => e.id !== ending.id), reached] }))
  toast.success(`Ending reached: ${ending.name}`, 'Its epilogue is being written — keep playing whenever you like.')
  const llm = storyModel(adv)
  if (!llm) return
  try {
    const recent = adv.actions
      .slice(Math.max(0, idx - 5), idx + 1)
      .filter((a) => a.type !== 'see' && a.text.trim())
      .map((a) => (isAiAction(a) ? a.text.trim() : contextLine(a)))
      .join('\n\n')
    const p = epiloguePrompt(ending, { title: adv.title, player: adv.player.name, state: boxText(game, values, reached.turn), recent: clip(recent, 5000) })
    const epilogue = (await withTextTurn(llm, () => complete({ ...p, llm, maxTokens: 900, temperature: 0.8, effort: helperEffort(adv.settings, 'writing') }))).trim()
    if (!epilogue) return
    await db.update('adventures', advId, (cur) => ({
      ...cur,
      endings: (cur.endings ?? []).map((e) => (e.id === ending.id ? { ...e, epilogue } : e)),
      actions: cur.actions.map((a) => (a.id === actionId && a.state?.ending?.id === ending.id ? { ...a, state: { ...a.state, ending: { id: ending.id, epilogue } } } : a))
    }))
  } catch (err) {
    console.warn('[stories] epilogue failed', err)
  }
}

/** Write an ending's epilogue again (the ending card's button). */
export async function rewriteEpilogue(advId: ID, endingId: ID): Promise<void> {
  const r = db.get('adventures', advId)?.endings?.find((e) => e.id === endingId)
  if (r) await reachEnding(advId, r.actionId, endingId)
}

// ─── Commands ────────────────────────────────────────────────────────────────

/** Keep an out-of-story answer (after the latest passage; one with the same id is written over — Ask again). */
export async function saveAside(advId: ID, entry: Omit<StoryAside, 'after'>): Promise<StoryAside> {
  let saved: StoryAside = entry
  await db.update('adventures', advId, (cur) => {
    const had = (cur.asides ?? []).find((x) => x.id === entry.id)
    saved = had ? { ...had, text: entry.text, model: entry.model, at: entry.at, reasoning: entry.reasoning } : { ...entry, after: cur.actions.at(-1)?.id }
    return { ...cur, asides: had ? (cur.asides ?? []).map((x) => (x.id === entry.id ? saved : x)) : [...(cur.asides ?? []), saved] }
  })
  return saved
}

/** Every command a story offers (its own, the user's, the built-in ones). */
export function useStoryCommands(adv: Pick<Adventure, 'game'> | undefined): StoryCommand[] {
  const mine = useCollection('storyCommands')
  return commandsFor(adv?.game?.commands, mine)
}

/** The same outside React (the user's commands read first). */
export async function storyCommands(adv: Pick<Adventure, 'game'> | undefined): Promise<StoryCommand[]> {
  await loadCollection('storyCommands')
  return commandsFor(adv?.game?.commands, db.all('storyCommands'))
}

// ─── Setting a game up with AI ───────────────────────────────────────────────

/** The story model proposes the box, the state, events and endings from the story's setup. */
export async function suggestGame(info: StoryInfo, llm = storyModel(), signal?: AbortSignal): Promise<StoryGame> {
  const cards = info.cards
    .filter((c) => c.entry.trim())
    .slice(0, 14)
    .map((c) => `- ${c.name}: ${c.entry.trim().slice(0, 240)}`)
    .join('\n')
  const prompt = [
    info.title && `Title: ${info.title}`,
    info.description && `Description: ${info.description}`,
    info.plot.plotEssentials.trim() && `Plot essentials:\n${info.plot.plotEssentials.trim().slice(0, 3000)}`,
    info.opening.trim() && `Opening:\n${info.opening.trim().slice(0, 2500)}`,
    cards && `Story cards:\n${cards}`,
    'Design the game systems for this story.'
  ]
    .filter(Boolean)
    .join('\n\n')
  const text = await complete({ system: `${SETUP_SYSTEM}\n\nReply with a single JSON object only — no prose, no code fences.`, prompt, json: true, jsonSchema: SETUP_SCHEMA, maxTokens: 2400, temperature: 0.6, llm, signal })
  const raw = parseJsonLoose<Record<string, unknown>>(text)
  if (!raw) throw new Error('The story model didn’t answer with a game — try again, or a bigger model.')
  const got = readSetup(raw, () => nanoid(8))
  return { ...emptyGame(), ...got }
}
