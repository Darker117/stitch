// Stories outside the play screen, for app tools: finding stories, starting one the way the start flow does
// (menus, who the player is, the character creator, `${…}` questions), and playing turns the way the play
// screen's controller does (`features/stories/play/usePlay.ts`: Input / Output scripts, the adventure's own model
// and settings, cast sync, upkeep, the adventure's automatic See / Animate / Narrate) — without React.
import { nanoid } from 'nanoid'
import type { ActionType, Adventure, Character, CollectionName, ID, Scenario, StoryAction } from '@shared/types'
import { loadCollection, db } from '@/stores/db'
import { chainResult } from '@/stores/gen'
import { action as makeAction, finalizeAdventure, mergeScenario, needsSetup, scenarioTexts, startAdventure } from '@/features/stories/engine/adventure'
import { addToCast, syncAdventureCast } from '@/features/stories/engine/cast'
import { animateAction, autoClips, narrateAction, seeAction } from '@/features/stories/engine/media'
import { characterKey, findPrompts, isNamePrompt, promptLabel } from '@/features/stories/engine/placeholders'
import { profileName, type PlayerMode, type StartPlayer } from '@/features/stories/engine/player'
import { runInputScripts, runOutputScripts, ScriptStopError } from '@/features/stories/engine/scripts/play'
import { isAiAction } from '@/features/stories/engine/text'
import { keepThinking, passageThinking, storyThinking } from '@/features/stories/engine/thinking'
import { runTurn, upkeep } from '@/features/stories/engine/turn'
import { trackPassage } from '@/features/stories/engine/game'
import { commandInstruction, type ActionCommand } from '@shared/story-game'

const warn = (what: string) => (err: unknown): void => console.warn(`[agent · stories] ${what}`, err)

/** Collections the story engine reads through `db.get` (a tool may run before any page loaded them). */
export async function ensureStoryData(extra: CollectionName[] = []): Promise<void> {
  const names: CollectionName[] = ['scenarios', 'adventures', 'characters', 'assets', 'connectors', 'scripts', ...extra]
  await Promise.all(names.map((n) => loadCollection(n).catch(() => {})))
}

export type StoryHit = { kind: 'scenario'; doc: Scenario } | { kind: 'adventure'; doc: Adventure }

/** A scenario or adventure by id, else by (fuzzy) title — adventures first when `prefer` says so. */
export function findStory(ref: unknown, prefer: 'scenario' | 'adventure' | 'any' = 'any'): StoryHit | undefined {
  const key = typeof ref === 'string' ? ref.trim() : ''
  if (!key) return undefined
  const sc = db.get('scenarios', key)
  const adv = db.get('adventures', key)
  if (adv && prefer !== 'scenario') return { kind: 'adventure', doc: adv }
  if (sc && prefer !== 'adventure') return { kind: 'scenario', doc: sc }
  const low = key.toLowerCase()
  const advs = prefer === 'scenario' ? [] : [...db.all('adventures')].sort((a, b) => (b.lastPlayedAt ?? b.updatedAt) - (a.lastPlayedAt ?? a.updatedAt))
  const scs = prefer === 'adventure' ? [] : db.all('scenarios').filter((s) => !s.parentId)
  const title = (t: string): string => t.trim().toLowerCase()
  const a = advs.find((x) => title(x.title) === low) ?? (prefer === 'adventure' ? advs.find((x) => title(x.title).includes(low)) : undefined)
  if (a) return { kind: 'adventure', doc: a }
  const s = scs.find((x) => title(x.title) === low) ?? scs.find((x) => title(x.title).includes(low))
  if (s) return { kind: 'scenario', doc: s }
  const b = advs.find((x) => title(x.title).includes(low))
  return b ? { kind: 'adventure', doc: b } : undefined
}

/** Shorten to about `max` characters, ending on a sentence when one ends near the cut. */
export function clipText(text: string, max: number): string {
  const t = text.trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf('.\n'), cut.lastIndexOf('”'))
  return `${(end > max * 0.6 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '')).trim()}…`
}

