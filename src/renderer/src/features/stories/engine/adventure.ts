// Adventure lifecycle: create from a scenario, resolve multiple-choice
// branches, fill placeholders, and apply the character creator.
import { nanoid } from 'nanoid'
import type { Adventure, Scenario, StoryAction, StoryCard } from '@shared/types'
import type { StoryGame } from '@shared/story-game'
import { storySamplingFor } from '@shared/llm-params'
import { fillUser } from '@shared/tavern'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { defaultSettings } from './defaults'
import { fill, fillCards, fillPlot, findPrompts } from './placeholders'
import { playerFields, playerMode, playerUnchosen, wantsPlayerChoice, withoutCastMember, type StartPlayer } from './player'
import { scenarioRefsForAdventure } from './scripts/library'

export function action(type: StoryAction['type'], text: string, extra?: Partial<StoryAction>): StoryAction {
  return { id: nanoid(10), type, text, createdAt: Date.now(), ...extra }
}

/** Merge a chosen child scenario into its parent: child text wins, cards combine. */
export function mergeScenario(parent: Scenario, child: Scenario): Scenario {
  const pick = (c: string, p: string): string => (c.trim() ? c : p)
  const byName = new Map<string, StoryCard>()
  for (const c of [...parent.cards, ...child.cards]) byName.set(c.name.trim().toLowerCase() || c.id, c)
  return {
    ...parent,
    openingType: child.openingType,
    opening: child.opening,
    choices: child.choices,
    creatorFields: child.creatorFields.length ? child.creatorFields : parent.creatorFields,
    coverAssetId: child.coverAssetId ?? parent.coverAssetId,
    plot: {
      ...parent.plot,
      aiInstructions: pick(child.plot.aiInstructions, parent.plot.aiInstructions),
      plotEssentials: [parent.plot.plotEssentials, child.plot.plotEssentials].filter((t) => t.trim()).join('\n\n'),
      authorsNote: pick(child.plot.authorsNote, parent.plot.authorsNote),
      storySummary: pick(child.plot.storySummary, parent.plot.storySummary),
      thirdPerson: child.plot.enabled.thirdPerson ? child.plot.thirdPerson : parent.plot.thirdPerson,
      enabled: {
        storySummary: parent.plot.enabled.storySummary || child.plot.enabled.storySummary,
        thirdPerson: parent.plot.enabled.thirdPerson || child.plot.enabled.thirdPerson
      }
    },
    cards: [...byName.values()],
    game: mergeGame(parent.game, child.game)
  }
}

/** A choice's game added to its parent's: the child's settings win, its state / events / endings / commands join. */
function mergeGame(p: StoryGame | undefined, c: StoryGame | undefined): StoryGame | undefined {
  if (!p || !c) return c ?? p
  const byName = <T extends { name: string }>(xs: T[]): T[] => [...new Map(xs.map((x) => [x.name.trim().toLowerCase(), x])).values()]
  return { ...p, ...c, vars: byName([...p.vars, ...c.vars]), events: byName([...p.events, ...c.events]), endings: byName([...p.endings, ...c.endings]), commands: byName([...p.commands, ...c.commands]) }
}

export function scenarioTexts(s: Pick<Scenario, 'opening' | 'plot' | 'cards'>): string[] {
  return [s.opening, s.plot.aiInstructions, s.plot.plotEssentials, s.plot.authorsNote, ...s.cards.map((c) => c.entry)]
}

/** Does the scenario itself ask the player something first (choices, character creator, `${…}` questions)? */
export function scenarioNeedsSetup(s: Scenario): boolean {
  if (s.openingType === 'multipleChoice' && s.choices.length) return true
  if (s.openingType === 'characterCreator') return true
  return findPrompts(scenarioTexts(s)).length > 0
}

/**
 * Does starting this scenario need player input first? The scenario's own questions, or — for an
 * adventure that hasn't chosen yet — who the player plays (yourself, one of your characters, the story's hero).
 */
export function needsSetup(s: Scenario, adv?: Pick<Adventure, 'player'>): boolean {
  return scenarioNeedsSetup(s) || (!!adv && playerUnchosen(adv))
}

/** Create and persist an adventure. If nothing needs asking first, it's ready to play. */
export async function startAdventure(scenario: Scenario): Promise<Adventure> {
  const now = Date.now()
  const settings = useSettings.getState().settings
  // The start flow asks who to play when there's a choice (the user has characters) or it runs anyway.
  const ask = scenarioNeedsSetup(scenario) || (await wantsPlayerChoice())
  // A story model whose makers say how it writes best starts with that sampling.
  const sampling = storySamplingFor(settings?.defaultLlm?.model)
  const adv: Adventure = {
    id: nanoid(10),
    scenarioId: scenario.id,
    title: scenario.title || 'Untitled adventure',
    description: scenario.description,
    tags: scenario.tags,
    coverAssetId: scenario.coverAssetId,
    projectId: scenario.projectId,
    createdAt: now,
    updatedAt: now,
    lastPlayedAt: now,
    plot: structuredClone(scenario.plot),
    cards: structuredClone(scenario.cards),
    // The story game (its box, state, events, endings, commands) — the adventure's own from here.
    ...(scenario.game ? { game: structuredClone(scenario.game) } : {}),
    actions: [],
    redo: [],
    memories: [],
    // Yourself unless the start flow asks (then `as` stays unset until the player chooses).
    player: { name: settings?.userName ?? 'You', ...(ask ? {} : { as: 'persona' as const }), persona: settings?.persona?.personality?.trim() || undefined, choices: {} },
    settings: {
      ...defaultSettings(scenario.contentRating),
      ...(settings?.defaultLlm ? { llm: settings.defaultLlm } : {}),
      ...(sampling ? { temperature: sampling.temperature, topP: sampling.topP, topK: sampling.topK, samplers: sampling.samplers } : {}),
      // Story characters settings carry over from the scenario (the adventure keeps its own record of handled cards).
      ...(scenario.storyCast ? { storyCast: { ...scenario.storyCast, seen: undefined } } : {})
    },
    contentRating: scenario.contentRating,
    // Its NSFW tag carries over (then it's the adventure's own; unset keeps following the scenario).
    ...(scenario.nsfw !== undefined ? { nsfw: scenario.nsfw } : {}),
    // The scenario's enabled scripts, in run order (they can be disabled per adventure, not removed).
    scripts: scenarioRefsForAdventure(scenario),
    scriptState: {}
  }
  const ready = ask ? adv : finalizeAdventure(adv, scenario, {})
  await db.put('adventures', ready)
  return ready
}

