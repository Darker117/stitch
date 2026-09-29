// Chub search state: the filters (kept for the session so details / back navigation don't lose them), how
// many are active, and a paged search hook (debounced text, stale answers dropped, NSFW never requested while
// it's blocked and filtered out again on arrival).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { create } from 'zustand'
import type { ChubItem, ChubKind, ChubPage, ChubSearch } from '@shared/chub'
import { errorText } from '@/lib/api'
import { chubCall, useChub } from './api'
import { isNsfwTag } from './tags'

export type ChubSort = NonNullable<ChubSearch['sort']>
export type ChubScope = 'all' | 'mine' | 'favorites'

export interface ChubFilters {
  kind: ChubKind
  query: string
  tags: string[]
  excludeTags: string[]
  sort: ChubSort
  scope: ChubScope
  minTokens?: number
  maxTokens?: number
  hasLorebook?: boolean
  hasGreetings?: boolean
  hasGallery?: boolean
  hasExamples?: boolean
  hasSystemPrompt?: boolean
  maxDaysAgo?: number
  /** Tags match any instead of all. */
  anyTags?: boolean
  /** One creator's items. */
  author?: string
  /** NSFL (gore / extreme) comes with NSFW shown; `false` = hide it. */
  nsfl?: boolean
  /** Oldest / lowest first. */
  asc?: boolean
}

export const SORTS: { value: ChubSort; label: string }[] = [
  { value: 'top', label: 'Popular' },
  { value: 'trending', label: 'Trending (recent only)' },
  { value: 'rating', label: 'Best rated' },
  { value: 'downloads', label: 'Most downloaded' },
  { value: 'favorites', label: 'Most favourited' },
  { value: 'new', label: 'Newest' },
  { value: 'activity', label: 'Recently updated' },
  { value: 'tokens', label: 'Most tokens' }
]

export const DAYS: { value: number; label: string; short: string }[] = [
  { value: 1, label: 'Today', short: 'Day' },
  { value: 7, label: 'This week', short: 'Week' },
  { value: 30, label: 'This month', short: 'Month' },
  { value: 365, label: 'This year', short: 'Year' }
]

/** Tags suggested before any results are in (Chub's common topics). */
export const COMMON_TAGS = [
  'fantasy',
  'sci-fi',
  'romance',
  'adventure',
  'horror',
  'mystery',
  'comedy',
  'drama',
  'slice of life',
  'rpg',
  'scenario',
  'multiple characters',
  'anime',
  'original character',
  'female',
  'male',
  'historical',
  'post-apocalyptic',
  'cyberpunk',
  'magic',
  'dungeon',
  'isekai',
  'villain',
  'wholesome'
]

export const DEFAULT_FILTERS: Omit<ChubFilters, 'kind'> = { query: '', tags: [], excludeTags: [], sort: 'top', scope: 'all' }

/** Filters that narrow results (the kind, text and sort aren't counted). */
export function activeFilterCount(f: ChubFilters): number {
  return (
    f.tags.length +
    f.excludeTags.length +
    (f.scope !== 'all' ? 1 : 0) +
    (f.minTokens ? 1 : 0) +
    (f.maxTokens ? 1 : 0) +
    (f.hasLorebook ? 1 : 0) +
    (f.hasGreetings ? 1 : 0) +
    (f.hasGallery ? 1 : 0) +
    (f.hasExamples ? 1 : 0) +
    (f.hasSystemPrompt ? 1 : 0) +
    (f.maxDaysAgo ? 1 : 0) +
    (f.author ? 1 : 0) +
    (f.nsfl === false ? 1 : 0)
  )
}

export function clearFilters(f: ChubFilters): ChubFilters {
  return { ...DEFAULT_FILTERS, kind: f.kind, query: f.query, sort: f.sort }
}

