// Search, filters, sort and day grouping for song lists (pure).
import type { Song } from '@shared/music'
import type { SongFilters, SortKey } from './store'
import { dayKey, dayLabel, songType } from './song-utils'

export function matchesSearch(s: Song, q: string): boolean {
  if (!q) return true
  const hay = `${s.title}\n${s.style}\n${s.lyrics ?? ''}\n${s.description ?? ''}${s.kind === 'stem' ? '\nstem stems' : ''}`.toLowerCase()
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w))
}

export function applyFilters(list: Song[], f: SongFilters, q: string): Song[] {
  return list.filter((s) => {
    if (f.types.length && !f.types.includes(songType(s))) return false
    if (f.uploads && songType(s) !== 'uploads') return false
    if (f.liked && !s.liked) return false
    if (f.public && !s.public) return false
    if (f.hideDisliked && s.disliked) return false
    if (f.instrumental && !(s.instrumental || s.kind === 'sound' || (!s.lyrics?.trim() && s.kind === 'song'))) return false
    if (f.model !== 'any' && s.model !== f.model) return false
    return matchesSearch(s, q)
  })
}

export function sortSongs(list: Song[], sort: SortKey): Song[] {
  const a = [...list]
  const newest = (x: Song, y: Song): number => y.createdAt - x.createdAt
  switch (sort) {
    case 'oldest':
      return a.sort((x, y) => x.createdAt - y.createdAt)
    case 'plays':
      return a.sort((x, y) => (y.plays ?? 0) - (x.plays ?? 0) || newest(x, y))
    case 'liked':
      return a.sort((x, y) => Number(!!y.liked) - Number(!!x.liked) || Number(!!x.disliked) - Number(!!y.disliked) || newest(x, y))
    case 'title':
      return a.sort((x, y) => (x.title || '').localeCompare(y.title || '', undefined, { sensitivity: 'base', numeric: true }) || newest(x, y))
    case 'duration':
      return a.sort((x, y) => (y.duration ?? 0) - (x.duration ?? 0) || newest(x, y))
    case 'played':
      return a.sort((x, y) => (y.playedAt ?? 0) - (x.playedAt ?? 0))
    default:
      // Newest, with pinned songs on top (Suno's pin).
      return a.sort((x, y) => Number(!!y.pinned) - Number(!!x.pinned) || newest(x, y))
  }
}

export interface SongGroup {
  key: string
  label?: string
  songs: Song[]
}

/** Day headers for date sorts ("Tuesday, Apr 21"); pinned songs get their own group on top. */
export function groupSongs(list: Song[], sort: SortKey): SongGroup[] {
  return groupBy(list, (s) => s, sort).map((g) => ({ key: g.key, label: g.label, songs: g.items }))
}

export interface Grouped<T> {
  key: string
  label?: string
  items: T[]
}

/** `groupSongs` for anything that stands for a song (a stack of stems dates by its first part). */
export function groupBy<T>(list: T[], songOf: (x: T) => Song, sort: SortKey): Grouped<T>[] {
  const dated = sort === 'newest' || sort === 'oldest' || sort === 'played'
  if (!dated) return [{ key: 'all', items: list }]
  const out: Grouped<T>[] = []
  for (const x of list) {
    const s = songOf(x)
    const pinned = sort === 'newest' && s.pinned
    const ts = sort === 'played' ? (s.playedAt ?? s.createdAt) : s.createdAt
    const key = pinned ? 'pinned' : dayKey(ts)
    const last = out[out.length - 1]
    if (last?.key === key) last.items.push(x)
    else out.push({ key, label: pinned ? 'Pinned' : dayLabel(ts), items: [x] })
  }
  return out
}