/** Turns played (the opening doesn't count), as the Stories page counts them. */
export const turnCount = (a: Adventure): number => a.actions.filter((x) => x.type !== 'start').length

// ─── Starting a story ────────────────────────────────────────────────────────

export interface StartInput {
  /** Picks through multiple-choice menus, in order: option numbers (1-based) or titles. */
  choices: string[]
  as?: PlayerMode
  characterId?: ID
  heroName?: string
  /** Answers by creator field label ("Class") or question text; matched loosely. */
  answers: Record<string, string>
  cast: Character[]
  /** Pick menu options and creator options at random when not given. */
  surprise: boolean
}

export interface StartNeeds {
  /** A menu still to choose from. */
  choice?: { prompt: string; options: { n: number; title: string; description?: string }[]; chosen: string[] }
  heroName?: boolean
  /** Character-creator fields and their options. */
  fields?: { label: string; options: string[] }[]
  /** Free-form questions the scenario asks. */
  questions?: string[]
}

const pickRandom = <T>(xs: T[]): T | undefined => xs[Math.floor(Math.random() * xs.length)]

function matchOption<T extends { title?: string; name?: string }>(options: T[], want: string): T | undefined {
  const w = want.trim().toLowerCase()
  if (!w) return undefined
  const n = Number(w)
  if (Number.isInteger(n) && n >= 1 && n <= options.length) return options[n - 1]
  const label = (o: T): string => (o.title ?? o.name ?? '').trim().toLowerCase()
  return options.find((o) => label(o) === w) ?? options.find((o) => label(o).includes(w) || (label(o) && w.includes(label(o))))
}

function answerFor(answers: Record<string, string>, ...keys: string[]): string | undefined {
  const norm = (s: string): string => s.trim().toLowerCase().replace(/^character\./, '').replace(/[_\s]+/g, ' ').replace(/[.…:?]+$/, '')
  const want = keys.map(norm)
  for (const [k, v] of Object.entries(answers)) if (typeof v === 'string' && v.trim() && want.includes(norm(k))) return v.trim()
  return undefined
}

/**
 * Start a scenario the way the Stories UI does, answering its start flow from `input`. When something must still
 * be chosen or answered, returns what (and nothing is created). Otherwise the adventure is created and finalized,
 * and — like the play screen after its setup — the AI writes the first scene when the opening leaves it to them.
 */
