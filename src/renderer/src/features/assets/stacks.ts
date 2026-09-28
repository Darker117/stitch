// Assets grid tiles: renders made with a character (sheet panels, portraits, scenes, Character Studio
// renders) collapse into one stack per character so a sheet run doesn't flood the library.
// `extended` grouping (the Studio's assets panel) also stacks a story's media per adventure / scenario,
// voice lines per character, a timeline's exports and repeated renders of one prompt.
import type { Asset, Character, CharacterFlow, ID } from '@shared/types'

export type StackKind = 'character' | 'flow' | 'story' | 'batch' | 'timeline'

export interface StackStory {
  type: 'adventure' | 'scenario'
  id: ID
  coverAssetId?: ID
}

export interface Stack {
  key: string
  /** What holds it together (unset on stacks built before this existed = character / flow). */
  kind?: StackKind
  /** The character the renders belong to. */
  character?: Character
  /** A Character Studio workflow whose renders haven't become a character yet. */
  flow?: CharacterFlow
  /** The adventure or scenario the media was made for (extended grouping). */
  story?: StackStory
  name: string
  /** Newest first. */
  items: Asset[]
}

export type Tile = { key: string; asset: Asset; stack?: undefined } | { key: string; stack: Stack; asset?: undefined }

export const tileIds = (t: Tile): ID[] => (t.stack ? t.stack.items.map((a) => a.id) : [t.asset.id])

/** Stills and clips make a stack's face; audio only counts. */
export const visual = (a: Asset): boolean => a.kind !== 'audio'

export function aspectOf(a: Asset): string {
  if (a.kind === 'audio') return '16 / 8'
  return a.width && a.height ? `${a.width} / ${a.height}` : '1 / 1'
}

/** Extra grouping on top of the default per-character / per-workflow stacks. */
export interface StackOptions {
  /** Stack story media per adventure / scenario, voice lines per character and renders of the same prompt. */
  extended?: boolean
  /** Story titles and covers, by `adventure:<id>` / `scenario:<id>`. */
  stories?: Map<string, { title: string; coverAssetId?: ID }>
  /** Timeline names, for their exports' stacks. */
  timelines?: Map<ID, string>
}

/** Character Studio workflow → the character its Character node made. */
function flowCharacters(flows: CharacterFlow[], chars: Map<ID, Character>): Map<ID, ID> {
  const out = new Map<ID, ID>()
  for (const f of flows) {
    for (const n of f.nodes) {
      const id = n.kind === 'character' ? n.data.characterId : undefined
      if (typeof id === 'string' && chars.has(id)) {
        out.set(f.id, id)
        break
      }
    }
  }
  return out
}

/** Which stack a generation goes in: its character's, else its Character Studio workflow's. Free-form work stays loose. */
function stackKey(a: Asset, chars: Map<ID, Character>, flowChar: Map<ID, ID>): string | null {
  if (a.origin?.type === 'character' && chars.has(a.origin.id)) return `c:${a.origin.id}`
  if (a.source === 'generated') {
    const cid = a.characterIds?.find((id) => chars.has(id))
    if (cid) return `c:${cid}`
  }
  if (a.origin?.type === 'flow') {
    const cid = flowChar.get(a.origin.id)
    return cid ? `c:${cid}` : `f:${a.origin.id}`
  }
  return null
}

/**
 * Extended grouping: a character's own renders and workflows first, then the story the media was made
 * for (its stills, clips and narration stay together even when the cast is in them), a timeline's exports,
 * then other renders and voice lines with a character, then repeated renders of one prompt.
 */