/**
 * Apply the resolved scenario (after choices), placeholder answers and
 * character-creator values; the opening becomes the first action.
 * `player`: who the start flow says the user plays (or, from older callers, just a name).
 */
export function finalizeAdventure(adv: Adventure, resolved: Scenario, values: Record<string, string>, player?: string | StartPlayer): Adventure {
  const opening = fill(resolved.opening, values).trim()
  const choices: Record<string, string> = {}
  for (const [k, v] of Object.entries(values)) if (k.startsWith('character.') && v) choices[k] = v
  const isMenuOnly = resolved.openingType === 'multipleChoice'
  const cards = fillCards(resolved.cards, values)
  // Cast members added before setup finished stay in the story.
  const cast = adv.cards.filter((c) => c.cast && c.characterId && !cards.some((x) => x.characterId === c.characterId))
  let next: Adventure['player']
  let joined = [...cards, ...cast]
  if (typeof player === 'object') {
    // Yourself / one of your characters / the story's hero — the hero keeps the creator's name.
    const fields = playerFields(player.as === 'story' ? { ...player, name: player.name || values['character.name'] || '' } : player)
    next = { ...adv.player, ...fields, choices }
    // The character you play isn't also on the cast (cards the scenario wrote about them stay).
    if (fields.characterId) joined = withoutCastMember(joined, fields.characterId)
  } else {
    const name = player?.trim() || values['character.name'] || adv.player.name
    // A character-creator hero isn't the user, so their profile personality no longer applies.
    next = { ...adv.player, name, persona: name === adv.player.name ? adv.player.persona : undefined, choices }
  }
  // Without a choice made (nothing was asked), the user plays as themselves.
  if (!next.as) next.as = playerMode(next)
  // Stories from Tavern cards (Chub): {{user}} is whoever the player is.
  const who = next.name
  const plot = fillPlot(resolved.plot, values)
  return {
    ...adv,
    coverAssetId: adv.coverAssetId ?? resolved.coverAssetId,
    plot: { ...plot, aiInstructions: fillUser(plot.aiInstructions, who), plotEssentials: fillUser(plot.plotEssentials, who), authorsNote: fillUser(plot.authorsNote, who) },
    cards: joined.map((c) => (/\{\{user\}\}/i.test(c.entry + c.name + c.triggers) ? { ...c, name: fillUser(c.name, who), entry: fillUser(c.entry, who), triggers: fillUser(c.triggers, who) } : c)),
    actions: opening && !isMenuOnly ? [action('start', fillUser(opening, who))] : [],
    // The chosen branch's game (a choice may add to its parent's).
    ...(resolved.game ? { game: structuredClone(resolved.game) } : {}),
    player: next,
    updatedAt: Date.now(),
    lastPlayedAt: Date.now()
  }
}

/** A scenario and all of its multiple-choice descendants. */
export function scenarioTree(id: string): Scenario[] {
  const s = db.get('scenarios', id)
  return s ? [s, ...s.choices.flatMap((c) => scenarioTree(c))] : []
}

/** Delete a scenario together with its multiple-choice children (one entry in the Trash, named by the scenario). */
export async function deleteScenarioTree(id: string, group = `scenarios:${id}`): Promise<void> {
  const s = db.get('scenarios', id)
  if (!s) return
  for (const c of s.choices) await deleteScenarioTree(c, group)
  await db.remove('scenarios', id, { group })
}

/** Deep-copy a scenario tree with fresh ids. */
export async function duplicateScenarioTree(id: string, parentId?: string, suffix = ' (copy)'): Promise<Scenario | undefined> {
  const s = db.get('scenarios', id)
  if (!s) return undefined
  const newId = nanoid(10)
  const kids: string[] = []
  for (const c of s.choices) {
    const k = await duplicateScenarioTree(c, newId, '')
    if (k) kids.push(k.id)
  }
  const now = Date.now()
  const copy: Scenario = {
    ...structuredClone(s),
    id: newId,
    parentId,
    title: s.title + suffix,
    choices: kids,
    cards: s.cards.map((c) => ({ ...c, id: nanoid(10) })),
    createdAt: now,
    updatedAt: now
  }
  await db.put('scenarios', copy)
  return copy
}
