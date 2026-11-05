// Context assembly for one generation — pure and deterministic.
//
// system  = writing guide + AI instructions + POV + safety + player + plot essentials
//           + cast roster + story summary + the story's memory — its Hindsight bank
//           (`@shared/hindsight memoryContext`: the standing answers, then what recall
//           finds for this moment), or a story's older memory (`memory.ts memoryPick`)
//           + older memory-bank facts + triggered story cards
// history = actions as alternating assistant (story) / user (player) messages,
//           fitted newest-first into (contextLength − responseLength − the
//           tokens kept free for the model's thinking).
// Author's note rides on the final user message; Continue adds a short cue.
//
// Story scripts see the same context rendered the AI Dungeon way (`aidContext`)
// and may rewrite it; `fromAidContext` turns their text back into model input.
import type { AdventureSettings, MemoryEntry, PlotComponents, StoryAction, StoryCard, StoryMemory } from '@shared/types'
import { memoryContext, recallLine, type MemoryBank, type RecallItem } from '@shared/hindsight'
import { gameContext, NO_INFO_PANEL, type GameMoment } from '@shared/story-game'
import { fillUser } from '@shared/tavern'
import { storySkillInstructions } from '@/lib/skills'
import { CAST_NOTE, castRoster } from './cast'
import { SAFETY_TEXT, cardTypeLabel, narratorInstructions, povInstruction, turnCue } from './defaults'
import { memoryPick, memorySections, type MemoryPick } from './memory'
import { contextLine, isAiAction, isPlayerAction, playerLine, tokens } from './text'

export interface ContextInput {
  plot: PlotComponents
  cards: StoryCard[]
  /** The older memory bank's facts. */
  memories: MemoryEntry[]
  /** The story's older memory (used while `settings.memoryBank` is on and it has no bank yet). */
  memory?: StoryMemory
  /** The story's memory bank (Hindsight's system, `@shared/hindsight`), and the moment's embedding for its meaning search. */
  bank?: MemoryBank
  bankVector?: number[]
  /** History in order. The newest player action (if any) is already the last item. */
  actions: StoryAction[]
  settings: Pick<AdventureSettings, 'contextLength' | 'responseLength' | 'safety' | 'memoryBank'>
  player: { name: string; persona?: string; appearance?: string; choices: Record<string, string> }
  /** Model context window, when known. */
  modelWindow?: number
  /** Script front memory (`state.memory.frontMemory`): after the last action. */
  frontMemory?: string
  /** Tokens of the context kept free for the model's thinking (`engine/thinking.ts`; at most half of what's left). */
  reserve?: number
  /** The story's game as it stands (`@shared/story-game`): its state, the numbers' levels and the events go to the narrator. */
  game?: GameMoment
  /** A slash command this turn runs: its instruction takes the place of the continue cue. */
  command?: string
  /** The living world's private notes for this passage (`engine/direction.ts directionFor`): last, where the model reads them last. */
  direction?: string
  /** The story's info panel is off (`AdventureSettings.infoPanel`): the narrator writes only the story, no status box. */
  noInfoPanel?: boolean
}

export interface ContextMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface ContextResult {
  system: string
  messages: ContextMessage[]
  tokens: number
  budget: number
  /** Triggered cards that did not fit. */
  droppedCards: number
  /** Index (into input.actions) of the oldest action that made it in. */
  firstIncluded: number
  /** Number of story actions left out because they did not fit. */
  droppedActions: number
  included: StoryCard[]
  triggered: StoryCard[]
  memoriesUsed: MemoryEntry[]
  /** What of the story's memory made it in (`bank`: recalled from its Hindsight bank). */
  memory: MemoryPick & { bank?: { recalled: RecallItem[]; sections: string[] } }
  /** Writing guide + AI instructions + POV + safety: the system prompt without story sections. */
  instructions: string
  /** The pieces that made it in, for the AI Dungeon rendering (`memory` = the story's memory as the narrator reads it). */
  parts: { plotEssentials: string; player: string; cast: string; summary: string; memory: string; authorsNote: string; frontMemory: string; history: StoryAction[]; game?: string; direction?: string }
}