/** Add a tag as an include (or exclude) filter; it leaves the other list. */
export function withTag(f: ChubFilters, tag: string, mode: 'include' | 'exclude'): ChubFilters {
  const t = tag.trim()
  if (!t) return f
  const low = t.toLowerCase()
  const tags = f.tags.filter((x) => x.toLowerCase() !== low)
  const excludeTags = f.excludeTags.filter((x) => x.toLowerCase() !== low)
  return mode === 'include' ? { ...f, tags: [...tags, t], excludeTags } : { ...f, tags, excludeTags: [...excludeTags, t] }
}

export function withoutTag(f: ChubFilters, tag: string): ChubFilters {
  const low = tag.toLowerCase()
  return { ...f, tags: f.tags.filter((x) => x.toLowerCase() !== low), excludeTags: f.excludeTags.filter((x) => x.toLowerCase() !== low) }
}

export function tagStateIn(f: ChubFilters, tag: string): 'include' | 'exclude' | undefined {
  const low = tag.toLowerCase()
  if (f.tags.some((x) => x.toLowerCase() === low)) return 'include'
  if (f.excludeTags.some((x) => x.toLowerCase() === low)) return 'exclude'
  return undefined
}

/** Filter state per browser (the Chub page and each embedded browser keep their own), kept for the session. */
export const useChubFilterStore = create<{ byId: Record<string, ChubFilters>; set: (id: string, f: ChubFilters) => void }>((set) => ({
  byId: {},
  set: (id, f) => set((s) => ({ byId: { ...s.byId, [id]: f } }))
}))

export function useChubFilters(id: string, initial: Partial<ChubFilters> & { kind: ChubKind }): [ChubFilters, (f: ChubFilters | ((cur: ChubFilters) => ChubFilters)) => void] {
  const stored = useChubFilterStore((s) => s.byId[id])
  const init = useRef(initial)
  const value = useMemo(() => stored ?? { ...DEFAULT_FILTERS, ...init.current }, [stored])
  const setter = useCallback(
    (f: ChubFilters | ((cur: ChubFilters) => ChubFilters)) => {
      const cur = useChubFilterStore.getState().byId[id] ?? { ...DEFAULT_FILTERS, ...init.current }
      useChubFilterStore.getState().set(id, typeof f === 'function' ? f(cur) : f)
    },
    [id]
  )
  return [value, setter]
}

export function toSearch(f: ChubFilters, nsfw: boolean, page: number, perPage: number, cursor?: string): ChubSearch {
  return {
    kind: f.kind,
    query: f.query.trim() || undefined,
    tags: f.tags.length ? f.tags : undefined,
    // Blocked NSFW: its tags are excluded too, so nothing NSFW is requested.
    excludeTags: f.excludeTags.length ? f.excludeTags : undefined,
    sort: f.sort,
    nsfw,
    page,
    perPage,
    mine: f.scope === 'mine' || f.kind === 'chat' || undefined,
    favorites: f.scope === 'favorites' || undefined,
    minTokens: f.minTokens || undefined,
    maxTokens: f.maxTokens || undefined,
    hasLorebook: f.hasLorebook || undefined,
    hasGreetings: f.hasGreetings || undefined,
    hasGallery: f.hasGallery || undefined,
    hasExamples: f.hasExamples || undefined,
    hasSystemPrompt: f.hasSystemPrompt || undefined,
    maxDaysAgo: f.maxDaysAgo || undefined,
    anyTags: (f.anyTags && f.tags.length > 1) || undefined,
    author: f.author || undefined,
    nsfl: nsfw ? f.nsfl !== false : undefined,
    cursor,
    asc: f.asc || undefined
  }
}

/** Items shown with NSFW blocked: never NSFW ones, even if one slipped through. */
export function allowed(items: ChubItem[], nsfw: boolean): ChubItem[] {
  return nsfw ? items : items.filter((i) => !i.nsfw && !i.tags.some(isNsfwTag))
}

export interface SearchState {
  items: ChubItem[]
  loading: boolean
  /** First page loading (skeletons) vs. more pages. */
  initial: boolean
  error: string | null
  hasMore: boolean
  total?: number
  loadMore: () => void
  reload: () => void
}