export async function startStory(root: Scenario, input: StartInput): Promise<{ needs: StartNeeds } | { adventure: Adventure; writeOpening: boolean; player: StartPlayer }> {
  // Multiple-choice menus (nested), as the start flow walks them.
  const path: Scenario[] = [root]
  const picks = [...input.choices]
  for (let node = root; node.openingType === 'multipleChoice' && node.choices.length; ) {
    const options = node.choices.map((id) => db.get('scenarios', id)).filter((s): s is Scenario => !!s)
    if (!options.length) break
    const want = picks.shift()
    const pick = (want ? matchOption(options, want) : undefined) ?? (input.surprise ? pickRandom(options) : undefined)
    if (!pick) {
      return {
        needs: {
          choice: { prompt: node.opening.trim() || 'Choose your scenario:', options: options.map((o, i) => ({ n: i + 1, title: o.title || `Choice ${i + 1}`, description: o.description ? clipText(o.description, 160) : undefined })), chosen: path.slice(1).map((s) => s.title) }
        }
      }
    }
    path.push(pick)
    node = pick
  }
  const resolved = path.slice(1).reduce((acc, s) => mergeScenario(acc, s), path[0])
  const creator = resolved.openingType === 'characterCreator'
  const as: PlayerMode = input.as ?? (creator ? 'story' : 'persona')
  const character = as === 'character' && input.characterId ? db.get('characters', input.characterId) : undefined
  if (as === 'character' && !character) throw new Error('Say which of the user’s characters to play (play_as "character" needs `character`).')
  const hero = as === 'story'

  const needs: StartNeeds = {}
  const values: Record<string, string> = {}
  if (creator) {
    if (hero) {
      const name = input.heroName?.trim() || answerFor(input.answers, 'name', 'character.name', 'hero name')
      if (name) values['character.name'] = name
      else needs.heroName = true
    }
    for (const f of resolved.creatorFields) {
      const options = resolved.cards.filter((c) => c.type === f.cardType && (f.cardType !== 'custom' || (c.customType ?? '').toLowerCase() === (f.customType ?? f.label).toLowerCase()) && c.name.trim())
      if (!options.length) continue
      const want = answerFor(input.answers, f.label, characterKey(f.label))
      const pick = (want ? matchOption(options, want) : undefined) ?? (input.surprise ? pickRandom(options) : undefined)
      if (pick) values[characterKey(f.label)] = pick.name
      else (needs.fields ??= []).push({ label: f.label, options: options.map((o) => o.name) })
    }
  }
  for (const key of findPrompts(scenarioTexts(resolved))) {
    if (!hero && isNamePrompt(key)) continue
    const v = answerFor(input.answers, key, promptLabel(key))
    if (v) values[key] = v
    else if (hero && isNamePrompt(key) && (input.heroName?.trim() || values['character.name'])) values[key] = input.heroName?.trim() || values['character.name']
    else (needs.questions ??= []).push(promptLabel(key))
  }
  if (needs.heroName || needs.fields?.length || needs.questions?.length) return { needs }

  const adv = await startAdventure(root)
  const cur = db.get('adventures', adv.id) ?? adv
  let player: StartPlayer
  let filled = values
  if (hero) {
    const nameKey = findPrompts(scenarioTexts(resolved)).find((k) => isNamePrompt(k))
    const name = values['character.name']?.trim() || (nameKey ? values[nameKey]?.trim() : '') || (creator ? cur.player.name : '')
    player = { as: 'story', name }
  } else {
    // Yourself / your character: their name fills the creator's `${character.name}` and any name question.
    const name = (character ? character.name.trim() : profileName()) || 'You'
    filled = { ...values, 'character.name': name }
    for (const key of findPrompts(scenarioTexts(resolved))) if (isNamePrompt(key)) filled[key] = name
    player = character ? { as: 'character', characterId: character.id } : { as: 'persona' }
  }
  const cast = input.cast.filter((c) => c.id !== character?.id)
  const done = finalizeAdventure(cur, resolved, filled, player)
  const next = cast.length ? { ...done, cards: addToCast(done.cards, cast) } : done
  await db.put('adventures', next)
  return { adventure: next, writeOpening: creator || !next.actions.length, player }
}

// ─── Turns ───────────────────────────────────────────────────────────────────

export type TurnMode = 'do' | 'say' | 'story' | 'continue' | 'retry' | 'undo'

export interface TurnOutcome {
  /** The player's action as it was added (after Input scripts). */
  action?: StoryAction
  /** The AI's new (or retried) passage. */
  passage?: StoryAction
  /** Why no passage came (a script stopped it, nothing to undo…). */
  note?: string
  /** Automatic media the adventure's settings started for the passage. */
  media?: ('see' | 'animate' | 'narrate')[]
}

const turning = new Set<ID>()

/**
 * Is the adventure waiting for its start flow (who to play, menus, questions)? Finishing it always sets who the
 * player is, so a finalized adventure whose opening is left to the AI (empty) isn't waiting.
 */
export function awaitingSetup(adv: Adventure): boolean {
  const s = adv.scenarioId ? db.get('scenarios', adv.scenarioId) : undefined
  return adv.actions.length === 0 && !adv.player.as && !!s && needsSetup(s, adv)
}

/**
 * One turn, as the play screen plays it: the player's action through the Input scripts, then the story model's
 * continuation (the adventure's model and samplers, Context scripts, a story plan's turn-taking), the Output
 * scripts, upkeep (summary, memories), and the adventure's automatic See / Animate / Narrate.
 */