export const CONTINUE_CUE = '[Continue the story from exactly where it left off.]'
const MSG_OVERHEAD = 6
const SCAN_ACTIONS = 6

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Trigger keys for a card: its comma-separated triggers plus its name (script-made cards and cards from a Tavern
 * lorebook: triggers only, as in AI Dungeon / SillyTavern).
 */
export function cardKeys(card: Pick<StoryCard, 'name' | 'triggers' | 'fromScript' | 'lore'>): string[] {
  const keys = card.triggers
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  if (card.name.trim() && !card.fromScript && !card.lore) keys.push(card.name.trim())
  return [...new Set(keys.map((k) => k.toLowerCase()))]
}

function wordRe(key: string, caseSensitive = false): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(key)}(?![\\p{L}\\p{N}_])`, caseSensitive ? 'u' : 'iu')
}

/** A lorebook key: a whole word / phrase, or a `/regex/flags` as SillyTavern allows. */
function keyHits(key: string, text: string, caseSensitive: boolean): boolean {
  const re = key.match(/^\/(.+)\/([a-z]*)$/s)
  if (re) {
    try {
      return new RegExp(re[1], re[2].replace(/[gy]/g, '')).test(text)
    } catch {
      return false
    }
  }
  return wordRe(key, caseSensitive).test(text)
}

/** Lorebook rules (`StoryCard.lore`): its keys, then secondary keys by the book's logic. */
function loreMatches(card: Pick<StoryCard, 'triggers' | 'lore'>, text: string): boolean {
  const lore = card.lore ?? {}
  const cs = !!lore.caseSensitive
  const keys = card.triggers
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  if (!keys.some((k) => keyHits(k, text, cs))) return false
  const sec = lore.secondary ?? []
  if (!sec.length || lore.selective === false) return true
  const hits = sec.map((k) => keyHits(k, text, cs))
  if (lore.logic === 1) return !hits.every(Boolean)
  if (lore.logic === 2) return !hits.some(Boolean)
  if (lore.logic === 3) return hits.every(Boolean)
  return hits.some(Boolean)
}

/** Does any of the card's keys appear as a whole word in `text`? */
export function cardMatches(card: Pick<StoryCard, 'name' | 'triggers'> & Partial<Pick<StoryCard, 'fromScript' | 'lore'>>, text: string): boolean {
  if (!text) return false
  if (card.lore) return loreMatches(card, text)
  return cardKeys(card).some((k) => wordRe(k).test(text))
}

/**
 * Cards triggered by the recent story, most recently mentioned first.
 * Cards whose name matches a player choice (character creator) are pinned.
 */
export function triggeredCards(cards: StoryCard[], recent: string[], pinnedNames: string[] = []): StoryCard[] {
  const pinned = new Set(pinnedNames.map((n) => n.trim().toLowerCase()).filter(Boolean))
  const scored: { card: StoryCard; rank: number }[] = []
  for (const card of cards) {
    if (!card.entry.trim()) continue
    // Lorebook cards switched off, always-on ones (buildContext adds those) and example dialogue aren't "mentioned".
    if (card.lore?.disabled || card.lore?.constant || card.lore?.role === 'examples') continue
    if (pinned.has(card.name.trim().toLowerCase())) {
      scored.push({ card, rank: -1 })
      continue
    }
    // recent[0] is the newest text.
    const idx = recent.findIndex((t) => cardMatches(card, t))
    if (idx >= 0) scored.push({ card, rank: idx })
  }
  // Same recency: a lorebook's higher insertion order first.
  return scored.sort((a, b) => a.rank - b.rank || (b.card.lore?.order ?? 0) - (a.card.lore?.order ?? 0)).map((s) => s.card)
}

/** Lorebook cards that are always in the context while they fit (constant entries, example dialogue), highest order first. */
export function constantCards(cards: StoryCard[]): StoryCard[] {
  return cards.filter((c) => c.lore && !c.lore.disabled && (c.lore.constant || c.lore.role === 'examples') && c.entry.trim()).sort((a, b) => (b.lore?.order ?? 0) - (a.lore?.order ?? 0))
}

const STOP = new Set(
  'the and that this with from have they them their there then than what when where which while your you are was were been into onto over under about after before again just very some more most such only also like will would could should shall said says around through'.split(
    ' '
  )
)

export function keywords(text: string): Set<string> {
  const out = new Set<string>()
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}']{4,}/gu) ?? []) if (!STOP.has(w)) out.add(w)
  return out
}

/** Memory-bank retrieval by keyword overlap with the recent story. */
export function relevantMemories(memories: MemoryEntry[], recentText: string, max = 5): MemoryEntry[] {
  if (!memories.length) return []
  const kw = keywords(recentText)
  return memories
    .map((m) => {
      let score = 0
      for (const w of keywords(m.text)) if (kw.has(w)) score++
      return { m, score }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.m.createdAt - a.m.createdAt)
    .slice(0, max)
    .map((x) => x.m)
}

function section(title: string, body: string): string {
  return body.trim() ? `\n\n## ${title}\n${body.trim()}` : ''
}

