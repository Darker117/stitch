// The Create form's state (Simple / Advanced / Sounds). Kept across page visits and remembered per viewer
// (localStorage, best effort); Remix / Edit actions prefill it and bump `focusTick` so the panel comes into view.
// Lyrics keep their own undo / redo history here, so AI rewrites and prefills can be undone too.
import { create } from 'zustand'
import type { MusicCreateInput } from '@shared/music'

export const EMPTY_DRAFT: MusicCreateInput = { mode: 'simple', model: 'auto', count: 2, coverArt: true }

const KEY = 'stitch.music.draft'

function load(): MusicCreateInput {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return EMPTY_DRAFT
    const d = JSON.parse(raw) as Partial<MusicCreateInput>
    return { ...EMPTY_DRAFT, ...d }
  } catch {
    return EMPTY_DRAFT
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined
function save(d: MusicCreateInput): void {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(d))
    } catch {
      /* storage unavailable: the form still works */
    }
  }, 300)
}

export interface CreateDraftState {
  draft: MusicCreateInput
  set(patch: Partial<MusicCreateInput>): void
  /** Replace the form (Reuse prompt, Cover, Extend…) and bring the Create panel into view. */
  prefill(input: Partial<MusicCreateInput>): void
  reset(): void
  /** Bumped by prefill so the panel can scroll/flash into view. */
  focusTick: number
  /** Lyrics history (undo / redo). */
  lyricsPast: string[]
  lyricsFuture: string[]
  /** Set lyrics and remember the previous text as one undo step. */
  setLyrics(text: string, opts?: { record?: boolean }): void
  /** Remember the current lyrics as an undo point (typing pauses). */
  checkpoint(): void
  undoLyrics(): void
  redoLyrics(): void
  /** "Busy" flags so buttons show spinners across remounts. */
  busy: Partial<Record<'lyrics' | 'style' | 'create' | 'title', boolean>>
  setBusy(key: keyof CreateDraftState['busy'], on: boolean): void
}

let lastCheckpoint = ''

export const useCreateDraft = create<CreateDraftState>((set, get) => ({
  draft: load(),
  focusTick: 0,
  lyricsPast: [],
  lyricsFuture: [],
  busy: {},
  set: (patch) =>
    set((s) => {
      const draft = { ...s.draft, ...patch }
      save(draft)
      return { draft }
    }),
  prefill: (input) =>
    set((s) => {
      const draft = { ...EMPTY_DRAFT, workspaceId: s.draft.workspaceId, ...input }
      save(draft)
      const before = s.draft.lyrics ?? ''
      lastCheckpoint = draft.lyrics ?? ''
      return { draft, focusTick: s.focusTick + 1, lyricsPast: before ? [...s.lyricsPast, before].slice(-60) : s.lyricsPast, lyricsFuture: [] }
    }),
  reset: () =>
    set((s) => {
      const draft = { ...EMPTY_DRAFT, mode: s.draft.mode, model: s.draft.model, workspaceId: s.draft.workspaceId }
      save(draft)
      const before = s.draft.lyrics ?? ''
      lastCheckpoint = ''
      return { draft, lyricsPast: before ? [...s.lyricsPast, before].slice(-60) : s.lyricsPast, lyricsFuture: [] }
    }),
  setLyrics: (text, opts = {}) =>
    set((s) => {
      const before = s.draft.lyrics ?? ''
      const draft = { ...s.draft, lyrics: text }
      save(draft)
      if (opts.record === false || before === text) return { draft }
      lastCheckpoint = text
      return { draft, lyricsPast: [...s.lyricsPast, before].slice(-60), lyricsFuture: [] }
    }),
  checkpoint: () => {
    const cur = get().draft.lyrics ?? ''
    if (cur === lastCheckpoint) return
    const prev = lastCheckpoint
    lastCheckpoint = cur
    set((s) => ({ lyricsPast: [...s.lyricsPast, prev].slice(-60), lyricsFuture: [] }))
  },
  undoLyrics: () => {
    clearTimeout(typing)
    get().checkpoint()
    set((s) => {
      if (!s.lyricsPast.length) return s
      const prev = s.lyricsPast[s.lyricsPast.length - 1]
      const cur = s.draft.lyrics ?? ''
      const draft = { ...s.draft, lyrics: prev }
      save(draft)
      lastCheckpoint = prev
      return { draft, lyricsPast: s.lyricsPast.slice(0, -1), lyricsFuture: [cur, ...s.lyricsFuture].slice(0, 60) }
    })
  },
  redoLyrics: () =>
    set((s) => {
      if (!s.lyricsFuture.length) return s
      const next = s.lyricsFuture[0]
      const cur = s.draft.lyrics ?? ''
      const draft = { ...s.draft, lyrics: next }
      save(draft)
      lastCheckpoint = next
      return { draft, lyricsPast: [...s.lyricsPast, cur].slice(-60), lyricsFuture: s.lyricsFuture.slice(1) }
    }),
  setBusy: (key, on) => set((s) => ({ busy: { ...s.busy, [key]: on } }))
}))

// Typing: an undo point once the lyrics have been still for a moment.
let typing: ReturnType<typeof setTimeout> | undefined
export function lyricsTyped(text: string): void {
  useCreateDraft.getState().setLyrics(text, { record: false })
  clearTimeout(typing)
  typing = setTimeout(() => useCreateDraft.getState().checkpoint(), 700)
}

/** Seed the checkpoint on first use (so the first typed word can be undone). */
lastCheckpoint = useCreateDraft.getState().draft.lyrics ?? ''

// Dev: capture scripts drive the form (STITCH_DEBUG_JS).
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__musicCreate = useCreateDraft
