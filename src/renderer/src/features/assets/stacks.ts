// Assets grid tiles: renders made with a character (sheet panels, portraits, scenes, Character Studio
// renders) collapse into one stack per character so a sheet run doesn't flood the library.
import type { Asset, Character, CharacterFlow, ID } from '@shared/types'

export interface Stack {
  key: string
  /** The character the renders belong to. */
  character?: Character
  /** A Character Studio workflow whose renders haven't become a character yet. */
  flow?: CharacterFlow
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
 * Turn the filtered list (newest first) into grid tiles. A stack sits where its newest item would;
 * a "stack" of one stays a plain tile.
 */
export function buildTiles(list: Asset[], characters: Character[], flows: CharacterFlow[], stackUp: boolean): { tiles: Tile[]; stacks: Map<string, Stack> } {
  const stacks = new Map<string, Stack>()
  if (!stackUp) return { tiles: list.map((a) => ({ key: a.id, asset: a })), stacks }
  const chars = new Map(characters.map((c) => [c.id, c]))
  const flowChar = flowCharacters(flows, chars)
  const keyOf = new Map<ID, string>()
  const groups = new Map<string, Asset[]>()
  for (const a of list) {
    const k = stackKey(a, chars, flowChar)
    if (!k) continue
    keyOf.set(a.id, k)
    const g = groups.get(k)
    if (g) g.push(a)
    else groups.set(k, [a])
  }
  for (const [k, items] of groups) {
    if (items.length < 2) continue
    const id = k.slice(2)
    const character = k.startsWith('c:') ? chars.get(id) : undefined
    const flow = k.startsWith('f:') ? flows.find((f) => f.id === id) : undefined
    stacks.set(k, { key: k, character, flow, name: character?.name ?? flow?.name ?? 'Character Studio', items })
  }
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