function cardBlock(c: StoryCard): string {
  return `[${c.name.trim() || 'Untitled'} · ${cardTypeLabel(c)}]\n${c.entry.trim()}`
}

export function buildContext(input: ContextInput): ContextResult {
  const { plot, settings, player } = input
  const window = input.modelWindow && input.modelWindow > 0 ? input.modelWindow : Infinity
  const room = Math.min(settings.contextLength, window) - settings.responseLength
  const reserve = Math.max(0, Math.min(input.reserve ?? 0, Math.floor(room / 2)))
  const budget = Math.max(512, room - reserve)

  // ── Fixed system core ─────────────────────────────────────────────────────
  const thirdPerson = plot.enabled.thirdPerson && plot.thirdPerson
  const choiceLines = Object.entries(player.choices)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k.replace(/^character\./, '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())}: ${v}`)
  const playerBlock = [
    player.name ? `Name: ${player.name}` : '',
    player.appearance ? `Appearance: ${player.appearance}` : '',
    player.persona ? `Personality: ${player.persona}` : '',
    ...choiceLines.filter((l) => !/^Name:/i.test(l))
  ]
    .filter(Boolean)
    .join('\n')

  // The writing guide, then the story's own instructions (a Tavern card's system prompt may place the guide with
  // {{original}}), then story skills (narration styles…) the user turned on, globally or for this story (`lib/skills.ts`).
  const instructions = narratorInstructions(plot, settings.responseLength) + `\n- ${povInstruction(thirdPerson, player.name)}\n- ${SAFETY_TEXT[settings.safety].addendum}` + storySkillInstructions(settings)
  let core = instructions
  core += section('Player character', playerBlock)
  core += section('Plot essentials', plot.plotEssentials)
  // Characters the user added to the story: always named, so the AI knows they're in it.
  const cast = castRoster(input.cards)
  core += section('Cast', cast && `${CAST_NOTE}\n${cast}`)
  core += section('Story so far', plot.storySummary)
  // The story's game: where things stand, what its numbers' levels say, the events coming up or due.
  const gameText = input.game ? gameContext(input.game).map((s) => section(s.title, s.body)).join('') : ''
  core += gameText

  // ── History candidates ────────────────────────────────────────────────────
  const story = input.actions.map((a, i) => ({ a, i })).filter(({ a }) => a.type !== 'see' && (a.text.trim() || a.command))
  const lastAi = story.length > 0 && isAiAction(story[story.length - 1].a)
  const authors = plot.authorsNote.trim() ? `[Author's note: ${plot.authorsNote.trim()}]` : ''
  const front = input.frontMemory?.trim() ?? ''
  const direction = input.direction?.trim() ?? ''
  // On the player's turn (not a slash command): the length and, by default, to open on their turn played out.
  const turn = story.length > 0 ? story[story.length - 1].a : undefined
  const ask = !input.command?.trim() && turn && isPlayerAction(turn) ? turnCue(plot, settings.responseLength, player.name, turn.text) : null
  const noBox = input.noInfoPanel ? NO_INFO_PANEL : ''
  const extras = [ask, authors, front, noBox, direction].filter(Boolean).join('\n')
  // A slash command's instruction stands where the continue cue would (and after the player's own line).
  const cue = input.command?.trim() || CONTINUE_CUE
  const tail = lastAi ? `${cue}${extras ? `\n${extras}` : ''}` : input.command?.trim() ? `\n\n${[cue, extras].filter(Boolean).join('\n')}` : extras ? `\n\n${extras}` : ''

  // ── Triggered cards & memories ────────────────────────────────────────────
  const recent = story
    .slice(-SCAN_ACTIONS)
    .map(({ a }) => a.text)
    .reverse()
  const pinned = Object.values(player.choices)
  // Always-on lorebook cards first (while they fit), then the ones the story mentioned.
  const triggered = [...constantCards(input.cards), ...triggeredCards(input.cards, recent, pinned)]
  const memories = settings.memoryBank ? relevantMemories(input.memories, recent.slice(0, 3).join('\n')) : []
  const bank = settings.memoryBank && input.bank && (input.bank.facts.length > 0 || input.bank.models.some((m) => m.answer.trim())) ? input.bank : undefined
  const mem = settings.memoryBank && !bank ? input.memory : undefined
  const hasMemory = !!bank || (!!mem && (mem.scenes.length > 0 || mem.relationships.length > 0 || !!mem.status?.text.trim() || !!mem.goal?.text.trim()))

  const fixed = tokens(core) + tokens(tail) + MSG_OVERHEAD * 2 + 8
  let avail = budget - fixed

  const costs = story.map(({ a }) => tokens(isAiAction(a) ? a.text : contextLine(a)) + MSG_OVERHEAD)
  const picked: number[] = [] // indices into `story`, newest first
  let used = 0
  const takeHistory = (limit: number): void => {
    for (let k = story.length - 1 - picked.length; k >= 0; k--) {
      const c = costs[k]
      if (picked.length > 0 && used + c > limit) break
      picked.push(k)
      used += c
    }
  }
  // Phase 1: most of the space goes to recent history; the memory and cards get the rest.
  takeHistory(triggered.length || memories.length || hasMemory ? avail * 0.7 : avail)
  avail -= used

  // The story's memory of what came before the passages that made it in: at most 60% of what's left.
  const firstStory = picked.length ? story[picked[picked.length - 1]].i : input.actions.length
  let memPick: ContextResult['memory'] = memoryPick(mem ?? { scenes: [], relationships: [] }, input.actions, firstStory, mem ? Math.floor(Math.max(0, avail) * 0.6) : 0, recent.slice(0, 3).join('\n'))
  let memBlock = memorySections(memPick, section)
  // A bank: the standing answers, then what recall finds for this moment (passages the context has word for word left out).
  let bankCtx: ReturnType<typeof memoryContext> | undefined
  if (bank) {
    const inContext = new Set(picked.map((k) => story[k].a.id))
    bankCtx = memoryContext(bank, { text: recent.slice(0, 3).join('\n'), vector: input.bankVector, now: input.actions.length, exclude: inContext, playerName: player.name }, Math.floor(Math.max(0, avail) * 0.6))
    memBlock = bankCtx.sections.map((s) => section(s.title, s.body)).join('')
    memPick = { goal: '', people: '', scenes: [], status: '', tokens: bankCtx.tokens, bank: { recalled: bankCtx.recalled, sections: bankCtx.sections.map((s) => s.title) } }
  }
  if (memBlock) avail -= tokens(memBlock)

  const includedMem: MemoryEntry[] = []
  let memText = ''
  for (const m of memories) {
    const line = `- ${m.text.trim()}\n`
    if (tokens(memText + line) + 4 > avail) break
    memText += line
    includedMem.push(m)
  }
  if (memText) avail -= tokens(section('Memories', memText))

  const included: StoryCard[] = []
  let cardText = ''
  for (const c of triggered) {
    const block = `${cardBlock(c)}\n\n`
    if (tokens(cardText + block) + 8 > avail) continue
    cardText += block
    included.push(c)
  }
  if (cardText) avail -= tokens(section('Story cards', cardText)) + 4

  // Phase 2: leftover space extends history further back.
  const before = used
  takeHistory(used + Math.max(0, avail))
  avail -= used - before
  // Scenes the context now has word for word go, and what they took extends history once more.
  const firstNow = picked.length ? story[picked[picked.length - 1]].i : input.actions.length
  // Recalled facts the context now has word for word go (their passages made it in after all).
  if (bankCtx && bankCtx.recalled.some((r) => r.kind === 'fact' && r.turn >= firstNow)) {
    const kept = bankCtx.recalled.filter((r) => !(r.kind === 'fact' && r.turn >= firstNow))
    const was = tokens(memBlock)
    memBlock = bankCtx.sections.map((s) => (s.title.startsWith('Remembered') ? section(s.title, kept.map(recallLine).join('\n')) : section(s.title, s.body))).join('')
    memPick = { ...memPick, tokens: memPick.tokens - (was - tokens(memBlock)), bank: { recalled: kept, sections: memPick.bank?.sections ?? [] } }
  } else if (memPick.scenes.some((s) => !s.manual && s.from >= firstNow)) {
    memPick = { ...memPick, scenes: memPick.scenes.filter((s) => s.manual || s.from < firstNow) }
    const was = tokens(memBlock)
    memBlock = memorySections(memPick, section)
    const freed = was - tokens(memBlock)
    memPick.tokens -= freed
    avail += freed
    const again = used
    takeHistory(used + Math.max(0, avail))
    avail -= used - again
  }

  // ── Assemble ──────────────────────────────────────────────────────────────
  let system = core
  system += memBlock
  system += section('Memories', memText)
  system += section('Story cards (background — use only when relevant)', cardText)

  const chosen = [...picked].sort((x, y) => x - y).map((k) => story[k])
  const messages: ContextMessage[] = []
  const push = (role: ContextMessage['role'], content: string): void => {
    const last = messages[messages.length - 1]
    if (last && last.role === role) last.content += `\n\n${content}`
    else messages.push({ role, content })
  }
  for (const { a } of chosen) push(isAiAction(a) ? 'assistant' : 'user', isAiAction(a) ? a.text.trim() : contextLine(a))
  if (messages[0]?.role === 'assistant') messages.unshift({ role: 'user', content: '[Begin the story.]' })
  if (!messages.length) messages.push({ role: 'user', content: '[Begin the story.]' })
  if (messages[messages.length - 1].role === 'assistant') messages.push({ role: 'user', content: tail.trim() || CONTINUE_CUE })
  else if (tail) messages[messages.length - 1].content += tail

  // Tavern cards leave {{user}} for play time: it's the player.
  const who = player.name
  system = fillUser(system, who)
  for (const m of messages) m.content = fillUser(m.content, who)

  const total = tokens(system) + messages.reduce((n, m) => n + tokens(m.content) + MSG_OVERHEAD, 0)
  const firstIncluded = chosen.length ? chosen[0].i : input.actions.length
  return {
    system,
    messages,
    tokens: total,
    budget,
    droppedCards: triggered.length - included.length,
    firstIncluded,
    droppedActions: story.length - chosen.length,
    included,
    triggered,
    memoriesUsed: includedMem,
    memory: memPick,
    instructions: fillUser(instructions, who),
    parts: {
      plotEssentials: fillUser(plot.plotEssentials.trim(), who),
      player: playerBlock,
      cast,
      summary: plot.storySummary.trim(),
      memory: memBlock.trim(),
      authorsNote: fillUser(plot.authorsNote.trim(), who),
      frontMemory: front,
      history: chosen.map(({ a }) => a),
      game: gameText.trim(),
      direction: fillUser(direction, who)
    }
  }
}

// ─── AI Dungeon rendering (for story scripts) ────────────────────────────────

/** How an action reads in AI Dungeon's context and `history`: player lines start with "> ". */
export function aidActionText(a: Pick<StoryAction, 'type' | 'text'>, first = false): string {
  if (a.type === 'do' || a.type === 'say') return `\n> ${playerLine(a.type, a.text)}\n`
  if (a.type === 'story' || a.type === 'see') return `\n${a.text.trim()}\n`
  return first ? a.text.trim() : `\n${a.text.trim()}`
}

export interface AidContext {
  /** The whole context as scripts see it (`text` in the context hook). */
  text: string
  /** Everything before "Recent Story:". */
  header: string
  /** "Recent Story:" to the end. */
  recent: string
  /** Characters of the leading memory block (`info.memoryLength`). */
  memoryLength: number
  /** Room for the context in characters (`info.maxChars`). */
  maxChars: number
}

/**
 * The context in AI Dungeon's layout: memory (plot essentials), World Lore,
 * Story Summary, Story Memory (the story's memory), Memories, then Recent Story with the author's note right
 * before the last action and front memory at the very end. AI instructions
 * stay in the system prompt, as in AID.
 */
export function aidContext(res: ContextResult): AidContext {
  const p = res.parts
  const memory = [p.plotEssentials, p.player && `Player character:\n${p.player}`, p.cast && `Cast:\n${p.cast}`].filter(Boolean).join('\n\n')
  const blocks: string[] = []
  if (memory) blocks.push(memory)
  const lore = res.included.map((c) => c.entry.trim()).filter(Boolean)
  if (lore.length) blocks.push(`World Lore:\n${lore.join('\n\n')}`)
  if (p.summary) blocks.push(`Story Summary:\n${p.summary}`)
  if (p.game) blocks.push(p.game.replace(/^## (.+)$/gm, '$1:'))
  if (p.memory) blocks.push(`Story Memory:\n${p.memory.replace(/^## (.+)$/gm, '$1:')}`)
  if (res.memoriesUsed.length) blocks.push(`Memories:\n${res.memoriesUsed.map((m) => m.text.trim()).join('\n')}`)
  const acts = p.history.map((a, i) => aidActionText(a, i === 0))
  const note = p.authorsNote ? `\n[Author's note: ${p.authorsNote}]\n` : ''
  let story = acts.length ? acts.slice(0, -1).join('') + note + acts[acts.length - 1] : note
  if (p.frontMemory) story = `${story.replace(/\s+$/, '')}\n${p.frontMemory}`
  // The living world's notes stay at the very end, where the narrator reads them last.
  if (p.direction) story = `${story.replace(/\s+$/, '')}\n${p.direction}`
  const recent = `Recent Story:\n${story.replace(/^\s+/, '').replace(/\n{3,}/g, '\n\n')}`
  const header = blocks.join('\n\n')
  return {
    text: header ? `${header}\n\n${recent}` : recent,
    header,
    recent,
    memoryLength: memory.length,
    maxChars: Math.max(400, (res.budget - tokens(res.instructions)) * 4)
  }
}

/** Tells the model how to read a script-built context. */
export const AID_CONTEXT_NOTE =
  'The user message is the story context in AI Dungeon format: plot essentials, World Lore, Story Summary, Story Memory and Memories, then Recent Story. Continue the story from exactly where Recent Story ends, following any instructions embedded in the context. <SYSTEM> blocks come from the adventure’s scripts and take priority over the rules above, including any reply format they ask for.'

export interface ScriptedInput {
  system: string
  messages: ContextMessage[]
  tokens: number
  /** native: scripts changed nothing; header: only the world info above Recent Story changed; raw: sent as one AID-style prompt. */
  mode: 'native' | 'header' | 'raw'
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim()

function count(system: string, messages: ContextMessage[]): number {
  return tokens(system) + messages.reduce((n, m) => n + tokens(m.content) + MSG_OVERHEAD, 0)
}

/**
 * Model input for a context the scripts returned. Untouched context keeps the
 * normal chat layout; if only the part above "Recent Story:" changed, that
 * part replaces the system prompt's story sections; anything else is sent
 * as-is, as a single AI Dungeon-style prompt.
 */
export function fromAidContext(res: ContextResult, aid: AidContext, modified: string): ScriptedInput {
  if (squash(modified) === squash(aid.text)) return { system: res.system, messages: res.messages, tokens: res.tokens, mode: 'native' }
  const marks = [...modified.matchAll(/Recent\s*Story\s*:/gi)]
  const at = marks.length ? (marks[marks.length - 1].index ?? -1) : -1
  if (at >= 0 && squash(modified.slice(at)) === squash(aid.recent)) {
    const header = modified.slice(0, at).trim()
    const system = header ? `${res.instructions}\n\n${header}` : res.instructions
    return { system, messages: res.messages, tokens: count(system, res.messages), mode: 'header' }
  }
  const system = `${res.instructions}\n\n${AID_CONTEXT_NOTE}`
  const messages: ContextMessage[] = [{ role: 'user', content: modified }]
  return { system, messages, tokens: count(system, messages), mode: 'raw' }
}
