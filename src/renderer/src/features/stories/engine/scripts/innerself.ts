// Stitch-side helpers for LewdLeah's Inner Self (bundled unmodified). Inner
// Self keeps its settings in a "Configure Inner Self" story card and each
// character's mind in a brain card (keys `{"agent":"Name"}`, thoughts in the
// notes as `key: label → thought`). It only simulates characters whose first
// names are listed at the bottom of the config card's notes; on AI Dungeon a
// scenario creator pre-fills that list. Stitch does the same from the story's
// character cards when the script first runs, and the Scripts panel edits it.
import { nanoid } from 'nanoid'
import type { Adventure, StoryCard } from '@shared/types'
import type { AidCard } from './types'

export const INNER_SELF_ID = 'builtin:inner-self'

/** Inner Self's own key for its config card (its code decodes the same string). */
const CONFIG_KEYS = 'play.aidungeon.com/profile/LewdLeah'
const CONFIG_TITLE = 'Configure \nInner Self'
const AGENTS_PROMPT = 'Write the first name of every intelligent story character on separate lines below, listed from highest to lowest trigger priority:'
const PLAYER_LINE = /(>\s*First name of player character\s*:\s*)"([^"\n]*)"/i

const simplify = (s: string): string => s.toLowerCase().replace(/[^a-z]+/g, '')
const cleanName = (s: string): string => s.replace(/[,​-‍]+/g, '').trim().replace(/\s+/g, ' ')

/** Card title without Inner Self's "🎭" indicator and zero-width marks. */
export function plainTitle(title: string): string {
  const t = title.includes('​') ? title.slice(title.indexOf('​') + 1) : title
  return t.replace(/[​-‍]/g, '').replace(/\s+/g, ' ').trim()
}

export function isInnerSelfConfig(card: Pick<StoryCard, 'name'>): boolean {
  return simplify(card.name) === 'configureinnerself'
}

/** The agent a brain card belongs to, from its `{"agent":"Name"}` keys. */
export function brainAgent(keys: string): string | undefined {
  if (!keys.includes('"agent"')) return undefined
  try {
    const m = JSON.parse(keys) as { agent?: unknown }
    return typeof m.agent === 'string' && m.agent.trim() ? cleanName(m.agent) : undefined
  } catch {
    return undefined
  }
}

export interface Thought {
  key: string
  label?: number
  text: string
}

/** A brain card's notes as Inner Self reads them (JSON or `key: value` lines). */
export function brainThoughts(notes: string): Thought[] {
  const raw: [string, string][] = []
  const t = notes.trim()
  if (/^[\s{,]*"/.test(t) || /"[\s},]*$/.test(t)) {
    const first = t.indexOf('"')
    const last = t.lastIndexOf('"')
    try {
      const obj = JSON.parse(first >= 0 && last > first ? `{${t.slice(first, last + 1)}}` : '{}') as Record<string, unknown>
      for (const [k, v] of Object.entries(obj)) if (typeof v === 'string') raw.push([k, v])
    } catch {
      /* fall back to lines */
    }
  }
  if (!raw.length) {
    for (const line of t.split('\n')) {
      const i = line.indexOf(':')
      if (i < 0) continue
      const strip = (s: string): string => s.replace(/(?:^[\s{},"_\\]*|[\s{},"_\\]*$)/g, '')
      const [k, v] = [strip(line.slice(0, i)), strip(line.slice(i + 1))]
      if (k && v) raw.push([k, v])
    }
  }
  return raw.map(([key, v]) => {
    const at = v.indexOf('→')
    const label = at >= 0 ? parseInt(v.slice(0, at), 10) : NaN
    return { key, label: Number.isInteger(label) ? label : undefined, text: (at >= 0 ? v.slice(at + 1) : v).trim() }
  })
}

/** Names listed in the config card's notes. */
export function configAgents(card: Pick<StoryCard, 'notes'>): string[] {
  const m = /trigger\s*priority\s*:([\s\S]*)$/i.exec(card.notes)
  if (!m) return []
  const tail = m[1].split(/\s*>[\s>]*/)[0]
  return [...new Set(tail.split(/[,\n]/).map(cleanName).filter(Boolean))]
}

/** The config card with its character list replaced (the notes keep Inner Self's wording). */
export function withAgents<C extends Pick<StoryCard, 'notes'>>(card: C, names: string[]): C {
  const list = [...new Set(names.map(cleanName).filter(Boolean))].join('\n')
  const at = /trigger\s*priority\s*:/i.exec(card.notes)
  const notes = at ? `${card.notes.slice(0, at.index + at[0].length)}\n\n${list}\n` : `${card.notes.trimEnd()}${card.notes.trim() ? '\n\n' : ''}> ${AGENTS_PROMPT}\n\n${list}\n`
  return { ...card, notes }
}

