// Music studio UI state: per-list view prefs (kept per list in localStorage), the song details drawer, the
// queue panel and the phone's now-playing sheet. (The workspace Create files into is the Create draft's.)
import { useCallback, useMemo } from 'react'
import { create } from 'zustand'
import type { ID } from '@shared/types'
import type { MusicModelId } from '@shared/music'
import type { SongType } from './song-utils'

export type SortKey = 'newest' | 'oldest' | 'plays' | 'liked' | 'title' | 'duration' | 'played'

export const SORTS: { value: SortKey; label: string }[] = [
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
  { value: 'plays', label: 'Most played' },
  { value: 'liked', label: 'Liked first' },
  { value: 'title', label: 'Title' },
  { value: 'duration', label: 'Duration' }
]

export interface SongFilters {
  types: SongType[]
  liked: boolean
  public: boolean
  uploads: boolean
  hideDisliked: boolean
  instrumental: boolean
  model: MusicModelId | 'any'
}

export const NO_FILTERS: SongFilters = { types: [], liked: false, public: false, uploads: false, hideDisliked: false, instrumental: false, model: 'any' }

export interface ListPrefs {
  sort: SortKey
  view: 'list' | 'grid'
  filters: SongFilters
}

const DEFAULT_PREFS: ListPrefs = { sort: 'newest', view: 'list', filters: NO_FILTERS }

const KEY = 'stitch.music.ui'

interface Saved {
  prefs?: Record<string, ListPrefs>
}

function read(): Saved {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Saved
  } catch {
    return {}
  }
}

function write(s: Saved): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s))
  } catch {
    /* private window / blocked storage: prefs just don't stick */
  }
}

interface MusicUiState {
  prefs: Record<string, ListPrefs>
  setPrefs(key: string, patch: Partial<ListPrefs>): void
  /** Song shown in the details drawer (player "info", Manage → Details). */
  details?: ID
  openDetails(id: ID | undefined): void
  queueOpen: boolean
  setQueueOpen(open: boolean): void
  /** Phone: the full-screen now-playing sheet. */
  nowPlaying: boolean
  setNowPlaying(open: boolean): void
}

const saved = read()

export const useMusicUi = create<MusicUiState>((set, get) => ({
  prefs: saved.prefs ?? {},
  setPrefs: (key, patch) => {
    const prefs = { ...get().prefs, [key]: { ...(get().prefs[key] ?? DEFAULT_PREFS), ...patch } }
    set({ prefs })
    write({ prefs })
  },
  details: undefined,
  openDetails: (id) => set((s) => ({ details: id, queueOpen: id ? false : s.queueOpen })),
  queueOpen: false,
  setQueueOpen: (open) => set((s) => ({ queueOpen: open, details: open ? undefined : s.details })),
  nowPlaying: false,
  setNowPlaying: (open) => set({ nowPlaying: open })
}))

export function useListPrefs(key: string, defaults?: Partial<Pick<ListPrefs, 'sort' | 'view'>>): [ListPrefs, (patch: Partial<ListPrefs>) => void] {
  const p = useMusicUi((s) => s.prefs[key])
  const setPrefs = useMusicUi((s) => s.setPrefs)
  const dsort = defaults?.sort
  const dview = defaults?.view
  // Stable while nothing changes (lists key effects and memos on it).
  const merged = useMemo<ListPrefs>(
    () => ({ ...DEFAULT_PREFS, ...(dsort ? { sort: dsort } : {}), ...(dview ? { view: dview } : {}), ...p, filters: { ...NO_FILTERS, ...p?.filters } }),
    [p, dsort, dview]
  )
  const set = useCallback((patch: Partial<ListPrefs>) => setPrefs(key, { ...merged, ...patch }), [key, merged, setPrefs])
  return [merged, set]
}

/** Active filters for the "Filters (n)" badge (the quick toggles count too, like Suno). */
export function filterCount(f: SongFilters): number {
  return (f.types.length ? 1 : 0) + (f.liked ? 1 : 0) + (f.public ? 1 : 0) + (f.uploads ? 1 : 0) + (f.hideDisliked ? 1 : 0) + (f.instrumental ? 1 : 0) + (f.model !== 'any' ? 1 : 0)
}
