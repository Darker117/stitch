// Song lists stack a split's stems the way the Assets page stacks media: the parts of one split are one item
// where the newest of them would be, opened in place to see each part (pure).
import type { ID } from '@shared/types'
import type { Song } from '@shared/music'

export interface SongStack {
  key: string
  /** The song it was split from (when it's still in the library). */
  parent?: Song
  parentId?: ID
  /** The song's title ("Black clover lies"). */
  title: string
  /** Title plus what's in it ("Black clover lies · stems"). */
  name: string
  /** In the split's own order (Vocals, Backing vocals, Drums…). */
  items: Song[]
}

export type SongTile = { key: string; song: Song; stack?: undefined } | { key: string; stack: SongStack; song?: undefined }

export const tileSongs = (t: SongTile): Song[] => (t.stack ? t.stack.items : [t.song])

/** The song a tile sorts and dates by: the song, or the stack's first part in the list's order. */
export const tileLead = (t: SongTile): Song => (t.stack ? t.stack.items[0] : t.song)

/** Which split a stem belongs to: the parts of one split share their parent and the moment they were made. */
export function stackKeyOf(s: Song): string | undefined {
  if (s.kind !== 'stem') return undefined
  const parent = s.parentIds?.[0]
  return parent ? `stems:${parent}:${s.createdAt}` : undefined
}

/** "Vocals" from the parent's stems, else from the title's "(Vocals)". */
export function stemLabel(s: Song, parent?: Song): string {
  const own = parent?.stems?.find((x) => x.songId === s.id || x.assetId === s.assetId)?.label
  if (own) return own
  const m = /\(([^()]+)\)\s*$/.exec(s.title)
  return m?.[1] ?? s.title
}

/** The split's song title: the parent's, else a stem's title without its "(Vocals)". */
function titleOf(items: Song[], parent?: Song): string {
  if (parent?.title) return parent.title
  const t = items[0]?.title ?? ''
  return t.replace(/\s*\([^()]+\)\s*$/, '').trim() || 'Stems'
}

/** Order the parts like the split wrote them (the parent's `stems`), the rest after in the list's order. */
function splitOrder(items: Song[], parent?: Song): Song[] {
  const order = parent?.stems?.map((x) => x.songId) ?? []
  if (!order.length) return items
  const rank = (s: Song): number => {
    const i = order.indexOf(s.id)
    return i < 0 ? order.length : i
  }
  return [...items].sort((a, b) => rank(a) - rank(b))
}

/** How the list groups (every split, even of one part), keyed by `stackKeyOf`. */
export function songStacks(list: Song[], songById: (id: ID) => Song | undefined): Map<string, SongStack> {
  const items = new Map<string, Song[]>()
  for (const s of list) {
    const k = stackKeyOf(s)
    if (!k) continue
    const g = items.get(k)
    if (g) g.push(s)
    else items.set(k, [s])
  }
  const out = new Map<string, SongStack>()
  for (const [key, members] of items) {
    const parentId = members[0].parentIds?.[0]
    const parent = parentId ? songById(parentId) : undefined
    const title = titleOf(members, parent)
    out.set(key, { key, parent, parentId, title, name: `${title} · stems`, items: splitOrder(members, parent) })
  }
  return out
}

/**
 * Turn the filtered, sorted list into tiles: a split's stems become one stack where its first part would be;
 * a split with one part left in the list stays a plain song.
 */
export function songTiles(list: Song[], songById: (id: ID) => Song | undefined): { tiles: SongTile[]; stacks: Map<string, SongStack> } {
  const stacks = new Map<string, SongStack>()
  for (const [k, s] of songStacks(list, songById)) if (s.items.length >= 2) stacks.set(k, s)
  const tiles: SongTile[] = []
  const placed = new Set<string>()
  for (const s of list) {
    const k = stackKeyOf(s)
    const stack = k ? stacks.get(k) : undefined
    if (!stack) tiles.push({ key: s.id, song: s })
    else if (!placed.has(stack.key)) {
      placed.add(stack.key)
      tiles.push({ key: `stack:${stack.key}`, stack })
    }
  }
  return { tiles, stacks }
}
