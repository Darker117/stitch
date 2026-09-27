// Models → Text models: the Hugging Face GGUF browser's state. Results, the open repo and loaded
// details live here so switching tabs (or pages) keeps the list, scroll and selection warm.
import { create } from 'zustand'
import type { GgufDestinationId, GgufRepoDetail, GgufRepoSummary, GgufSort } from '@shared/gguf'
import { errorText, invoke } from '@/lib/api'

const DEST_KEY = 'stitch.textModels.dest'

function savedDest(): GgufDestinationId | null {
  try {
    const v = localStorage.getItem(DEST_KEY)
    return v === 'lmstudio' || v === 'stitch' ? v : null
  } catch {
    return null
  }
}

interface TextModelsStore {
  query: string
  sort: GgufSort
  setQuery: (q: string) => void
  setSort: (s: GgufSort) => void

  items: GgufRepoSummary[]
  next?: string
  loading: boolean
  error?: string
  /** Query + sort the items belong to. */
  sig: string
  /** First page (reset) or the next one; `refresh` refetches the staff picks. */
  load: (opts?: { reset?: boolean; refresh?: boolean }) => Promise<void>

  selected: string | null
  select: (id: string | null) => void

  details: Record<string, GgufRepoDetail>
  detailError: Record<string, string>
  detailLoading: Record<string, boolean>
  loadDetail: (id: string, refresh?: boolean) => Promise<void>

  avatars: Record<string, string | null>
  loadAvatars: (names: string[]) => void

  /** Download destination the user picked last (null = LM Studio when it's installed). */
  dest: GgufDestinationId | null
  setDest: (d: GgufDestinationId) => void
}

let seq = 0
const asking = new Set<string>()

export const useTextModels = create<TextModelsStore>((set, get) => ({
  query: '',
  sort: 'best',
  setQuery: (query) => set({ query }),
  setSort: (sort) => set({ sort }),

  items: [],
  loading: false,
  sig: '',
  load: async ({ reset, refresh } = {}) => {
    const { query, sort } = get()
    const sig = `${sort}|${query}`
    const fresh = reset || sig !== get().sig
    if (!fresh && (get().loading || !get().next)) return
    const id = ++seq
    set(fresh ? { sig, loading: true, error: undefined, next: undefined, ...(sig !== get().sig ? { items: [] } : {}) } : { loading: true, error: undefined })
    try {
      const page = await invoke('gguf:search', { query: query || undefined, sort, cursor: fresh ? undefined : get().next, refresh })
      if (id !== seq) return
      set((s) => {
        if (fresh) return { items: page.items, next: page.next, loading: false }
        const seen = new Set(s.items.map((i) => i.id))
        return { items: [...s.items, ...page.items.filter((i) => !seen.has(i.id))], next: page.next, loading: false }
      })
      get().loadAvatars(page.items.map((i) => i.author))
    } catch (err) {
      if (id === seq) set({ error: errorText(err), loading: false })
    }
  },

  selected: null,
  select: (selected) => set({ selected }),

  details: {},
  detailError: {},
  detailLoading: {},
  loadDetail: async (id, refresh) => {
    set((s) => ({ detailLoading: { ...s.detailLoading, [id]: true }, detailError: { ...s.detailError, [id]: '' } }))
    try {
      const d = await invoke('gguf:repo', id, refresh)
      set((s) => ({ details: { ...s.details, [id]: d }, detailLoading: { ...s.detailLoading, [id]: false } }))
      get().loadAvatars([d.author])
    } catch (err) {
      set((s) => ({ detailError: { ...s.detailError, [id]: errorText(err) }, detailLoading: { ...s.detailLoading, [id]: false } }))
    }
  },

  avatars: {},
  loadAvatars: (names) => {
    const want = [...new Set(names)].filter((n) => !(n in get().avatars) && !asking.has(n))
    if (!want.length) return
    for (const n of want) asking.add(n)
    void invoke('gguf:avatars', want)
      .then((map) => set((s) => ({ avatars: { ...s.avatars, ...map } })))
      .catch(() => {})
      .finally(() => {
        for (const n of want) asking.delete(n)
      })
  },

  dest: savedDest(),
  setDest: (dest) => {
    set({ dest })
    try {
      localStorage.setItem(DEST_KEY, dest)
    } catch {
      /* per-viewer convenience only */
    }
  }
}))