export async function playTurn(advId: ID, mode: TurnMode, raw: string, signal?: AbortSignal, command?: ActionCommand): Promise<TurnOutcome> {
  if (turning.has(advId)) throw new Error('A turn is already being written in this story — wait for it to finish.')
  turning.add(advId)
  try {
    await ensureStoryData()
    const adv = db.get('adventures', advId)
    if (!adv) throw new Error('There is no adventure with that id (scenarios are started with start_story).')
    if (awaitingSetup(adv)) throw new Error('This adventure hasn’t been set up yet (who the player is / its questions). Start the scenario with start_story instead, or open it to finish the setup.')
    if (mode === 'undo') {
      const last = adv.actions[adv.actions.length - 1]
      if (!last || (last.type === 'start' && adv.actions.length === 1)) return { note: 'Nothing to undo.' }
      await db.update('adventures', advId, (cur) => ({ ...cur, actions: cur.actions.slice(0, -1), redo: [...cur.redo, cur.actions[cur.actions.length - 1]], updatedAt: Date.now() }))
      return { note: `Took back the last ${isAiAction(last) ? 'passage' : 'action'} (it can be redone in the play screen).` }
    }
    let retryId: ID | undefined
    let added: StoryAction | undefined
    const text = raw.trim()
    if (mode === 'retry') {
      const last = adv.actions[adv.actions.length - 1]
      if (last && isAiAction(last) && last.type !== 'start') retryId = last.id
    } else if (command) {
      // A slash command the story turns into its next passage (`@shared/story-game`): no Input scripts on it.
      const a = makeAction('story', text, { command: { ...command, ...(text ? { input: text } : {}) } })
      added = a
      await db.update('adventures', advId, (cur) => ({ ...cur, actions: [...cur.actions, a], redo: [], updatedAt: Date.now(), lastPlayedAt: Date.now() }))
    } else if (mode !== 'continue' && text) {
      // Input hook: scripts may rewrite the action, or stop the turn.
      let type: ActionType = mode
      let body = text
      const res = await runInputScripts(advId, type, body)
      if (res?.stop) return { note: 'A story script stopped this turn.' }
      if (res) {
        type = res.type
        body = res.text
      }
      if (body.trim()) {
        const a = makeAction(type, body)
        added = a
        await db.update('adventures', advId, (cur) => ({ ...cur, actions: [...cur.actions, a], redo: [], updatedAt: Date.now(), lastPlayedAt: Date.now() }))
      }
    }
    let passage: StoryAction | string
    try {
      passage = await generate(advId, retryId, signal)
    } catch (err) {
      // The model failed: take the player's action back out, so trying again doesn't write it twice.
      if (added) {
        const id = added.id
        await db.update('adventures', advId, (cur) => (cur.actions[cur.actions.length - 1]?.id === id ? { ...cur, actions: cur.actions.slice(0, -1), updatedAt: Date.now() } : cur)).catch(() => {})
      }
      throw err
    }
    if (typeof passage === 'string') return { action: added, note: passage }
    return { action: added, passage, media: autoMedia(advId, passage.id) }
  } finally {
    turning.delete(advId)
  }
}