/** Player name in the config card, or '' while it still reads "Example" (unset). */
export function configPlayer(card: Pick<StoryCard, 'entry'>): string {
  const v = PLAYER_LINE.exec(card.entry)?.[2]?.trim() ?? ''
  return v === 'Example' ? '' : v
}

export function withPlayer<C extends Pick<StoryCard, 'entry'>>(card: C, name: string): C {
  if (!PLAYER_LINE.test(card.entry)) return { ...card, entry: `${card.entry.trimEnd()}\n> First name of player character: "${name}"` }
  return { ...card, entry: card.entry.replace(PLAYER_LINE, (_, head: string) => `${head}"${name.replace(/"/g, '')}"`) }
}

export const firstName = (name: string): string => {
  const words = cleanName(name).split(' ')
  const skip = /^(the|a|an|lady|lord|sir|dame|mr|mrs|ms|miss|dr|doctor|captain|capt|king|queen|prince|princess|master|mistress|father|mother|brother|sister|old|young|little|big)\.?$/i
  return words.find((w) => !skip.test(w)) ?? words[0] ?? ''
}

/** First names of the story's characters (character cards, not the player), as a scenario creator would list them. */
export function storyCharacterNames(adv: Pick<Adventure, 'cards' | 'player'>, limit = 12): string[] {
  const me = firstName(adv.player.name ?? '').toLowerCase()
  const out: string[] = []
  for (const c of adv.cards) {
    if (c.type !== 'character' || c.fromScript || brainAgent(c.triggers)) continue
    const n = firstName(c.name)
    if (!n || n.toLowerCase() === me || out.some((x) => x.toLowerCase() === n.toLowerCase())) continue
    out.push(n)
    if (out.length >= limit) break
  }
  return out
}

/** A config card Inner Self adopts (it rewrites the rest of the settings with its defaults). */
export function seededConfigCard(adv: Pick<Adventure, 'cards' | 'player' | 'plot'>, names = storyCharacterNames(adv)): StoryCard {
  const now = Date.now()
  const pov = adv.plot.enabled?.thirdPerson && adv.plot.thirdPerson ? '3rd' : '2nd'
  const player = firstName(adv.player.name ?? '') || 'Example'
  return withAgents(
    {
      id: nanoid(10),
      type: 'class',
      name: CONFIG_TITLE,
      triggers: CONFIG_KEYS,
      entry: `> Inner Self grants story characters the ability to learn, plan, and adapt over time. Edit the entry and notes below to control how Inner Self behaves.\n> First name of player character: "${player}"\n> Adventure in 1st, 2nd, or 3rd person: ${pov}`,
      notes: `> ${AGENTS_PROMPT}`,
      fromScript: true,
      createdAt: now,
      updatedAt: now
    },
    names
  )
}

export interface Mind {
  name: string
  /** Listed in the config card (brain cards count too, as in Inner Self). */
  listed: boolean
  brain?: StoryCard
  thoughts: Thought[]
}

/** Every character Inner Self simulates in this adventure, with their brains. */
export function minds(cards: StoryCard[]): Mind[] {
  const config = cards.find(isInnerSelfConfig)
  const listed = config ? configAgents(config) : []
  const out: Mind[] = listed.map((name) => ({ name, listed: true, thoughts: [] }))
  for (const c of cards) {
    const agent = brainAgent(c.triggers)
    if (!agent) continue
    let m = out.find((x) => x.name === agent)
    if (!m) out.push((m = { name: agent, listed: false, thoughts: [] }))
    if (!m.brain) {
      m.brain = c
      m.thoughts = brainThoughts(c.notes)
    }
  }
  return out
}

/** Console line for a brain card a hook changed ("Iris’ mind: + trust_mara …"), or null when it isn't a brain. */
export function describeBrainChange(before: AidCard | undefined, after: AidCard): string | null {
  const agent = brainAgent(after.keys)
  if (!agent) return null
  const was = new Map(brainThoughts(before?.description ?? '').map((t) => [t.key, t]))
  const now = brainThoughts(after.description)
  const parts: string[] = []
  for (const t of now) {
    const old = was.get(t.key)
    if (!old) parts.push(`+ ${t.key}: “${t.text}”`)
    else if (old.text !== t.text) parts.push(`~ ${t.key}: “${t.text}”`)
    // Inner Self relabels a thought the model wrote again, which brings it back to mind.
    else if (old.label !== t.label) parts.push(`↻ ${t.key} (thought again)`)
  }
  const keys = new Set(now.map((t) => t.key))
  for (const k of was.keys()) if (!keys.has(k)) parts.push(`− ${k}`)
  if (!parts.length) return before ? null : `${agent}’s brain card was created.`
  return `${agent}’s mind (${now.length} thought${now.length === 1 ? '' : 's'}): ${parts.join('  ')}`
}
