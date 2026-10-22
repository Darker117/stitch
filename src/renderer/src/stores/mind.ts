// Stitch's mind in the renderer (docs/MIND.md, main `services/mind`): only its public status — on / off, awake or
// asleep, its mood for the orb, what it's doing — kept current by the `mind:status` event once something reads it.
// The creator's window (`mind:inside`) is read by the Mind page itself, never kept here.
import { useEffect } from 'react'
import { create } from 'zustand'
import type { MindStatus } from '@shared/mind/view'
import { invoke, on } from '@/lib/api'

interface MindStore {
  status: MindStatus | null
  /** The PC couldn't answer (a phone linked to a Stitch from before the mind). */
  unavailable: boolean
  follow: () => void
}

let following = false

export const useMindStore = create<MindStore>((set) => ({
  status: null,
  unavailable: false,
  follow: () => {
    if (following) return
    following = true
    on('mind:status', (status) => set({ status, unavailable: false }))
    void invoke('mind:status')
      .then((status) => set({ status, unavailable: false }))
      .catch(() => {
        following = false
        set({ unavailable: true })
      })
  }
}))

/** Whether the PC can't answer about the mind at all (an older Stitch there). */
export const useMindUnavailable = (): boolean => useMindStore((s) => s.unavailable)

export function useMind(): MindStatus | null {
  const status = useMindStore((s) => s.status)
  useEffect(() => useMindStore.getState().follow(), [])
  return status
}

/** Its state in a word or two, for the dock's label. */
export function mindLabel(s: MindStatus | null): string {
  if (!s?.enabled) return 'Mind'
  if (!s.alive) return 'Mind · waking'
  if (s.stage === 'rem') return 'Mind · dreaming'
  if (s.stage === 'light' || s.stage === 'deep') return 'Mind · asleep'
  if (s.stage === 'drowsy') return 'Mind · drowsy'
  return s.doing ? `Mind · ${s.doing}` : 'Mind · awake'
}