/** Stream a continuation of the current history (or regenerate `retryId`) and keep it. A string = why nothing was kept. */
async function generate(advId: ID, retryId: ID | undefined, signal?: AbortSignal): Promise<StoryAction | string> {
  // Cast cards that follow their character pick up profile edits before the AI reads them.
  await syncAdventureCast(advId)
  const adv = db.get('adventures', advId)
  if (!adv) return 'The adventure is gone.'
  const idx = retryId ? adv.actions.findIndex((a) => a.id === retryId) : -1
  const history = idx >= 0 ? adv.actions.slice(0, idx) : adv.actions
  const targetId = retryId ?? nanoid(10)
  // The player's last action ran a slash command: its instruction goes with this turn.
  const lead = history[history.length - 1]
  const h = runTurn(adv, history, () => {}, undefined, { command: lead?.command ? commandInstruction(lead.command.prompt, lead.command.input ?? '', false) : undefined })
  const onAbort = (): void => h.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  let res: Awaited<typeof h.done>
  try {
    res = await h.done
  } catch (err) {
    if (err instanceof ScriptStopError) return `A story script stopped this turn: ${err.message}`
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
  // Output hook: scripts may rewrite (or swallow) the reply before it is kept.
  const final = (await runOutputScripts(advId, history, res.text)).trim()
  if (!final) return 'A story script replaced the reply with nothing, so no passage was added.'
  const model = res.llm.model
  // Only the thinking itself is timed (not a wait behind a render, nor the prose).
  const thought = res.reasoning ? { text: res.reasoning, ms: res.thinkingMs, forced: res.forced } : undefined
  await db.update('adventures', advId, (cur) => {
    // Thinking is kept on the last few passages (or all, or none — the story's Keep thinking).
    const { keep } = storyThinking(cur.settings)
    const thinking = passageThinking(keep, thought)
    if (retryId) {
      return {
        ...cur,
        updatedAt: Date.now(),
        lastPlayedAt: Date.now(),
        actions: keepThinking(
          cur.actions.map((a) => {
            if (a.id !== retryId) return a
            const alts = a.alternates?.length ? a.alternates : [a.text]
            return { ...a, text: final, alternates: [...alts.filter((x) => x !== final), final], model, state: undefined, ...thinking }
          }),
          keep
        )
      }
    }
    return {
      ...cur,
      updatedAt: Date.now(),
      lastPlayedAt: Date.now(),
      actions: keepThinking([...cur.actions, { id: targetId, type: 'continue', text: final, createdAt: Date.now(), alternates: [final], model, ...thinking }], keep)
    }
  })
  // The story game reads what the passage changed (the next turn waits for it).
  void trackPassage(advId, targetId)
  void upkeep(advId, res.context)
  return db.get('adventures', advId)?.actions.find((a) => a.id === targetId) ?? { id: targetId, type: 'continue', text: final, createdAt: Date.now() }
}

/** Resolve once `assetId` shows up in the turn's media (main attaches it as the job lands). */
async function untilAttached(advId: ID, actionId: ID, assetId: ID, timeoutMs = 8000): Promise<void> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const a = db.get('adventures', advId)?.actions.find((x) => x.id === actionId)
    if (!a || a.media?.some((m) => m.assetId === assetId)) return
    await new Promise((r) => setTimeout(r, 150))
  }
}

/** The adventure's automatic media for a new passage (Settings of the story: Auto See / Animate / Narrate). */
function autoMedia(advId: ID, actionId: ID): TurnOutcome['media'] {
  const adv = db.get('adventures', advId)
  const target = adv?.actions.find((a) => a.id === actionId)
  if (!adv || !target) return undefined
  const { autoSee, autoNarrate } = adv.settings
  // No video model that can run: clips are skipped (said once), stills still render.
  const autoAnimate = autoClips(adv)
  const out: NonNullable<TurnOutcome['media']> = []
  if (autoSee && autoAnimate) {
    out.push('see', 'animate')
    // The still first, then the clip from it so they match.
    void (async () => {
      const [job] = await seeAction(adv, target)
      if (!job) return
      // The still — its draft when the repaint that puts the characters in failed (the clip still comes).
      const done = await chainResult(job.id)
      if (!done.outputs.length) return
      await untilAttached(advId, actionId, done.outputs[0])
      const fresh = db.get('adventures', advId)
      const t = fresh?.actions.find((a) => a.id === actionId)
      if (fresh && t) await animateAction(fresh, t)
    })().catch(warn('auto see + animate'))
  } else if (autoSee) {
    out.push('see')
    void seeAction(adv, target).catch(warn('auto see'))
  } else if (autoAnimate) {
    out.push('animate')
    void animateAction(adv, target).catch(warn('auto animate'))
  }
  if (autoNarrate) {
    out.push('narrate')
    void narrateAction(adv, target).catch(warn('auto narrate'))
  }
  return out.length ? out : undefined
}
