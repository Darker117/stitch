// Strata's state in the renderer (`@shared/strata`, main `services/strata`): running / loading step by step /
// installing, kept current by the `strata:status` event once something reads it.
import { useEffect } from 'react'
import { create } from 'zustand'
import type { StrataStatus } from '@shared/strata'
import { invoke, on } from '@/lib/api'

interface StrataStore {
  status: StrataStatus | null
  follow: () => void
  /** Read the folder, the server and the GPUs again. */
  refresh: () => Promise<void>
}

let following = false

export const useStrataStore = create<StrataStore>((set) => ({
  status: null,
  follow: () => {
    if (following) return
    following = true
    on('strata:status', (status) => set({ status }))
    void invoke('strata:status')
      .then((status) => set({ status }))
      .catch(() => {
        following = false
      })
  },
  refresh: async () => {
    set({ status: await invoke('strata:status', true) })
  }
}))

/** Strata's status, followed live (`fresh`: read everything again when the component mounts). */
export function useStrata(fresh = false): StrataStatus | null {
  const status = useStrataStore((s) => s.status)
  useEffect(() => {
    useStrataStore.getState().follow()
    if (fresh) void useStrataStore.getState().refresh().catch(() => {})
  }, [fresh])
  return status
}
