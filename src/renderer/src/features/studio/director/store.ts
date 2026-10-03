// The Director window's own state: open or not, which tab, which chat (and so which production) it shows, and where
// it floats (per window size, remembered on this device). `hosted`: this window has a Director (the PC, a tablet —
// a phone's screen is too small for it; its chats still run the Director agent and every Director tool).
import { create } from 'zustand'
import type { ID } from '@shared/types'
import type { FloatPlace } from '@/components/floating-window'

export type DirectorTab = 'chat' | 'board'

type Place = FloatPlace

const SNAPS = new Set(['left', 'right', 'max', 'tl', 'tr', 'bl', 'br'])

interface DirectorState {
  open: boolean
  /** A `DirectorHost` is mounted here (not saved). */
  hosted: boolean
  tab: DirectorTab
  chatId?: ID
  place: Place
  set: (patch: Partial<Omit<DirectorState, 'set'>>) => void
}

const KEY = 'stitch.director.window'
const DEFAULT: Place = { fx: 1, fy: 1, w: 440, h: 620 }

function load(): { place: Place; chatId?: ID; tab: DirectorTab } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<{ place: Place; chatId: ID; tab: DirectorTab }>
    const p = v.place
    return {
      place: p && [p.fx, p.fy, p.w, p.h].every((n) => typeof n === 'number' && Number.isFinite(n)) ? { fx: p.fx, fy: p.fy, w: p.w, h: p.h, snap: p.snap && SNAPS.has(p.snap) ? p.snap : undefined } : DEFAULT,
      chatId: typeof v.chatId === 'string' ? v.chatId : undefined,
      tab: v.tab === 'board' ? 'board' : 'chat'
    }
  } catch {
    return { place: DEFAULT, tab: 'chat' }
  }
}

const saved = load()

export const useDirector = create<DirectorState>((set, get) => ({
  open: false,
  hosted: false,
  tab: saved.tab,
  chatId: saved.chatId,
  place: saved.place,
  set: (patch) => {
    set(patch)
    const { place, chatId, tab } = get()
    try {
      localStorage.setItem(KEY, JSON.stringify({ place, chatId, tab }))
    } catch {
      /* private window */
    }
  }
}))

/** Open the Director window (on a chat / tab when given). */
export function openDirector(opts: { chatId?: ID; tab?: DirectorTab } = {}): void {
  useDirector.getState().set({ open: true, ...(opts.chatId ? { chatId: opts.chatId } : {}), ...(opts.tab ? { tab: opts.tab } : {}) })
}

export function closeDirector(): void {
  useDirector.getState().set({ open: false })
}

export function toggleDirector(): void {
  const s = useDirector.getState()
  s.set({ open: !s.open })
}