function dedupe(items: ChubItem[]): ChubItem[] {
  const seen = new Set<string>()
  return items.filter((i) => {
    const k = `${i.kind}:${i.fullPath}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/**
 * Paged results for `fetchPage(page)`; `key` changes restart from page 1. Pages arriving for an older key are dropped.
 */
export function usePaged(key: string, fetchPage: ((page: number, cursor?: string) => Promise<ChubPage>) | null, nsfw: boolean): SearchState {
  const [items, setItems] = useState<ChubItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [total, setTotal] = useState<number | undefined>()
  const [page, setPage] = useState(0)
  const [cursor, setCursor] = useState<string | undefined>()
  const [tick, setTick] = useState(0)
  const token = useRef(0)
  const fetchRef = useRef(fetchPage)
  fetchRef.current = fetchPage

  const run = useCallback(async (p: number, reset: boolean, from?: string) => {
    const f = fetchRef.current
    if (!f) return
    const my = ++token.current
    setLoading(true)
    if (reset) setError(null)
    try {
      let res = await f(p, from)
      // Past Chub's own limit the search walks date windows; a stretch of only cards shown already just goes on.
      for (let skip = 0; !res.items.length && res.hasMore && res.cursor && skip < 6 && my === token.current; skip++) res = await f(p, res.cursor)
      if (my !== token.current) return
      setItems((cur) => dedupe(reset ? res.items : [...cur, ...res.items]))
      setHasMore(res.hasMore)
      setTotal(res.total)
      setPage(p)
      setCursor(res.cursor)
      setError(null)
    } catch (err) {
      if (my !== token.current) return
      setError(errorText(err))
      if (reset) setItems([])
      setHasMore(false)
    } finally {
      if (my === token.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!fetchPage) {
      token.current++
      setItems([])
      setLoading(false)
      setHasMore(false)
      return
    }
    setItems([])
    void run(1, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick, !fetchPage])

  const loadMore = useCallback(() => {
    if (loading || !hasMore) return
    void run(page + 1, false, cursor)
  }, [loading, hasMore, page, cursor, run])

  const shown = useMemo(() => allowed(items, nsfw), [items, nsfw])
  return { items: shown, loading, initial: loading && !items.length, error, hasMore, total, loadMore, reload: () => setTick((t) => t + 1) }
}

/** Debounced value. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

/** Search Chub with these filters (NSFW follows the account status). `enabled` false = don't ask (unreachable, offline). */
export function useChubSearch(f: ChubFilters, enabled: boolean, perPage = 24): SearchState {
  const nsfw = useChub((s) => !!s.status?.nsfw)
  const query = useDebounced(f.query, 350)
  const settled = useMemo(() => ({ ...f, query }), [f, query])
  const key = JSON.stringify([settled, nsfw, perPage])
  const fetchPage = useMemo(() => (enabled ? (page: number, cursor?: string) => chubCall('chub:search', toSearch(settled, nsfw, page, perPage, cursor)) : null), [enabled, settled, nsfw, perPage])
  return usePaged(key, fetchPage, nsfw)
}

/** Recommended items (Stories / Characters). */
export function useChubRecommended(opts: { for: 'stories' | 'characters'; kind?: ChubKind; limit?: number }, enabled: boolean): SearchState {
  const nsfw = useChub((s) => !!s.status?.nsfw)
  const key = JSON.stringify([opts.for, opts.kind, opts.limit, nsfw])
  const fetchPage = useMemo(
    () => (enabled ? (page: number) => chubCall('chub:recommended', { for: opts.for, kind: opts.kind, limit: opts.limit, page }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enabled, key]
  )
  return usePaged(key, fetchPage, nsfw)
}

/** Tags seen in results, most frequent first (for autocomplete). */
export function tagsFrom(items: ChubItem[], nsfw: boolean): { tag: string; n: number }[] {
  const m = new Map<string, { tag: string; n: number }>()
  for (const i of items)
    for (const t of i.tags) {
      if (!nsfw && isNsfwTag(t)) continue
      const k = t.toLowerCase()
      const e = m.get(k)
      if (e) e.n++
      else m.set(k, { tag: t, n: 1 })
    }
  return [...m.values()].sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag))
}