function extendedKey(a: Asset, chars: Map<ID, Character>, flowChar: Map<ID, ID>): string | null {
  const o = a.origin
  if (o?.type === 'character' && chars.has(o.id)) return `c:${o.id}`
  if (o?.type === 'flow') {
    const cid = flowChar.get(o.id)
    return cid ? `c:${cid}` : `f:${o.id}`
  }
  if (o && (o.type === 'adventure' || o.type === 'scenario')) return `s:${o.type}:${o.id}`
  if (o?.type === 'timeline' && a.source === 'edited') return `t:${o.id}`
  if (a.source === 'generated' || a.source === 'voice') {
    const cid = a.characterIds?.find((id) => chars.has(id))
    if (cid) return `c:${cid}`
  }
  const prompt = a.prompt?.trim()
  if (a.source === 'generated' && prompt) return `b:${a.recipeId ?? ''}\u0000${prompt}`
  return null
}

function shortPrompt(p: string): string {
  const t = p.replace(/<(Picture|Audio|Video) \d+>/g, '').replace(/\[Shot \d+\]/g, '').replace(/\s+/g, ' ').trim()
  return t.length > 48 ? `${t.slice(0, 46).trimEnd()}…` : t || 'Same prompt'
}

/** How assets group (every group, even one of a kind), and each asset's group. */
export function stackGroups(
  list: Asset[],
  characters: Character[],
  flows: CharacterFlow[],
  opts: StackOptions = {}
): { keyOf: Map<ID, string>; groups: Map<string, Stack> } {
  const chars = new Map(characters.map((c) => [c.id, c]))
  const flowChar = flowCharacters(flows, chars)
  const keyOf = new Map<ID, string>()
  const items = new Map<string, Asset[]>()
  for (const a of list) {
    const k = opts.extended ? extendedKey(a, chars, flowChar) : stackKey(a, chars, flowChar)
    if (!k) continue
    keyOf.set(a.id, k)
    const g = items.get(k)
    if (g) g.push(a)
    else items.set(k, [a])
  }
  const groups = new Map<string, Stack>()
  for (const [k, members] of items) {
    const kind = k[0]
    const id = k.slice(2)
    if (kind === 'c' || kind === 'f') {
      const character = kind === 'c' ? chars.get(id) : undefined
      const flow = kind === 'f' ? flows.find((f) => f.id === id) : undefined
      groups.set(k, { key: k, kind: character ? 'character' : 'flow', character, flow, name: character?.name ?? flow?.name ?? 'Character Studio', items: members })
    } else if (kind === 's') {
      const [type, sid] = id.split(':') as ['adventure' | 'scenario', ID]
      const meta = opts.stories?.get(`${type}:${sid}`)
      groups.set(k, { key: k, kind: 'story', story: { type, id: sid, coverAssetId: meta?.coverAssetId }, name: meta?.title || (type === 'adventure' ? 'Adventure' : 'Scenario'), items: members })
    } else if (kind === 't') {
      groups.set(k, { key: k, kind: 'timeline', name: opts.timelines?.get(id) ?? 'Timeline exports', items: members })
    } else {
      groups.set(k, { key: k, kind: 'batch', name: shortPrompt(members[0].prompt ?? ''), items: members })
    }
  }
  return { keyOf, groups }
}

/**
 * Turn the filtered list (newest first) into grid tiles. A stack sits where its newest item would;
 * a "stack" of one stays a plain tile.
 */
export function buildTiles(
  list: Asset[],
  characters: Character[],
  flows: CharacterFlow[],
  stackUp: boolean,
  opts: StackOptions = {}
): { tiles: Tile[]; stacks: Map<string, Stack> } {
  const stacks = new Map<string, Stack>()
  if (!stackUp) return { tiles: list.map((a) => ({ key: a.id, asset: a })), stacks }
  const { keyOf, groups } = stackGroups(list, characters, flows, opts)
  for (const [k, s] of groups) if (s.items.length >= 2) stacks.set(k, s)
  const tiles: Tile[] = []
  const placed = new Set<string>()
  for (const a of list) {
    const k = keyOf.get(a.id)
    const s = k ? stacks.get(k) : undefined
    if (!s) tiles.push({ key: a.id, asset: a })
    else if (!placed.has(s.key)) {
      placed.add(s.key)
      tiles.push({ key: `stack:${s.key}`, stack: s })
    }
  }
  return { tiles, stacks }
}
