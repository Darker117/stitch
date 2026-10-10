// The System Director window's own state: open or not, which chat it shows, and where it floats (remembered on this
// device). `hosted`: this window has one (the PC and tablets; a phone opens the System Director's chat instead).
import { create } from 'zustand'
import type { ID } from '@shared/types'
import type { FloatPlace } from '@/components/floating-window'

const SNAPS = new Set(['left', 'right', 'max', 'tl', 'tr', 'bl', 'br'])

interface SystemState {
  open: boolean
  hosted: boolean
  chatId?: ID
  place: FloatPlace
  set: (patch: Partial<Omit<SystemState, 'set'>>) => void
}

const KEY = 'stitch.system.window'
const DEFAULT: FloatPlace = { fx: 1, fy: 0.15, w: 420, h: 600 }

function load(): { place: FloatPlace; chatId?: ID } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<{ place: FloatPlace; chatId: ID }>
    const p = v.place
    return {
      place: p && [p.fx, p.fy, p.w, p.h].every((n) => typeof n === 'number' && Number.isFinite(n)) ? { fx: p.fx, fy: p.fy, w: p.w, h: p.h, snap: p.snap && SNAPS.has(p.snap) ? p.snap : undefined } : DEFAULT,
      chatId: typeof v.chatId === 'string' ? v.chatId : undefined
    }
  } catch {
    return { place: DEFAULT }
  }
}

const saved = load()

export const useSystemDirector = create<SystemState>((set, get) => ({
  open: false,
  hosted: false,
  chatId: saved.chatId,
  place: saved.place,
  set: (patch) => {
    set(patch)
    const { place, chatId } = get()
    try {
      localStorage.setItem(KEY, JSON.stringify({ place, chatId }))
    } catch {
      /* private window */
    }
  }
}))

export function openSystemDirector(opts: { chatId?: ID; fresh?: boolean } = {}): void {
  useSystemDirector.getState().set({ open: true, ...(opts.fresh ? { chatId: undefined } : opts.chatId ? { chatId: opts.chatId } : {}) })
}

export function closeSystemDirector(): void {
  useSystemDirector.getState().set({ open: false })
}

export function toggleSystemDirector(): void {
  const s = useSystemDirector.getState()
  s.set({ open: !s.open })
}
